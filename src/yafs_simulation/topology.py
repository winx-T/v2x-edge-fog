"""
Topologie V2X pour YAFS : Cloud - 2 Fog - 14 RSU (Edge) - N vehicules.
N'importe PAS yafs : retourne un dict JSON a donner a Topology().load(...).
Les valeurs viennent de config/topology.yaml.

UNITES YAFS (a garder partout) :
  temps = milliseconde (ms)
  BW    = Mo par ms : temps d'emission = octets / (BW * 1e6)
          ex. 100 Mbit/s = 12.5 Mo/s = 0.0125 Mo/ms
  PR    = delai de propagation (ms)
  IPT   = instructions par ms (1e6 = 1000 MIPS)
"""
import random

from common.config import load


def mbps_to_bw(mbps):
    """Mbit/s -> Mo par ms (unite BW de YAFS)."""
    return mbps / 8000


def mips_to_ipt(mips):
    """MIPS -> instructions par ms (unite IPT de YAFS)."""
    return mips * 1000


# ---------------- PARAMETRES (config/topology.yaml) ----------------
_C = load("topology")
_T, _L = _C["tiers"], _C["links"]

NUM_RSU = _T["rsu"]["count"]
NUM_FOG = _T["fog"]["count"]

IPT_EDGE = mips_to_ipt(_T["rsu"]["mips"])
IPT_FOG = mips_to_ipt(_T["fog"]["mips"])
IPT_CLOUD = mips_to_ipt(_T["cloud"]["mips"])
IPT_VEHICLE = mips_to_ipt(_T["vehicle"]["mips"])

BW_VEH_RSU = mbps_to_bw(_L["vehicle_rsu"]["bandwidth_mbps"])
BW_RSU_FOG = mbps_to_bw(_L["rsu_fog"]["bandwidth_mbps"])
BW_FOG_CLOUD = mbps_to_bw(_L["fog_cloud"]["bandwidth_mbps"])

PR_VEH_RSU = _L["vehicle_rsu"]["delay_ms"]
PR_RSU_FOG = _L["rsu_fog"]["delay_ms"]
PR_FOG_CLOUD = _L["fog_cloud"]["delay_ms"]

# nombre de repliques (~ coeurs/VM) par noeud de chaque couche
REPLICAS = {tier: _T[tier]["replicas"] for tier in ("rsu", "fog", "cloud")}

# ---------------- IDENTIFIANTS ----------------
CLOUD_ID = 0
FOG_IDS = list(range(1, 1 + NUM_FOG))                        # 1, 2
RSU_IDS = list(range(1 + NUM_FOG, 1 + NUM_FOG + NUM_RSU))    # 3 .. 16
FIRST_VEHICLE_ID = 1 + NUM_FOG + NUM_RSU                     # 17


def fog_of_rsu(rsu_index):
    """Fog 1 couvre les RSU 0..6, Fog 2 les RSU 7..13."""
    return FOG_IDS[0] if rsu_index < NUM_RSU // 2 else FOG_IDS[1]


def build_topology(num_vehicles, rsu_of_vehicle=None, seed=1):
    """
    rsu_of_vehicle : liste (longueur num_vehicles) d'indices de RSU 0..13.
                     Par defaut : tirage aleatoire. Sinon : issu de SUMO (zones_N.json).
    """
    rnd = random.Random(seed)
    if rsu_of_vehicle is None:
        rsu_of_vehicle = [rnd.randrange(NUM_RSU) for _ in range(num_vehicles)]

    topo = {"entity": [], "link": []}
    E, L = topo["entity"], topo["link"]

    E.append({"id": CLOUD_ID, "model": "cloud", "mytag": "cloud",
              "IPT": IPT_CLOUD, "RAM": _T["cloud"]["ram"], "COST": 3, "WATT": 20.0})
    for f in FOG_IDS:
        E.append({"id": f, "model": "fog", "mytag": "fog", "IPT": IPT_FOG,
                  "RAM": _T["fog"]["ram"], "COST": 2, "WATT": 30.0})
        L.append({"s": CLOUD_ID, "d": f, "BW": BW_FOG_CLOUD, "PR": PR_FOG_CLOUD})
    for i, r in enumerate(RSU_IDS):
        E.append({"id": r, "model": "rsu", "mytag": "rsu", "IPT": IPT_EDGE,
                  "RAM": _T["rsu"]["ram"], "COST": 3, "WATT": 40.0})
        L.append({"s": fog_of_rsu(i), "d": r, "BW": BW_RSU_FOG, "PR": PR_RSU_FOG})
    for v in range(num_vehicles):
        vid = FIRST_VEHICLE_ID + v
        E.append({"id": vid, "model": "vehicle", "mytag": "vehicle", "IPT": IPT_VEHICLE,
                  "RAM": _T["vehicle"]["ram"], "COST": 0, "WATT": 10.0})
        L.append({"s": RSU_IDS[rsu_of_vehicle[v]], "d": vid,
                  "BW": BW_VEH_RSU, "PR": PR_VEH_RSU})
    return topo
