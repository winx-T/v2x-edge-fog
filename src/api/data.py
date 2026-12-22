"""Chargement des resultats (CSV/JSON) et constantes pour l'API."""
import json
import os

import pandas as pd

from common.config import load
from common.paths import ROOT

ACCIDENT_DIR = os.path.join(ROOT, "results_accident")
PROCESSED_SUMO = os.path.join(ROOT, "results", "processed", "sumo")
GEOMETRY_PATH = os.path.join(ROOT, "scenarios", "road", "city_geometry.json")

CONFIG_LABELS = {
    "A_CLOUD_ONLY": "A — Cloud seul",
    "B_EDGE_CLOUD": "B — Edge + Cloud",
    "C_FOG_CLOUD": "C — Fog + Cloud",
    "D_EDGE_FOG_CLOUD": "D — Edge + Fog + Cloud",
    "E_ADAPTIVE": "E — Adaptative",
}
CONFIG_ORDER = list(CONFIG_LABELS)


def _apps_meta():
    apps = load("apps")
    return {name: {"deadline_ms": a["deadline_ms"], "period_ms": a["period_ms"],
                   "request_bytes": a["request_bytes"], "response_bytes": a["response_bytes"],
                   "instructions_mi": a["instructions_mi"]}
            for name, a in apps.items()}


def network():
    """Geometrie de la ville + metadonnees de topologie pour la carte."""
    with open(GEOMETRY_PATH, encoding="utf-8") as f:
        geo = json.load(f)
    topo = load("topology")
    geo["tiers"] = {
        "cloud": {"count": topo["tiers"]["cloud"]["count"], "mips": topo["tiers"]["cloud"]["mips"]},
        "fog": {"count": topo["tiers"]["fog"]["count"], "mips": topo["tiers"]["fog"]["mips"]},
        "rsu": {"count": topo["tiers"]["rsu"]["count"], "mips": topo["tiers"]["rsu"]["mips"]},
    }
    geo["links"] = topo["links"]
    geo["apps"] = _apps_meta()
    geo["configs"] = CONFIG_LABELS
    return geo


def architectures():
    """Placement de chaque application par architecture (A-E)."""
    archs = load("architectures")
    out = []
    for config in CONFIG_ORDER:
        if config not in archs:
            continue
        placement = archs[config]
        out.append({
            "config": config, "label": CONFIG_LABELS[config],
            "placement": {app: (tiers if isinstance(tiers, list) else [tiers])
                          for app, tiers in placement.items()},
            "adaptive": any(isinstance(v, list) for v in placement.values()),
        })
    return out


def _campaign_rows():
    path = os.path.join(PROCESSED_SUMO, "summary_agg.csv")
    if not os.path.isfile(path):
        return pd.DataFrame()
    df = pd.read_csv(path)
    return df[df["config"].isin(CONFIG_ORDER)]


def campaign():
    """Resultats de la campagne generale (route droite, snapshot) pour la comparaison.

    Series par (metrique, application, architecture) : {flotte: {mean, ci95}}.
    """
    df = _campaign_rows()
    if df.empty:
        return {"fleets": [], "configs": [], "apps": _apps_meta(), "series": {}}
    fleets = sorted(int(v) for v in df["vehicles"].unique())
    metrics = [m for m in ("mean_ms", "p95_ms", "success_rate", "pdr", "cpu_rsu_util",
                           "cpu_fog_util", "cpu_cloud_util", "throughput_rps")
               if m + "_mean" in df.columns]
    series = {}
    for metric in metrics:
        for app in df["app"].unique():
            g = df[df["app"] == app]
            by_cfg = {}
            for config in CONFIG_ORDER:
                gc = g[g["config"] == config]
                if gc.empty:
                    continue
                by_cfg[config] = {str(int(row["vehicles"])): {
                    "mean": float(row[metric + "_mean"]) if pd.notna(row[metric + "_mean"]) else None,
                    "ci95": float(row[metric + "_ci95"]) if metric + "_ci95" in row and pd.notna(row[metric + "_ci95"]) else None,
                } for _, row in gc.iterrows()}
            series.setdefault(metric, {})[app] = by_cfg
    return {"fleets": fleets, "configs": CONFIG_ORDER, "apps": _apps_meta(), "series": series}


