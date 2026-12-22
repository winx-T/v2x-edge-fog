"""
Demo visuelle SUMO-GUI : des vehicules circulent dans une petite ville (grille de rues + rond-point
central).  Chaque vehicule est relie a la couche qui traite sa tache selon la configuration YAFS :
   vert = Edge (RSU le plus proche)   orange = Fog   rouge = Cloud
Les chiffres de latence affiches en console viennent de results/processed/<serie>/summary.csv (YAFS).

Usage :
   python demo/sumo_demo.py                             (ville, config D, 3 applications en boucle)
   python demo/sumo_demo.py --config ALL                     (A, B, C puis D, chacune avec les 3 apps)
   python demo/sumo_demo.py --config A_CLOUD_ONLY --app Alert
   python demo/sumo_demo.py --scenario straight|roundabout   (anciennes routes longues)
"""
import os, sys, argparse
from mobility import sumo_network as sumo_setup
from mobility.traci_utils import import_traci, NUM_ZONES, fog_of_zone
from yafs_simulation.architectures import CONFIGS
from metrics.analyze import DEADLINE_MS
from common.paths import PROCESSED_DIR
COLOR = {"rsu": (0, 170, 0, 255), "fog": (255, 140, 0, 255), "cloud": (220, 0, 0, 255)}
LABEL = {"rsu": "Edge (RSU)", "fog": "Fog", "cloud": "Cloud"}
APPS = ["Alert", "Traffic", "HDMap"]
GREY = (140, 140, 140, 255)
LINK_WIDTH = 0.5        # largeur des traits vehicule -> couche (metres ; 2 etait trop epais)
LINK_ALPHA = 150        # transparence des traits (0-255)
BUILDING = (205, 200, 190, 255)
BLOCK_MARGIN = 9.0      # largeur de chaussee + trottoir
CUT = 34.0              # coin de pate de maisons coupe autour du rond-point


def load_summary(path):
    try:
        import pandas as pd
        return pd.read_csv(path)
    except Exception:
        return None


def yafs_line(df, cfg, app, n):
    if df is None:
        return ""
    sub = df[(df.config == cfg) & (df.app == app)]
    if sub.empty:
        return "  | YAFS : aucun message termine (taux de succes 0 %)"
    row = sub.iloc[(sub.vehicles - n).abs().argsort().iloc[0]]
    return "  | YAFS (%d veh.) : latence moyenne %.0f ms, %.0f %% dans l'echeance de %d ms" % (
        row.vehicles, row.mean_ms, 100 * row.success_rate, DEADLINE_MS[app])


def nearest(points, x, y):
    return min(points, key=lambda p: (p[0] - x) ** 2 + (p[1] - y) ** 2)


# ---------------------------------------------------------------- dispositions
def block_polygon(x0, y0, x1, y1, cut_corner=None):
    """Pate de maisons (rectangle) ; un coin peut etre coupe pour laisser la place au rond-point."""
    corners = ["LL", "LR", "UR", "UL"]                       # sens anti-horaire
    plain = {"LL": (x0, y0), "LR": (x1, y0), "UR": (x1, y1), "UL": (x0, y1)}
    cuts = {"LL": ((x0, y0 + CUT), (x0 + CUT, y0)), "LR": ((x1 - CUT, y0), (x1, y0 + CUT)),
            "UR": ((x1, y1 - CUT), (x1 - CUT, y1)), "UL": ((x0 + CUT, y1), (x0, y1 - CUT))}
    pts = []
    for c in corners:
        pts += list(cuts[c]) if c == cut_corner else [plain[c]]
    return pts


