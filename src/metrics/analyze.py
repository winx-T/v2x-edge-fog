"""
Analyse des traces YAFS d'une simulation.

sim_trace.csv      : une ligne par message traite (COMP_M = service, SINK_M = reponse recue)
sim_trace_link.csv : une ligne par message envoye sur un lien (src, dst, taille, instant)

Latence de bout en bout = reception de la reponse (SINK_M) - emission de la requete (COMP_M).

Fenetre de mesure : on ne compte que les requetes emises entre warmup_ms et
(duree - drain_ms). Le debut (systeme vide) et la fin (requetes qui n'ont pas eu le
temps de revenir) faussaient sinon les taux.

Indicateurs par application :
  sent           requetes emises par les vehicules dans la fenetre (premier saut, trace des liens)
  completed      reponses recues pour ces requetes
  pdr            completed / sent           (Packet Delivery Ratio : reponse recue, meme en retard)
  success_rate   reponses dans l'echeance / sent
  throughput_rps reponses par seconde
  mean_ms, p50_ms, p95_ms et la decomposition uplink / compute_queue / downlink
  cpu_util       charge moyenne des repliques du service (temps de calcul / temps disponible)
Indicateurs par simulation (link_load) : debit moyen (Mbit/s) par type de lien.
"""
import os

import pandas as pd

from common.config import load
from yafs_simulation.topology import (CLOUD_ID, FOG_IDS, RSU_IDS, FIRST_VEHICLE_ID, REPLICAS)

_A = load("apps")
DEADLINE_MS = {name: a["deadline_ms"] for name, a in _A.items()}
PERIOD_MS = {name: a["period_ms"] for name, a in _A.items()}
_M = load("simulation").get("measurement", {})
WARMUP_MS = _M.get("warmup_ms", 0)
DRAIN_MS = _M.get("drain_ms", 0)

TIER_NODES = {"cloud": [CLOUD_ID], "fog": FOG_IDS, "rsu": RSU_IDS}


def tier_of(node):
    if node == CLOUD_ID:
        return "cloud"
    if node in FOG_IDS:
        return "fog"
    if node in RSU_IDS:
        return "rsu"
    return "vehicle" if node >= FIRST_VEHICLE_ID else "?"


def _pairs(df):
    """Associe chaque requete traitee (COMP_M) a sa reponse (SINK_M)."""
    comp = df[df["type"] == "COMP_M"].copy()
    sink = df[df["type"] == "SINK_M"].copy()
    # NB : l'id des reponses (SINK_M) vaut -1 dans YAFS ; on apparie donc par
    # (application, vehicule, instant) : la reponse est emise exactement quand
    # le service a fini (sink.time_emit == comp.time_out).
    comp["vehicle"] = comp["TOPO.src"]          # le capteur est sur le vehicule
    sink["vehicle"] = sink["TOPO.dst"]          # l'actionneur aussi
    comp["key"] = comp["time_out"].round(6)
    sink["key"] = sink["time_emit"].round(6)
    sink = sink.drop_duplicates(["app", "vehicle", "key"])
    m = comp.merge(sink, on=["app", "vehicle", "key"], suffixes=("_c", "_s"))
    m["latency"] = m["time_reception_s"] - m["time_emit_c"]
    m["uplink"] = m["time_in_c"] - m["time_emit_c"]
    m["compute_queue"] = m["time_out_c"] - m["time_in_c"]
    m["downlink"] = m["time_reception_s"] - m["time_out_c"]
    return comp, m


