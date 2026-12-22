"""
Fait tourner SUMO (sans fenetre) pour chaque taille de flotte et releve, a l'instant T,
la zone (= RSU Edge) de chaque vehicule.  Resultat : scenarios/road/zones_<N>.json
Ces fichiers servent ensuite a YAFS :  python experiments/run_experiments.py --sumo

Usage :  python -m mobility.export_zones --vehicles 50 200 350 500
(departs etales sur 200 s = temps de traversee de la route : a t = 200 s les vehicules sont
 repartis uniformement sur les 14 zones)
"""
import os, json, argparse
from mobility import sumo_network as sumo_setup
from mobility.traci_utils import import_traci, zone_of_road

ap = argparse.ArgumentParser()
ap.add_argument("--vehicles", type=int, nargs="+", default=[50, 200, 350, 500])
ap.add_argument("--at", type=float, default=None, help="instant (s) du releve (defaut : = --spread)")
ap.add_argument("--spread", type=float, default=200.0, help="etalement des departs (s) ; 200 s = temps de traversee -> vehicules repartis uniformement")
ap.add_argument("--sumo-bin", default=None)
a = ap.parse_args()

at = a.at if a.at is not None else a.spread
traci = import_traci()
sumo_bin = a.sumo_bin or sumo_setup.find_sumo_tool("sumo")

for n in a.vehicles:
    cfg = sumo_setup.ensure_setup(n, a.spread)
    traci.start([sumo_bin, "-c", cfg, "--no-step-log", "true"])
    zones = {}
    last = {}
    while traci.simulation.getTime() < at:
        traci.simulationStep()
        for v in traci.vehicle.getIDList():
            z = zone_of_road(traci.vehicle.getRoadID(v))
            if z is not None:
                last[v] = z
    for v in traci.vehicle.getIDList():
        z = zone_of_road(traci.vehicle.getRoadID(v))
        zones[v] = z if z is not None else last.get(v)
    traci.close()
    # un vehicule deja arrive a destination garde sa derniere zone connue (bout de route)
    for i in range(n):
        v = "v%d" % i
        if zones.get(v) is None and v in last:
            zones[v] = last[v]
    missing = [i for i in range(n) if zones.get("v%d" % i) is None]
    if missing:
        raise SystemExit("%d vehicules absents a t=%.0f s (essayez --at plus grand/petit)" % (len(missing), at))
    out = [zones["v%d" % i] for i in range(n)]
    path = os.path.join(sumo_setup.SUMO_DIR, "zones_%d.json" % n)
    with open(path, "w") as f:
        json.dump(out, f)
    counts = [out.count(z) for z in range(14)]
    print("N=%d -> %s  vehicules par zone : %s" % (n, path, counts))