def layout_city(traci):
    n = sumo_setup.CITY_N
    ring_k = range(sumo_setup.RING_NODES)
    corner = {}
    for i in range(n):
        for j in range(n):
            if (i, j) == sumo_setup.CITY_CENTER:
                pts = [traci.junction.getPosition("c%d" % k) for k in ring_k]
                corner[(i, j)] = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
            else:
                corner[(i, j)] = tuple(traci.junction.getPosition("g%d_%d" % (i, j)))
    xs = [p[0] for p in corner.values()]
    ys = [p[1] for p in corner.values()]
    xmin, xmax, ymin, ymax = min(xs), max(xs), min(ys), max(ys)
    cx, cy = sumo_setup.CITY_CENTER
    skip = {(0, 0), (n - 2, n - 2)}                          # 16 blocs - 2 = 14 RSU
    rsu, blocks = [], []
    for i in range(n - 1):
        for j in range(n - 1):
            x0, y0 = corner[(i, j)]
            x1, y1 = corner[(i + 1, j + 1)]
            # coin du bloc qui touche le rond-point (a couper) : (i,j)->LL, (i+1,j)->LR, (i+1,j+1)->UR, (i,j+1)->UL
            touch = {(i, j): "LL", (i + 1, j): "LR", (i + 1, j + 1): "UR", (i, j + 1): "UL"}.get((cx, cy))
            blocks.append(block_polygon(x0 + BLOCK_MARGIN, y0 + BLOCK_MARGIN,
                                        x1 - BLOCK_MARGIN, y1 - BLOCK_MARGIN, touch))
            if (i, j) not in skip:
                rsu.append(((x0 + x1) / 2.0, (y0 + y1) / 2.0))
    xm, ym = (xmin + xmax) / 2.0, (ymin + ymax) / 2.0
    return dict(rsu=rsu, blocks=blocks,
                fog=[(xmin - 120, ym), (xmax + 120, ym)], cloud=(xm, ymax + 170),
                bounds=(xmin - 200, ymin - 60, xmax + 200, ymax + 260),
                sizes=dict(rsu=22, fog=44, cloud=(90, 50), dot=7))


