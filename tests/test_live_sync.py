"""Test du rattachement initial et d'un handover (integration/live_sync.py).

Un faux traci sert des positions connues : le vehicule v0 part sous la RSU de
la zone 0 (50, 150) puis se deplace sous la RSU de la zone 3 (150, 50). On
verifie : rattachement initial (old_rsu vide), handover journalise une seule
fois, compteur cumule, depart/re-entree.
"""
import csv
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from integration.live_sync import HandoverTracker  # noqa: E402
from yafs_simulation.topology import FIRST_VEHICLE_ID, RSU_IDS  # noqa: E402


class _FakeVehicle:
    def __init__(self, name, x, y):
        self.name, self.x, self.y = name, x, y


class _FakeTraci:
    """Juste ce qu'utilise HandoverTracker : getIDList + getPosition."""

    def __init__(self, vehicles):
        self._vehicles = vehicles
        self.vehicle = self
        self.time = 0.0

    def getIDList(self):
        return [v.name for v in self._vehicles]

    def getPosition(self, name):
        v = next(v for v in self._vehicles if v.name == name)
        return v.x, v.y


class _FakeSelector:
    """Enregistre les batches d'attachements recus."""

    def __init__(self):
        self.vehicle_rsu = {}
        self.batches = []

    def update_vehicle_rsu_batch(self, assignments):
        self.batches.append(dict(assignments))
        self.vehicle_rsu.update(assignments)


def main():
    n = 5
    node0 = FIRST_VEHICLE_ID                      # 17
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "handovers.csv")
        sel = _FakeSelector()
        tr = HandoverTracker(sel, n, path)

        # t=0.5 : v0 sous la RSU de la zone 0 (50,150) — rattachement initial
        traci = _FakeTraci([_FakeVehicle("v0", 52.0, 148.0)])
        changes = tr.update(traci, 0.5)
        assert changes == [(node0, None, RSU_IDS[0])], changes
        assert sel.vehicle_rsu[node0] == RSU_IDS[0]

        # t=1.0 : aucune modification -> aucun changement
        assert tr.update(traci, 1.0) == []
        assert sel.batches.__len__() == 1

        # t=1.5 : v0 passe sous la RSU de la zone 3 (150,50) — handover
        traci = _FakeTraci([_FakeVehicle("v0", 151.0, 52.0)])
        changes = tr.update(traci, 1.5)
        assert changes == [(node0, RSU_IDS[0], RSU_IDS[3])], changes

        # t=2.0 : v0 disparait (arrivee) puis revient a t=2.5 -> re-rattachement
        assert tr.update(_FakeTraci([]), 2.0) == []
        traci = _FakeTraci([_FakeVehicle("v0", 151.0, 52.0)])
        changes = tr.update(traci, 2.5)
        assert changes == [(node0, None, RSU_IDS[3])], changes

        # vehicule hors flotte (v9 >= 5) : ignore
        changes = tr.update(_FakeTraci([_FakeVehicle("v9", 0.0, 0.0)]), 3.0)
        assert changes == [], changes

        tr.close()

        rows = list(csv.DictReader(open(path)))
        assert [r["old_rsu"] for r in rows] == ["", "3", ""], rows
        assert [r["new_rsu"] for r in rows] == [str(RSU_IDS[0]), str(RSU_IDS[3]), str(RSU_IDS[3])]
        # compteur : le handover seul compte ; les rattachements non
        assert [r["handovers_total"] for r in rows] == ["0", "1", "1"], rows
        assert [r["t_s"] for r in rows] == ["0.5", "1.5", "2.5"], rows

    print("test_live_sync : OK (rattachement, handover, depart/re-entree, CSV)")


if __name__ == "__main__":
    main()
