"""Exporte la geometrie du reseau SUMO (ville) en JSON pour le tableau de bord.

Lit scenarios/road/v2x_city.nod.xml (noeuds) et v2x_city.edg.xml (aretes),
calcule les positions des 14 RSU (centres de cellules, comme HandoverTracker),
les 2 Fog (centroide des RSU desservis) et le Cloud (marqueur).
Sortie : scenarios/road/city_geometry.json

Usage : PYTHONPATH=src python experiments/export_geometry.py
"""
import json
import os
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

from common.paths import ROAD_DIR
from mobility import sumo_network
from yafs_simulation.topology import RSU_IDS, FOG_IDS, CLOUD_ID


def _positions(nod_path):
    root = ET.parse(nod_path).getroot()
    return {n.get("id"): (float(n.get("x")), float(n.get("y"))) for n in root.findall("node")}


def _edges(edg_path):
    root = ET.parse(edg_path).getroot()
    return [{"id": e.get("id"), "from": e.get("from"), "to": e.get("to"),
             "ring": e.get("id").startswith("R")}
            for e in root.findall("edge")]


def _rsu_positions():
    """Meme logique que HandoverTracker : centres des cellules 4x4, hors 2 coins."""
    n = sumo_network.CITY_N
    spacing = sumo_network.CITY_SPACING
    corners = {}
    for i in range(n):
        for j in range(n):
            corners[(i, j)] = (i * spacing, j * spacing)
    skip = {(0, 0), (n - 2, n - 2)}
    out = []
    for i in range(n - 1):
        for j in range(n - 1):
            if (i, j) in skip:
                continue
            x0, y0 = corners[(i, j)]
            x1, y1 = corners[(i + 1, j + 1)]
            out.append(((x0 + x1) / 2, (y0 + y1) / 2))
    return out


def main():
    rsu = _rsu_positions()
    fog_centroids = {FOG_IDS[0]: [0.0, 0.0], FOG_IDS[1]: [0.0, 0.0]}
    for idx, (x, y) in enumerate(rsu):
        fid = FOG_IDS[0] if idx < len(rsu) // 2 else FOG_IDS[1]
        fog_centroids[fid][0] += x
        fog_centroids[fid][1] += y
    half = len(rsu) // 2
    fog = {fid: (round(s[0] / half, 1), round(s[1] / half, 1)) for fid, s in fog_centroids.items()}

    data = {
        "junctions": _positions(os.path.join(ROAD_DIR, "v2x_city.nod.xml")),
        "edges": _edges(os.path.join(ROAD_DIR, "v2x_city.edg.xml")),
        "rsu": [{"node": RSU_IDS[i], "x": round(x, 1), "y": round(y, 1),
                 "fog": FOG_IDS[0] if i < half else FOG_IDS[1]}
                for i, (x, y) in enumerate(rsu)],
        "fog": [{"node": fid, "x": x, "y": y} for fid, (x, y) in fog.items()],
        "cloud": {"node": CLOUD_ID},
    }
    xs = [x for x, _ in data["junctions"].values()]
    ys = [y for _, y in data["junctions"].values()]
    data["extent"] = [min(xs), min(ys), max(xs), max(ys)]
    out = os.path.join(ROAD_DIR, "city_geometry.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f)
    print("OK :", out, "|", len(data["junctions"]), "noeuds,", len(data["edges"]), "aretes,",
          len(data["rsu"]), "RSU")


if __name__ == "__main__":
    main()
