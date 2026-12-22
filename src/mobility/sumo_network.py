"""
Reseaux SUMO du projet.

 scenario "straight"   : route droite de 14 zones de 200 m, 3 voies par sens
                         (sert a relever les positions pour YAFS : mobility/export_zones.py)
 scenario "roundabout" : meme route, mais avec un ROND-POINT au centre (x = 1400 m) et une
                         route transversale nord/sud (trafic qui entre et tourne dans l'anneau)
 scenario "city"       : petite VILLE compacte (grille 5 x 5 carrefours de 100 m, rond-point au centre,
                         vehicules agrandis) : c'est le scenario de la demo visuelle (demo/sumo_demo.py)

Usage :  python -m mobility.sumo_network --scenario roundabout --vehicles 50
Produit dans scenarios/road/ : v2x*.net.xml, v2x*.rou.xml, v2x*.sumocfg
"""
import os, sys, math, shutil, subprocess, argparse

from common.paths import ROAD_DIR

SUMO_DIR = ROAD_DIR
NUM_ZONES = 14
ZONE_LEN = 200.0
SPEED = 13.89          # 50 km/h
RING_SPEED = 8.33      # 30 km/h dans l'anneau
NUM_LANES = 3          # voies par sens (route droite)
RING_NODES = 12
RING_R = 32.0
CENTER = 7             # le rond-point remplace le noeud n7 (x = 1400 m)

# scenario "city" : petite ville compacte, grille 5 x 5 carrefours, rond-point au centre
CITY_N = 5
CITY_SPACING = 100.0
CITY_CENTER = (2, 2)
CITY_RING_R = 26.0
CITY_SPEED = 11.11     # 40 km/h
_DIR_TO_RING = {(1, 0): 0, (0, 1): 3, (-1, 0): 6, (0, -1): 9}


def _sumo_home():
    """SUMO_HOME effective : variable d'environnement, sinon detection automatique
    du paquet pip eclipse-sumo (site-packages/sumo avec bin/ et tools/)."""
    home = os.environ.get("SUMO_HOME")
    if home and os.path.isdir(os.path.join(home, "bin")):
        return home
    # paquet pip eclipse-sumo installe dans le venv (ou le prefixe courant)
    cands = []
    for base in {sys.prefix, getattr(sys, "base_prefix", sys.prefix)}:
        cands.append(os.path.join(base, "lib", "python%d.%d" % sys.version_info[:2],
                                  "site-packages", "sumo"))
    # installations systeme classiques
    cands += ["/usr/share/sumo", "/usr/local/share/sumo", "/opt/sumo"]
    for cand in cands:
        if cand and os.path.isdir(os.path.join(cand, "bin")):
            return cand
    return None


def find_sumo_tool(name):
    # 1) PATH (venv activee, etc.)
    p = shutil.which(name)
    if p:
        return p
    # 2) bin du prefixe Python courant (venv sans activation)
    p = os.path.join(sys.prefix, "bin", name)
    if os.path.isfile(p):
        return p
    # 3) SUMO_HOME (variable ou detection auto : pip eclipse-sumo, install systeme)
    home = _sumo_home()
    if home:
        for cand in (os.path.join(home, "bin", name), os.path.join(home, "bin", name + ".exe")):
            if os.path.isfile(cand):
                return cand
    # RuntimeError (et non SystemExit) : remonte proprement jusqu'au client WebSocket
    raise RuntimeError(
        "Outil SUMO introuvable : %s. Installez eclipse-sumo (pip) ou definissez SUMO_HOME." % name)


def _prefix(scenario):
    return {"straight": "v2x", "roundabout": "v2x_rb", "city": "v2x_city"}[scenario]


def _write_atomic(path, text):
    """Ecriture atomique : un fichier de routes par graine peut etre produit en parallele."""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.replace(tmp, path)


def _path(scenario, ext):
    return os.path.join(SUMO_DIR, _prefix(scenario) + ext)


# ------------------------------------------------------------------ reseau
def _city_node(i, j, ni, nj):
    """Noeud du carrefour (i,j) vu depuis son voisin (ni,nj) ; au centre : point de l'anneau."""
    if (i, j) == CITY_CENTER:
        return "c%d" % _DIR_TO_RING[(ni - i, nj - j)]
    return "g%d_%d" % (i, j)


