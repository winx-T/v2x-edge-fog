"""Synchronisation SUMO -> YAFS en mode live : rattachement des vehicules a la
RSU la plus proche (handovers) + journalisation.

Le HandoverTracker observe les positions TraCI a chaque pas, calcule la zone
(= RSU Edge) de chaque vehicule au sens de la distance euclidienne aux 14 RSU
de la grille ville (scenarios/road/city_geometry.json) et :
  - met a jour la table de routage du selecteur YAFS (update_vehicle_rsu_batch),
    qui reconstruit le graphe de routage (lien radio vehicule -> RSU courant) ;
  - journalise chaque rattachement et chaque handover dans handovers.csv :

        t_s,vehicle,old_rsu,new_rsu,handovers_total

    old_rsu est vide au premier rattachement d'un vehicule ;
    handovers_total cumule les handovers reels (rattachements initiaux exclus),
    toutes les lignes d'un meme pas portent le total final du pas.

Retour de update() : [(noeud_vehicule, ancienne_rsu | None, nouvelle_rsu)] —
le rattachement initial porte ancienne = None (filtre par l'observer).
"""
import csv
import json
import os

from common.paths import ROOT
from yafs_simulation.topology import FIRST_VEHICLE_ID, RSU_IDS

GEOMETRY_PATH = os.path.join(ROOT, "scenarios", "road", "city_geometry.json")


def _rsu_positions():
    """Positions (x, y) SUMO des 14 RSU, indicees par zone (ordre de RSU_IDS)."""
    with open(GEOMETRY_PATH, encoding="utf-8") as f:
        geo = json.load(f)
    by_node = {r["node"]: (float(r["x"]), float(r["y"])) for r in geo["rsu"]}
    return [by_node[n] for n in RSU_IDS]


class HandoverTracker:
    """Suit les rattachements vehicule -> RSU et alimente le selecteur YAFS."""

    def __init__(self, selector, num_vehicles, handover_csv):
        self.selector = selector
        self.num_vehicles = num_vehicles
        self.rsu_positions = _rsu_positions()
        self.current = {}          # noeud vehicule -> noeud RSU courant
        self.total_handovers = 0   # cumul des handovers reels
        self._f = open(handover_csv, "w", newline="", encoding="utf-8")
        self._w = csv.writer(self._f)
        self._w.writerow(["t_s", "vehicle", "old_rsu", "new_rsu", "handovers_total"])

    # ------------------------------------------------------------ zone
    def _zone_of(self, x, y):
        """Indice (0..13) de la RSU la plus proche (distance euclidienne)."""
        best, best_d = 0, None
        for i, (rx, ry) in enumerate(self.rsu_positions):
            d = (x - rx) ** 2 + (y - ry) ** 2
            if best_d is None or d < best_d:
                best, best_d = i, d
        return best

    # ------------------------------------------------------------ un pas SUMO
    def update(self, traci, t_s):
        """Rapproche les attachements des positions reelles ; retourne les
        changements (noeud_vehicule, ancienne | None, nouvelle)."""
        assignments = {}
        changes = []
        seen = set()
        for name in traci.vehicle.getIDList():
            if not name.startswith("v") or not name[1:].isdigit():
                continue
            idx = int(name[1:])
            if idx >= self.num_vehicles:
                continue
            node = FIRST_VEHICLE_ID + idx
            seen.add(node)
            x, y = traci.vehicle.getPosition(name)
            rsu = RSU_IDS[self._zone_of(x, y)]
            if self.current.get(node) != rsu:
                changes.append((node, self.current.get(node), rsu))
                assignments[node] = rsu
                self.current[node] = rsu
        # departs : le vehicule quitte le reseau -> reattachement a son retour
        for node in [n for n in self.current if n not in seen]:
            del self.current[node]

        if changes:
            self.total_handovers += sum(1 for _, old, _ in changes if old is not None)
            for node, old, rsu in sorted(changes):
                self._w.writerow([round(t_s, 2), node,
                                   "" if old is None else old, rsu,
                                   self.total_handovers])
            self._f.flush()
            if assignments:
                self.selector.update_vehicle_rsu_batch(assignments)
        return changes

    def close(self):
        if not self._f.closed:
            self._f.close()