def summarize(csv_path, num_vehicles, sim_time_ms, warmup_ms=None, drain_ms=None):
    warmup_ms = WARMUP_MS if warmup_ms is None else warmup_ms
    drain_ms = DRAIN_MS if drain_ms is None else drain_ms
    t0, t1 = warmup_ms, sim_time_ms - drain_ms
    if t1 <= t0:
        raise ValueError("duree %.0f ms trop courte pour la fenetre de mesure (warmup %.0f + drain %.0f ms)"
                         % (sim_time_ms, warmup_ms, drain_ms))
    window_s = (t1 - t0) / 1000.0

    df = pd.read_csv(csv_path)
    comp, m = _pairs(df)
    if m.empty:
        print("[analyze] aucun couple requete/reponse. lignes=%d types=%s" %
              (len(df), df["type"].value_counts().to_dict()))
    m = m[(m["time_emit_c"] >= t0) & (m["time_emit_c"] < t1)]
    comp = comp[(comp["time_in"] >= 0)]

    # requetes emises : premier saut vehicule -> RSU dans la trace des liens
    link_csv = csv_path.replace("sim_trace.csv", "sim_trace_link.csv")
    sent = {}
    if os.path.isfile(link_csv):
        lk = pd.read_csv(link_csv)
        first = lk[(lk["src"] >= FIRST_VEHICLE_ID) & lk["message"].str.endswith(".A")
                   & (lk["ctime"] >= t0) & (lk["ctime"] < t1)]
        sent = first.groupby("app").size().to_dict()

    rows = []
    for app in _A:
        g = m[m["app"] == app]
        n_sent = sent.get(app, num_vehicles * window_s * 1000.0 / PERIOD_MS[app])
        ok = (g["latency"] <= DEADLINE_MS[app]).sum()
        c = comp[comp["app"] == app]
        # La fenetre de mesure exclut explicitement warmup et drainage.
        expected = num_vehicles * window_s * 1000.0 / PERIOD_MS[app]
        # couche(s) ayant reellement traite l'application : "adaptive" si E a
        # deborde d'une couche vers une autre (ex. Alert rsu -> fog)
        tiers_used = sorted({tier_of(int(n)) for n in c["TOPO.dst"].unique()}) if len(c) else []
        tier = tiers_used[0] if len(tiers_used) == 1 else ("adaptive" if tiers_used else "?")
        if tier == "adaptive":
            used = {t for t in tiers_used if t in TIER_NODES}
            capacity = sim_time_ms * sum(len(TIER_NODES[t]) * REPLICAS.get(t, 1) for t in used)
        else:
            capacity = sim_time_ms * len(TIER_NODES.get(tier, [])) * REPLICAS.get(tier, 1)
        tier_cpu = {}
        for layer, nodes in TIER_NODES.items():
            layer_comp = c[c["TOPO.dst"].isin(nodes)]
            layer_capacity = sim_time_ms * len(nodes) * REPLICAS.get(layer, 1)
            tier_cpu[layer] = layer_comp["service"].sum() / layer_capacity if layer_capacity else float("nan")
        rows.append({
            "app": app, "tier": tier, "sent": n_sent, "expected_window": expected,
            "completed": len(g), "in_flight_or_unobserved": max(0, n_sent - len(g)),
            "pdr": len(g) / n_sent if n_sent else float("nan"),
            "success_rate": ok / n_sent if n_sent else float("nan"),
            "throughput_rps": len(g) / window_s,
            "mean_ms": g["latency"].mean(), "p50_ms": g["latency"].median(),
            "p95_ms": g["latency"].quantile(0.95),
            "uplink_ms": g["uplink"].mean(), "compute_queue_ms": g["compute_queue"].mean(),
            "downlink_ms": g["downlink"].mean(),
            "cpu_util": c["service"].sum() / capacity if capacity else float("nan"),
            "service_ms_mean": c["service"].mean(),
            "service_rsu_ms_mean": c.loc[c["TOPO.dst"].isin(RSU_IDS), "service"].mean(),
            "service_fog_ms_mean": c.loc[c["TOPO.dst"].isin(FOG_IDS), "service"].mean(),
            "service_cloud_ms_mean": c.loc[c["TOPO.dst"] == CLOUD_ID, "service"].mean(),
            "cpu_rsu_util": tier_cpu["rsu"], "cpu_fog_util": tier_cpu["fog"],
            "cpu_cloud_util": tier_cpu["cloud"],
        })
    return pd.DataFrame(rows)


def link_load(csv_path, sim_time_ms):
    """Debit moyen (Mbit/s) par type de lien et par sens : moyenne sur les liens et maximum."""
    link_csv = csv_path.replace("sim_trace.csv", "sim_trace_link.csv")
    lk = pd.read_csv(link_csv)
    lk["kind"] = [tier_of(s) + ">" + tier_of(d) for s, d in zip(lk["src"], lk["dst"])]
    from common.config import load as load_config
    bandwidth = load_config("topology")["links"]
    capacities = {"vehicle>rsu": bandwidth["vehicle_rsu"]["bandwidth_mbps"],
                  "rsu>vehicle": bandwidth["vehicle_rsu"]["bandwidth_mbps"],
                  "rsu>fog": bandwidth["rsu_fog"]["bandwidth_mbps"],
                  "fog>rsu": bandwidth["rsu_fog"]["bandwidth_mbps"],
                  "fog>cloud": bandwidth["fog_cloud"]["bandwidth_mbps"],
                  "cloud>fog": bandwidth["fog_cloud"]["bandwidth_mbps"]}
    per_link = lk.groupby(["kind", "src", "dst"])["size"].sum() * 8 / 1e6 / (sim_time_ms / 1000.0)
    out = {}
    for kind, group in lk.groupby("kind"):
        out[kind.replace(">", "_") + "_bytes"] = int(group["size"].sum())
    for kind, s in per_link.groupby(level=0):
        out[kind + "_mean_mbps"] = s.mean()
        out[kind + "_max_mbps"] = s.max()
        cap = capacities.get(kind)
        if cap:
            out[kind.replace(">", "_") + "_occupancy"] = min(1.0, float(s.sum()) / cap)
    return out


if __name__ == "__main__":
    import sys
    print(summarize(sys.argv[1], int(sys.argv[2]), float(sys.argv[3])).round(3).to_string())