def _city_edges():
    edges = []           # (id, from, to, speed)
    for i in range(CITY_N):
        for j in range(CITY_N):
            if i + 1 < CITY_N:
                a, b = _city_node(i, j, i + 1, j), _city_node(i + 1, j, i, j)
                edges.append(("H%d_%dE" % (i, j), a, b, CITY_SPEED))
                edges.append(("H%d_%dW" % (i, j), b, a, CITY_SPEED))
            if j + 1 < CITY_N:
                a, b = _city_node(i, j, i, j + 1), _city_node(i, j + 1, i, j)
                edges.append(("V%d_%dN" % (i, j), a, b, CITY_SPEED))
                edges.append(("V%d_%dS" % (i, j), b, a, CITY_SPEED))
    for k in range(RING_NODES):
        edges.append(("R%d" % k, "c%d" % k, "c%d" % ((k + 1) % RING_NODES), RING_SPEED))
    return edges


def _city_text():
    nodes = ['<nodes>']
    cx, cy = CITY_CENTER[0] * CITY_SPACING, CITY_CENTER[1] * CITY_SPACING
    for i in range(CITY_N):
        for j in range(CITY_N):
            if (i, j) != CITY_CENTER:
                nodes.append('  <node id="g%d_%d" x="%.1f" y="%.1f" type="right_before_left"/>'
                             % (i, j, i * CITY_SPACING, j * CITY_SPACING))
    for k in range(RING_NODES):
        a = 2 * math.pi * k / RING_NODES
        nodes.append('  <node id="c%d" x="%.2f" y="%.2f" type="priority"/>'
                     % (k, cx + CITY_RING_R * math.cos(a), cy + CITY_RING_R * math.sin(a)))
    nodes.append('</nodes>')
    edges = ['<edges>']
    for eid, a, b, sp in _city_edges():
        edges.append('  <edge id="%s" from="%s" to="%s" numLanes="1" speed="%.2f"/>' % (eid, a, b, sp))
    edges.append('</edges>')
    return "\n".join(nodes) + "\n", "\n".join(edges) + "\n"


def network_texts(scenario="straight"):
    if scenario == "city":
        return _city_text()
    nodes = ['<nodes>']
    edges = ['<edges>']
    if scenario == "straight":
        for i in range(NUM_ZONES + 1):
            nodes.append('  <node id="n%d" x="%.1f" y="0.0"/>' % (i, i * ZONE_LEN))
        for i in range(NUM_ZONES):
            edges.append('  <edge id="e%d" from="n%d" to="n%d" numLanes="%d" speed="%.2f"/>' % (i, i, i + 1, NUM_LANES, SPEED))
            edges.append('  <edge id="w%d" from="n%d" to="n%d" numLanes="%d" speed="%.2f"/>' % (i, i + 1, i, NUM_LANES, SPEED))
    else:
        cx = CENTER * ZONE_LEN
        for i in range(NUM_ZONES + 1):
            if i != CENTER:
                nodes.append('  <node id="n%d" x="%.1f" y="0.0"/>' % (i, i * ZONE_LEN))
        for k in range(RING_NODES):
            a = 2 * math.pi * k / RING_NODES
            nodes.append('  <node id="q%d" x="%.2f" y="%.2f" type="priority"/>'
                         % (k, cx + RING_R * math.cos(a), RING_R * math.sin(a)))
        nodes.append('  <node id="nn" x="%.1f" y="150.0"/>' % cx)
        nodes.append('  <node id="ns" x="%.1f" y="-150.0"/>' % cx)
        west_q, east_q = RING_NODES // 2, 0           # q6 = ouest (180 deg), q0 = est (0 deg)
        for i in range(NUM_ZONES):
            e_from = "n%d" % i
            e_to = "n%d" % (i + 1)
            if i == CENTER - 1:
                e_to = "q%d" % west_q                 # e6 : n6 -> q6
            if i == CENTER:
                e_from = "q%d" % east_q               # e7 : q0 -> n8
            edges.append('  <edge id="e%d" from="%s" to="%s" numLanes="1" speed="%.2f"/>' % (i, e_from, e_to, SPEED))
            w_from, w_to = e_to, e_from               # sens inverse
            edges.append('  <edge id="w%d" from="%s" to="%s" numLanes="1" speed="%.2f"/>' % (i, w_from, w_to, SPEED))
        for k in range(RING_NODES):                   # anneau, sens anti-horaire (circulation a droite)
            edges.append('  <edge id="r%d" from="q%d" to="q%d" numLanes="1" speed="%.2f"/>'
                         % (k, k, (k + 1) % RING_NODES, RING_SPEED))
        north_q, south_q = RING_NODES // 4, 3 * RING_NODES // 4      # q3 (90 deg), q9 (270 deg)
        edges.append('  <edge id="an_in" from="nn" to="q%d" numLanes="1" speed="%.2f"/>' % (north_q, SPEED))
        edges.append('  <edge id="an_out" from="q%d" to="nn" numLanes="1" speed="%.2f"/>' % (north_q, SPEED))
        edges.append('  <edge id="as_in" from="ns" to="q%d" numLanes="1" speed="%.2f"/>' % (south_q, SPEED))
        edges.append('  <edge id="as_out" from="q%d" to="ns" numLanes="1" speed="%.2f"/>' % (south_q, SPEED))
    nodes.append('</nodes>')
    edges.append('</edges>')
    return "\n".join(nodes) + "\n", "\n".join(edges) + "\n"


