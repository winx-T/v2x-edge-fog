"""Lance UNE simulation YAFS : une architecture (A-E), un nombre de vehicules, une graine.

Nouveautes v2 :
 - architecture E_ADAPTIVE : placement multi-couches + routage AdaptiveSelection ;
 - accident PHYSIQUE dans SUMO : le vehicule percute freine et s'arrete vraiment
   (les suiveurs reagissent via le modele de suivi), pendant que l'alerte V2X
   est diffusee dans YAFS ;
 - enregistrement des positions SUMO pas a pas (positions.csv) et des
   rattachements RSU, pour rejouer la run dans le tableau de bord ;
 - observer optionnel : hooks pour la diffusion temps reel (backend FastAPI).
"""
import os, io, random, contextlib
import copy
import csv
import json
import math

import numpy as np
from yafs.topology import Topology
from yafs.population import Statical
from yafs.distribution import exponential_distribution
from yafs.distribution import deterministic_distribution

from yafs_simulation.topology import build_topology, REPLICAS
from yafs_simulation.apps import APPS, create_application
from yafs_simulation.placement import TierPlacement, MultiTierPlacement, CONFIGS
from yafs_simulation.selection import NearestSelection, AdaptiveSelection
from yafs_simulation.network import V2XSim


class RunObserver:
    """Hooks optionnels utilises par le backend temps reel (mode live)."""

    def on_step(self, t_s, vehicles, attachments, handovers=None):
        """Appele a chaque pas SUMO : vehicles = [(nom, x, y, vitesse_mps)],
        attachments = {noeud_vehicule: noeud_rsu}, handovers = [(noeud, ancien_rsu, nouveau_rsu)]."""

    def on_accident(self, event):
        """Appele au declenchement de l'accident (event = dict de accident_event.json)."""

    def on_done(self, out_dir):
        """Appele a la fin de la run ; out_dir contient toutes les sorties CSV/JSON."""


def _tiers_of(config, app):
    """Couches autorisees pour une application : liste (E) ou singleton (A-D)."""
    value = CONFIGS[config][app]
    return list(value) if isinstance(value, (list, tuple)) else [value]


def _is_adaptive(config):
    """Vrai si la configuration utilise un placement multi-couches (E)."""
    return any(isinstance(v, (list, tuple)) for v in CONFIGS[config].values())


def run_one(config, num_vehicles, sim_time, out_dir, seed=1, rsu_of_vehicle=None,
            sync="snapshot", step_s=0.5, accident=None, observer=None, route_seed=None,
            realtime=False):
    """Retourne le chemin du sim_trace.csv produit dans out_dir.

    realtime=True (mode live du tableau de bord) : la boucle SUMO est cadencee
    sur l'horloge murale (1 s simulee = 1 s reelle) pour une demonstration en
    temps reel ; sinon la co-simulation tourne a la vitesse machine (campagnes).
    """
    random.seed(seed)
    np.random.seed(seed)
    os.makedirs(out_dir, exist_ok=True)

    quiet = io.StringIO()          # masque le long tableau de deploiement de YAFS
    with contextlib.redirect_stdout(quiet):
        return _run(config, num_vehicles, sim_time, out_dir, seed, rsu_of_vehicle,
                    sync, step_s, accident, observer, route_seed, realtime)


def _run(config, num_vehicles, sim_time, out_dir, seed, rsu_of_vehicle, sync="snapshot",
         step_s=0.5, accident=None, observer=None, route_seed=None, realtime=False):
    t = Topology()
    t.load(build_topology(num_vehicles, rsu_of_vehicle=rsu_of_vehicle, seed=seed))
    s = V2XSim(t, default_results_path=os.path.join(out_dir, "sim_trace"))

    adaptive = _is_adaptive(config)
    selector = AdaptiveSelection() if adaptive else NearestSelection()

    for name, (_, _, _, period) in APPS.items():
        app = create_application(name)
        tiers = _tiers_of(config, name)
        if adaptive:
            placement = MultiTierPlacement("place" + name)
            placement.set_tiers(tiers)
            placement.scaleService({name + "Service": REPLICAS[tiers[0]]})   # compte reel : REPLICAS[tier] par couche
        else:
            placement = TierPlacement("place" + name)
            placement.set_tier(tiers[0])
            placement.scaleService({name + "Service": REPLICAS[tiers[0]]})

        pop = Statical("pop" + name)
        pop.set_sink_control({"model": "vehicle", "number": 1,
                              "module": app.get_sink_modules()})
        dist = exponential_distribution(name="Exp" + name, lambd=period, seed=seed)
        pop.set_src_control({"model": "vehicle", "number": 1,
                             "message": app.get_message(name + ".A"),
                             "distribution": dist})
        s.deploy_app2(app, placement, pop, selector)

    if sync == "live":
        _run_live(s, sim_time, num_vehicles, selector, out_dir, step_s, accident,
                  observer, route_seed, adaptive, realtime)
    else:
        s.run(sim_time, show_progress_monitor=False)
    return os.path.join(out_dir, "sim_trace.csv")