def layout_line(traci):
    rsu = []
    for z in range(NUM_ZONES):
        shp = traci.lane.getShape("e%d_0" % z)
        rsu.append(((shp[0][0] + shp[-1][0]) / 2.0, (shp[0][1] + shp[-1][1]) / 2.0 + 14.0))
    road_y = rsu[0][1] - 14.0
    fog = []
    for k in range(2):
        zs = [z for z in range(NUM_ZONES) if fog_of_zone(z) == k]
        fog.append((sum(rsu[z][0] for z in zs) / len(zs), road_y + 150.0))
    cloud = (sum(p[0] for p in rsu) / NUM_ZONES, road_y + 400.0)
    return dict(rsu=rsu, blocks=[], fog=fog, cloud=cloud,
                bounds=(rsu[0][0] - 120, road_y - 80, rsu[-1][0] + 120, cloud[1] + 90),
                sizes=dict(rsu=12, fog=40, cloud=(90, 50), dot=7))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="D_EDGE_FOG_CLOUD", help="%s | ALL" % " | ".join(CONFIGS))
    ap.add_argument("--app", default="ALL", choices=APPS + ["ALL"])
    ap.add_argument("--scenario", choices=["city", "roundabout", "straight"], default="city",
                    help="city = petite ville avec rond-point central (defaut)")
    ap.add_argument("--vehicles", type=int, default=None, help="defaut : 60 (ville) ou 50")
    ap.add_argument("--cross", type=int, default=10, help="vehicules transversaux (scenario roundabout)")
    ap.add_argument("--spread", type=float, default=None, help="etalement des departs (s)")
    ap.add_argument("--cycle", type=float, default=15.0, help="duree d'affichage de chaque cas (s simulees)")
    ap.add_argument("--end", type=float, default=360.0)
    ap.add_argument("--delay", type=int, default=80, help="ms entre deux pas (plus grand = plus lent)")
    ap.add_argument("--no-links", action="store_true", help="ne pas tracer les traits vehicule -> couche")
    ap.add_argument("--nogui", action="store_true", help="sans fenetre (test)")
    ap.add_argument("--sumo-bin", default=None)
    ap.add_argument("--summary", default=os.path.join(PROCESSED_DIR, "sumo", "summary.csv"))
    a = ap.parse_args()

    configs = list(CONFIGS) if a.config == "ALL" else [a.config]
    apps = APPS if a.app == "ALL" else [a.app]
    sequence = [(c, p) for c in configs for p in apps]
    nveh = a.vehicles if a.vehicles is not None else (60 if a.scenario == "city" else 50)
    spread = a.spread if a.spread is not None else {"city": 60.0, "roundabout": 100.0, "straight": 40.0}[a.scenario]

    traci = import_traci()
    cfg_file = sumo_setup.ensure_setup(nveh, spread, a.scenario, a.cross)
    summary = load_summary(a.summary)
    sumo_bin = a.sumo_bin or sumo_setup.find_sumo_tool("sumo" if a.nogui else "sumo-gui")
    cmd = [sumo_bin, "-c", cfg_file, "--no-step-log", "true"]
    if not a.nogui:
        cmd += ["--start", "--quit-on-end", "--delay", str(a.delay)]
    traci.start(cmd)

    warned = [False]

    def safe(fn, *args, **kw):
        try:
            return fn(*args, **kw)
        except Exception as e:                   # l'affichage ne doit jamais bloquer la demo
            if not warned[0]:
                print("[avertissement] affichage ignore :", e)
                warned[0] = True

    L = layout_city(traci) if a.scenario == "city" else layout_line(traci)
    rsu, fog, cloud, sz = L["rsu"], L["fog"], L["cloud"], L["sizes"]
    target = {"rsu": lambda x, y: nearest(rsu, x, y), "fog": lambda x, y: nearest(fog, x, y),
              "cloud": lambda x, y: cloud}

    # ---------- decor : maisons, RSU, Fog, Cloud et liaisons d'infrastructure ----------
    for b, shape in enumerate(L["blocks"]):
        safe(traci.polygon.add, "bld%d" % b, shape, BUILDING, True, "building", 0, 1)
    for z, (x, y) in enumerate(rsu):
        fx, fy = nearest(fog, x, y)
        safe(traci.polygon.add, "bb_rf%d" % z, [(x, y), (fx, fy)], GREY, False, "backbone", 1, LINK_WIDTH)
        safe(traci.poi.add, "rsu%d" % z, x, y, COLOR["rsu"], "Edge RSU %d" % (z + 1), 5, "", sz["rsu"], sz["rsu"])
    for k, (x, y) in enumerate(fog):
        safe(traci.polygon.add, "bb_fc%d" % k, [(x, y), cloud], GREY, False, "backbone", 1, LINK_WIDTH)
        safe(traci.poi.add, "fog%d" % k, x, y, COLOR["fog"], "Fog %d" % (k + 1), 5, "", sz["fog"], sz["fog"])
    safe(traci.poi.add, "cloud", cloud[0], cloud[1], COLOR["cloud"], "Cloud", 5, "", sz["cloud"][0], sz["cloud"][1])
    safe(traci.gui.setBoundary, "View #0", *L["bounds"])

    # ---------- boucle ----------
    drawn = set()
    phase_shown = None
    print("Legende : vert = Edge (RSU) | orange = Fog | rouge = Cloud   (%s, %d vehicules)" % (a.scenario, nveh))
    while traci.simulation.getMinExpectedNumber() > 0 and traci.simulation.getTime() < a.end:
        traci.simulationStep()
        t = traci.simulation.getTime()
        phase = int(t // a.cycle) % len(sequence)
        cfg, app = sequence[phase]
        tier = CONFIGS[cfg][app]
        if phase != phase_shown:
            phase_shown = phase
            print("[t=%3.0f s] %-17s | %-7s -> %-10s%s" % (
                t, cfg, app, LABEL[tier], yafs_line(summary, cfg, app, nveh)))

        col = COLOR[tier]
        lcol = col[:3] + (LINK_ALPHA,)
        for v in traci.vehicle.getIDList():
            x, y = traci.vehicle.getPosition(v)
            tx, ty = target[tier](x, y)
            traci.vehicle.setColor(v, col)
            if v not in drawn:
                if not a.no_links:
                    safe(traci.polygon.add, "lk_" + v, [(x, y), (tx, ty)], lcol, False, "link", 3, LINK_WIDTH)
                safe(traci.poi.add, "dot_" + v, x, y, col, "", 6, "", sz["dot"], sz["dot"])
                drawn.add(v)
            else:
                if not a.no_links:
                    safe(traci.polygon.setShape, "lk_" + v, [(x, y), (tx, ty)])
                    safe(traci.polygon.setColor, "lk_" + v, lcol)
                safe(traci.poi.setPosition, "dot_" + v, x, y)
                safe(traci.poi.setColor, "dot_" + v, col)

        for v in traci.simulation.getArrivedIDList():
            if v in drawn:
                if not a.no_links:
                    safe(traci.polygon.remove, "lk_" + v)
                safe(traci.poi.remove, "dot_" + v)
                drawn.discard(v)

    traci.close()
    print("Demo terminee.")


if __name__ == "__main__":
    main()