def write_network(scenario="straight"):
    os.makedirs(SUMO_DIR, exist_ok=True)
    nod, edg, net = _path(scenario, ".nod.xml"), _path(scenario, ".edg.xml"), _path(scenario, ".net.xml")
    nt, et = network_texts(scenario)
    _write_atomic(nod, nt)
    _write_atomic(edg, et)
    cmd = [find_sumo_tool("netconvert"), "--node-files", nod, "--edge-files", edg,
           "-o", net, "--no-turnarounds"]
    if scenario != "straight":
        cmd.append("--roundabouts.guess")      # anneau reconnu : priorite aux vehicules deja dedans
    subprocess.run(cmd, check=True)
    return net


# ------------------------------------------------------------------ vehicules
def route_edges(scenario="straight"):
    east = ["e%d" % i for i in range(NUM_ZONES)]
    west = ["w%d" % i for i in reversed(range(NUM_ZONES))]
    routes = {"east": east, "west": west}
    if scenario != "straight":
        wq, eq = RING_NODES // 2, 0
        ring = lambda a, b: ["r%d" % (k % RING_NODES) for k in range(a, b)]
        # est  : ... e6 -> anneau q6 -> q0 (par le sud, anti-horaire) -> e7 ...
        routes["east"] = east[:CENTER] + ring(wq, RING_NODES) + east[CENTER:]
        # ouest: ... w7 -> anneau q0 -> q6 (par le nord) -> w6 ...
        routes["west"] = west[:NUM_ZONES - CENTER] + ring(0, wq) + west[NUM_ZONES - CENTER:]
        nq, sq = RING_NODES // 4, 3 * RING_NODES // 4
        routes["cross_ns"] = ["an_in"] + ring(nq, sq) + ["as_out"]
        routes["cross_sn"] = ["as_in"] + ring(sq, RING_NODES + nq) + ["an_out"]
    return routes


def city_routes(num_vehicles, seed=1, waypoints=4):
    """Itineraires aleatoires dans la ville : chaque vehicule enchaine `waypoints` destinations
    (plus court chemin sans demi-tour interdit) pour circuler longtemps."""
    import random
    from collections import deque
    info = {eid: (a, b) for eid, a, b, _ in _city_edges()}
    out = {}
    for eid, (a, b) in info.items():
        out.setdefault(a, []).append(eid)

    def bfs(src, dst):
        prev, dq = {src: None}, deque([src])
        while dq:
            cur = dq.popleft()
            if cur == dst:
                break
            for nxt in out.get(info[cur][1], []):
                if info[nxt][1] == info[cur][0] or nxt in prev:      # pas de demi-tour
                    continue
                prev[nxt] = cur
                dq.append(nxt)
        if dst not in prev:
            return None
        path, c = [], dst
        while c is not None:
            path.append(c)
            c = prev[c]
        return path[::-1]

    rnd = random.Random(seed)
    ids = sorted(e for e in info if not e.startswith("R"))
    routes = []
    for _ in range(num_vehicles):
        route = [rnd.choice(ids)]
        for _ in range(waypoints):
            p = bfs(route[-1], rnd.choice(ids))
            if p and len(p) > 1:
                route += p[1:]
        routes.append(route)
    return routes