# --------------------------------------------------------------------------
#                              MODE LIVE (SUMO)
# --------------------------------------------------------------------------
def _run_live(sim, sim_time_ms, num_vehicles, selector, out_dir, step_s, accident=None,
              observer=None, route_seed=None, adaptive=False, realtime=False):
    """Boucle maitre SUMO, avec avance incrementale de l'horloge SimPy YAFS."""
    import time
    from mobility import sumo_network
    from mobility.traci_utils import import_traci
    from integration.live_sync import HandoverTracker

    if step_s <= 0:
        raise ValueError("step_s doit etre strictement positif")
    traci = import_traci()
    cfg = sumo_network.ensure_setup(num_vehicles, spread=40.0, scenario="city",
                                    route_seed=route_seed)
    sumo_bin = sumo_network.find_sumo_tool("sumo")
    traci.start([sumo_bin, "-c", cfg, "--step-length", str(step_s), "--no-step-log", "true",
                 "--duration-log.disable", "true"])
    tracker = HandoverTracker(selector, num_vehicles, os.path.join(out_dir, "handovers.csv"))
    positions_path = os.path.join(out_dir, "positions.csv")
    positions_f = open(positions_path, "w", newline="", encoding="utf-8")
    positions = csv.writer(positions_f)
    positions.writerow(["t_s", "vehicle", "x", "y", "speed_mps", "rsu"])
    crashed = set()

    def _snapshot():
        """Positions courantes de tous les vehicules v<N> : [(nom, x, y, vitesse)]."""
        rows = []
        for name in traci.vehicle.getIDList():
            if not name.startswith("v") or not name[1:].isdigit():
                continue
            if int(name[1:]) >= num_vehicles:
                continue
            x, y = traci.vehicle.getPosition(name)
            rows.append((name, x, y, traci.vehicle.getSpeed(name)))
        return rows

    try:
        # Miroir de l'initialisation de Sim.run() YAFS 3.1, necessaire pour
        # inserer les pas TraCI entre des appels successifs a env.run(until=...).
        sim.env.process(sim._Sim__network_process())
        for pop in sim.population_policy.items():
            for app_name in pop[1]["apps"]:
                pop[1]["population_policy"].initial_allocation(sim, app_name)
        for place in sim.placement_policy.items():
            for app_name in place[1]["apps"]:
                place[1]["placement_policy"].initial_allocation(sim, app_name)
        sim.until = sim_time_ms
        sim.env.process(sim._Sim__add_stop_monitor(
            "Stop_Control_Monitor", sim._Sim__ctrl_progress_monitor,
            deterministic_distribution(name="SIM_Deterministic", time=200), False,
            time_shift=200))

        target_s = sim_time_ms / 1000.0
        tracker.update(traci, traci.simulation.getTime())
        accident_injected = False
        wall_t0 = time.perf_counter()      # cadencement temps reel du tableau de bord
        while traci.simulation.getTime() + 1e-9 < target_s and traci.simulation.getMinExpectedNumber() > 0:
            next_s = min(target_s, traci.simulation.getTime() + step_s)
            traci.simulationStep(next_s)
            changes = tracker.update(traci, traci.simulation.getTime())
            now_s = traci.simulation.getTime()

            # 1) accident PHYSIQUE : le vehicule percute freine et s'arrete vraiment
            #    (source réelle : v12 peut ne pas être encore inséré à cet instant)
            if accident and not accident_injected and now_s + 1e-9 >= accident["time_s"]:
                source = _pick_source(traci, accident["source"], num_vehicles)
                accident["source"] = source
                _crash_vehicle(traci, source)
                crashed.add(source)

            # le vehicule accidente reste immobile (setSpeed ne vaut qu'un pas)
            for name in list(crashed):
                try:
                    traci.vehicle.setSpeed(name, 0)
                    traci.vehicle.setColor(name, (255, 0, 0, 255))
                except traci.TraCIException:
                    crashed.discard(name)

            # 2) journal des positions + diffusion temps reel
            snapshot = _snapshot()
            for name, x, y, speed in snapshot:
                positions.writerow([now_s, name, x, y, round(speed, 3),
                                    tracker.current.get(_vehicle_node(name), "")])
            positions_f.flush()
            if observer is not None:
                # seuls les vrais handovers (rattachement initial exclu) sont diffusés
                observer.on_step(now_s, snapshot, dict(tracker.current),
                                 [(v, o, n) for v, o, n in changes if o is not None])

            # 3) avance de l'horloge YAFS jusqu'au pas SUMO courant
            target_ms = min(sim_time_ms, now_s * 1000.0)
            if target_ms > sim.env.now:
                sim.env.run(until=target_ms)

            # 4) diffusion de l'alerte V2X vers les cibles (une seule fois)
            if accident and not accident_injected and crashed:
                _inject_accident(sim, traci, tracker, accident, out_dir, crashed)
                accident_injected = True
                if observer is not None:
                    with open(os.path.join(out_dir, "accident_event.json"), encoding="utf-8") as f:
                        observer.on_accident(json.load(f))

            sim.metrics.flush()      # permet au backend de lire la trace en direct

            # cadencement temps reel : 1 s simulee = 1 s reelle (demo tableau de bord)
            if realtime:
                lag = wall_t0 + now_s - time.perf_counter()
                if lag > 0:
                    time.sleep(lag)

        if sim.env.now < sim_time_ms:
            sim.env.run(until=sim_time_ms)
        sim.metrics.close()
        positions_f.close()
        if accident and not accident_injected:
            raise RuntimeError("Instant accident non atteint dans la simulation SUMO")
        if accident:
            _write_accident_metrics(os.path.join(out_dir, "sim_trace.csv"), out_dir,
                                    accident["time_s"], _normalize_source(accident["source"]))
        if observer is not None:
            observer.on_done(out_dir)
    finally:
        if not positions_f.closed:
            positions_f.close()
        traci.close()