def accident_list():
    """Runs accident disponibles (une par architecture x graine)."""
    out = []
    if not os.path.isdir(ACCIDENT_DIR):
        return out
    for entry in sorted(os.listdir(ACCIDENT_DIR)):
        run_dir = os.path.join(ACCIDENT_DIR, entry)
        if not os.path.isdir(run_dir) or "_" not in entry:
            continue
        config, n = entry.rsplit("_", 1)
        for seed_dir in sorted(os.listdir(run_dir)):
            if not seed_dir.startswith("seed_"):
                continue
            seed = int(seed_dir[5:])
            d = os.path.join(run_dir, seed_dir)
            summary = os.path.join(d, "accident_summary.csv")
            if not os.path.isfile(summary):
                continue
            s = pd.read_csv(summary).iloc[0]
            out.append({
                "config": config, "label": CONFIG_LABELS.get(config, config),
                "vehicles": int(n), "seed": seed,
                "targets": int(s.get("targets_received", 0) or 0),
                "mean_ms": round(float(s.get("mean_notification_ms", float("nan"))), 2)
                          if pd.notna(s.get("mean_notification_ms")) else None,
                "p95_ms": round(float(s.get("p95_notification_ms", float("nan"))), 2)
                          if pd.notna(s.get("p95_notification_ms")) else None,
                "max_ms": round(float(s.get("max_notification_ms", float("nan"))), 2)
                          if pd.notna(s.get("max_notification_ms")) else None,
                "has_positions": os.path.isfile(os.path.join(d, "positions.csv")),
            })
    return out


def accident_aggregate():
    """Synthese multi-graines du scenario accident."""
    path = os.path.join(ACCIDENT_DIR, "accident_summary_agg.csv")
    if not os.path.isfile(path):
        return []
    df = pd.read_csv(path)
    df = df[df["config"].isin(CONFIG_ORDER)]
    rows = []
    for _, r in df.iterrows():
        rows.append({
            "config": r["config"], "label": CONFIG_LABELS.get(r["config"], r["config"]),
            "seeds": int(r.get("seeds", 1)),
            "targets": float(r.get("targets_received_mean", 0) or 0),
            "mean_ms": round(float(r["mean_notification_ms_mean"]), 2) if pd.notna(r["mean_notification_ms_mean"]) else None,
            "mean_ci95": round(float(r["mean_notification_ms_ci95"]), 2) if pd.notna(r.get("mean_notification_ms_ci95")) else None,
            "p95_ms": round(float(r["p95_notification_ms_mean"]), 2) if pd.notna(r.get("p95_notification_ms_mean")) else None,
            "p95_ci95": round(float(r["p95_notification_ms_ci95"]), 2) if pd.notna(r.get("p95_notification_ms_ci95")) else None,
            "max_ms": round(float(r.get("max_notification_ms_mean", float("nan"))), 2) if pd.notna(r.get("max_notification_ms_mean")) else None,
        })
    order = {c: i for i, c in enumerate(CONFIG_ORDER)}
    rows.sort(key=lambda r: order.get(r["config"], 99))
    return rows


def accident_delays(config, seed):
    """Delais de notification par vehicule pour une run (pour la carte animee)."""
    d = os.path.join(ACCIDENT_DIR, "%s_50" % config, "seed_%d" % seed)
    for vehicles in (50, 30, 20):
        alt = os.path.join(ACCIDENT_DIR, "%s_%d" % (config, vehicles), "seed_%d" % seed)
        if os.path.isfile(os.path.join(alt, "accident_delays.csv")):
            d = alt
            break
    path = os.path.join(d, "accident_delays.csv")
    if not os.path.isfile(path):
        return None
    df = pd.read_csv(path)
    return {row["vehicle"]: round(float(row["notification_delay_ms"]), 2)
            for _, row in df.iterrows()}