def make_routes(num_vehicles, spread=40.0, scenario="straight", cross=10, path=None, seed=1):
    """Vehicules v0..v(N-1) (un sur deux vers l'est / l'ouest) ; en plus, `cross` vehicules x0..
    sur la route transversale (rond-point uniquement). Departs tries (exige par SUMO).
    `seed` ne sert qu'au scenario "city" (itineraires aleatoires)."""
    os.makedirs(SUMO_DIR, exist_ok=True)
    path = path or _path(scenario, ".rou.xml")
    if scenario == "city":
        return _make_city_routes(num_vehicles, spread, path, seed)
    routes = route_edges(scenario)
    items = []
    for i in range(num_vehicles):
        items.append((i * spread / max(1, num_vehicles),
                      '  <vehicle id="v%d" type="car" route="%s" depart="%.2f" departLane="free" departSpeed="max"/>'
                      % (i, "east" if i % 2 == 0 else "west", i * spread / max(1, num_vehicles))))
    if scenario != "straight":
        for j in range(cross):
            d = (j + 0.5) * spread / max(1, cross)
            items.append((d, '  <vehicle id="x%d" type="car" route="%s" depart="%.2f" departLane="free" departSpeed="max"/>'
                          % (j, "cross_ns" if j % 2 == 0 else "cross_sn", d)))
    items.sort(key=lambda t: t[0])
    with open(path, "w") as f:
        f.write('<routes>\n')
        f.write('  <vType id="car" accel="2.6" decel="4.5" sigma="0.3" length="4.5" '
                'maxSpeed="%.2f" speedFactor="1.0" speedDev="0.0" color="200,200,200"/>\n' % SPEED)
        for rid, edges in routes.items():
            f.write('  <route id="%s" edges="%s"/>\n' % (rid, " ".join(edges)))
        for _, line in items:
            f.write(line + "\n")
        f.write('</routes>\n')
    return path


def _make_city_routes(num_vehicles, spread, path, seed=1):
    lines = ['<routes>\n']
    # vehicules volontairement agrandis (6 m x 2,6 m) pour rester visibles a l'ecran
    lines.append('  <vType id="car" accel="2.6" decel="4.5" sigma="0.3" length="6.0" width="2.6" minGap="2.0" '
                 'maxSpeed="%.2f" speedFactor="1.0" speedDev="0.0" color="200,200,200"/>\n' % CITY_SPEED)
    for i, route in enumerate(city_routes(num_vehicles, seed)):
        d = i * spread / max(1, num_vehicles)
        lines.append('  <vehicle id="v%d" type="car" depart="%.2f" departLane="free" departSpeed="max">\n'
                     '    <route edges="%s"/>\n  </vehicle>\n' % (i, d, " ".join(route)))
    lines.append('</routes>\n')
    _write_atomic(path, "".join(lines))
    return path


def write_config(scenario="straight", end=400, routes_variant=None):
    """Fichier .sumocfg ; routes_variant = suffixe de fichier de routes (ex. graines)."""
    suffix = "" if routes_variant is None else "_%s" % routes_variant
    cfg = _path(scenario, "%s.sumocfg" % suffix)
    teleport = -1 if scenario == "straight" else 120
    with open(cfg, "w") as f:
        f.write('<configuration>\n'
                '  <input>\n'
                '    <net-file value="%s.net.xml"/>\n'
                '    <route-files value="%s%s.rou.xml"/>\n'
                '  </input>\n'
                '  <time>\n'
                '    <begin value="0"/>\n'
                '    <end value="%d"/>\n'
                '    <step-length value="0.5"/>\n'
                '  </time>\n'
                '  <processing>\n'
                '    <time-to-teleport value="%d"/>\n'
                '  </processing>\n'
                '  <report>\n'
                '    <no-step-log value="true"/>\n'
                '  </report>\n'
                '</configuration>\n' % (_prefix(scenario), _prefix(scenario), suffix, end, teleport))
    return cfg


def _same(path, text):
    return os.path.isfile(path) and open(path).read() == text


def ensure_setup(num_vehicles, spread, scenario="straight", cross=10, route_seed=None):
    """Prepare le reseau + les routes + le .sumocfg. route_seed : variante de
    routes dediee (v2x_city_r<seed>.rou.xml) pour des runs paralleles et une
    mobilite differente par graine."""
    nt, et = network_texts(scenario)
    if not (os.path.isfile(_path(scenario, ".net.xml"))
            and _same(_path(scenario, ".nod.xml"), nt) and _same(_path(scenario, ".edg.xml"), et)):
        write_network(scenario)          # reseau absent ou ancien : on le (re)cree
    variant = None if route_seed is None else "r%d" % route_seed
    if variant is None:
        make_routes(num_vehicles, spread, scenario, cross)
    else:
        make_routes(num_vehicles, spread, scenario, cross,
                    path=os.path.join(SUMO_DIR, _prefix(scenario) + "_%s.rou.xml" % variant),
                    seed=route_seed)
    return write_config(scenario, routes_variant=variant)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--scenario", choices=["straight", "roundabout", "city"], default="straight")
    ap.add_argument("--vehicles", type=int, default=50)
    ap.add_argument("--spread", type=float, default=40.0)
    ap.add_argument("--cross", type=int, default=10)
    a = ap.parse_args()
    write_network(a.scenario)
    make_routes(a.vehicles, a.spread, a.scenario, a.cross)
    print("OK :", write_config(a.scenario))