def _vehicle_node(sumo_name):
    from yafs_simulation.topology import FIRST_VEHICLE_ID
    return FIRST_VEHICLE_ID + int(sumo_name[1:])


def _first_vehicle_id():
    from yafs_simulation.topology import FIRST_VEHICLE_ID
    return FIRST_VEHICLE_ID


def _normalize_source(source_name):
    """accepte 'v12' et 'Car_12'"""
    if source_name.startswith("Car_") and source_name[4:].isdigit():
        return "v" + source_name[4:]
    return source_name


def _pick_source(traci, source_name, num_vehicles):
    """Le véhicule demandé s'il est déjà sur la route, sinon le véhicule présent
    le plus proche de l'indice demandé (l'insertion progressive de SUMO peut rendre
    'v12' absent si l'accident est déclenché très tôt)."""
    source_name = _normalize_source(source_name)
    ids = [v for v in traci.vehicle.getIDList()
           if v.startswith("v") and v[1:].isdigit() and int(v[1:]) < num_vehicles]
    if source_name in ids:
        return source_name
    if not ids:
        raise ValueError("Aucun véhicule sur la route à cet instant")
    try:
        want = int(source_name[1:])
    except ValueError:
        want = 0
    return min(ids, key=lambda v: abs(int(v[1:]) - want))


def _crash_vehicle(traci, source_name):
    """Accident PHYSIQUE : freinage brutal jusqu'a l'arret, vehicule fige sur sa voie."""
    traci.vehicle.setSpeed(source_name, 0)           # consigne nulle -> deceleration maximale
    traci.vehicle.setLaneChangeMode(source_name, 0)   # reste sur sa voie (bloque la circulation)
    traci.vehicle.setColor(source_name, (255, 0, 0, 255))


def _inject_accident(sim, traci, tracker, accident, out_dir, crashed=None):
    """Diffuse une Alert one-shot depuis la RSU la plus proche vers chaque vehicule cible."""
    from yafs_simulation.topology import FIRST_VEHICLE_ID, RSU_IDS

    source_name = _normalize_source(accident["source"])
    ids = list(traci.vehicle.getIDList())
    if source_name not in ids:
        raise ValueError("Vehicule source %s absent a t=%.2f s" % (source_name, accident["time_s"]))
    x, y = traci.vehicle.getPosition(source_name)
    distances = {}
    for vehicle in ids:
        vx, vy = traci.vehicle.getPosition(vehicle)
        distance = math.hypot(vx - x, vy - y)
        if distance <= accident["radius_m"]:
            distances[vehicle] = (vx, vy, distance)
    zone = min(range(len(tracker.rsu_positions)), key=lambda i: math.hypot(
        x - tracker.rsu_positions[i][0], y - tracker.rsu_positions[i][1]))
    gateway = RSU_IDS[zone]
    alert = sim.apps["Alert"].get_message("Alert.A")
    id_by_vehicle = {v: FIRST_VEHICLE_ID + int(v[1:]) for v in distances
                     if v.startswith("v") and v[1:].isdigit()}
    source_des = {sim.alloc_DES[d]: d for d, src in sim.alloc_source.items()
                  if src.get("app") == "Alert"}
    event = {"event_id": "accident-%s-%d" % (source_name, int(accident["time_s"] * 1000)),
             "source_vehicle": source_name, "position_x": x, "position_y": y,
             "timestamp_s": traci.simulation.getTime(), "gateway_rsu": gateway,
             "radius_m": accident["radius_m"], "target_count": len(id_by_vehicle),
             "physical": True, "crashed_vehicles": sorted(crashed or []),
             "injected_messages": []}
    event_path = os.path.join(out_dir, "accident_event.json")
    with open(event_path, "w", encoding="utf-8") as f:
        json.dump(event, f, indent=2)
    targets_path = os.path.join(os.path.dirname(event_path), "accident_targets.csv")
    with open(targets_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f); writer.writerow(["vehicle", "x", "y", "distance_m", "detected_s"])
        for name, (vx, vy, distance) in distances.items():
            writer.writerow([name, vx, vy, distance, traci.simulation.getTime()])
    # Un DES source temporaire sur la passerelle emet chaque alerte ; original_DES_src
    # pointe vers le capteur de la cible pour que Alert.B revienne a son actionneur.
    for name, vehicle_node in id_by_vehicle.items():
        origin = source_des.get(vehicle_node)
        if origin is None:
            continue
        gateway_des = sim.deploy_source("Alert", gateway, alert,
                                        deterministic_distribution(name="one-shot-%s" % name, time=1e9))
        msg = copy.copy(alert)
        msg.timestamp = sim.env.now
        msg.id = sim._Sim__getIDMessage()
        msg.original_DES_src = origin
        sim._Sim__send_message("Alert", msg, gateway_des, sim.SOURCE_METRIC)
        event["injected_messages"].append({"id": msg.id, "vehicle_node": vehicle_node})
    with open(event_path, "w", encoding="utf-8") as f:
        json.dump(event, f, indent=2)


def _write_accident_metrics(trace_path, out_dir, event_time_s, source_name):
    """Fait correspondre les traitements et receptions des messages accidentels."""
    import pandas as pd
    df = pd.read_csv(trace_path)
    with open(os.path.join(out_dir, "accident_event.json"), encoding="utf-8") as f:
        event = json.load(f)
    t_ms = event_time_s * 1000.0
    injected = {int(item["id"]): int(item["vehicle_node"]) for item in event["injected_messages"]}
    comp = df[(df.type == "COMP_M") & (df.app == "Alert") & (df.id.isin(injected))]
    sink = df[(df.type == "SINK_M") & (df.app == "Alert")]
    rows = []
    for _, c in comp.iterrows():
        target_node = injected[int(c.id)]
        hit = sink[(sink["TOPO.dst"] == target_node) &
                   ((sink.time_emit - c.time_out).abs() < 1e-5)]
        if hit.empty:
            continue
        s = hit.iloc[0]
        rows.append({"vehicle_node": target_node,
                     "vehicle": "v%d" % (target_node - _first_vehicle_id()),
                     "detected_s": event_time_s,
                     "sent_s": c.time_emit / 1000.0, "processed_s": c.time_out / 1000.0,
                     "received_s": s.time_reception / 1000.0,
                     "notification_delay_ms": s.time_reception - t_ms})
    out = pd.DataFrame(rows)
    out.to_csv(os.path.join(out_dir, "accident_delays.csv"), index=False)
    delays = out.notification_delay_ms if len(out) else pd.Series(dtype=float)
    pd.DataFrame([{"targets_received": len(out), "mean_notification_ms": delays.mean(),
                   "p95_notification_ms": delays.quantile(.95), "max_notification_ms": delays.max()}]
                 ).to_csv(os.path.join(out_dir, "accident_summary.csv"), index=False)
