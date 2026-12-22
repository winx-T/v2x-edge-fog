"""Utilitaires communs SUMO/TraCI."""
import os, sys

NUM_ZONES = 14
FIRST_FOG_ZONES = range(0, 7)      # Fog 1 : zones 0..6 ; Fog 2 : zones 7..13


def import_traci():
    home = os.environ.get("SUMO_HOME")
    if not home:
        # detection auto (pip eclipse-sumo / installation systeme) pour garder
        # les outils (traci, sumolib) coherents avec le binaire utilise
        from mobility import sumo_network
        home = sumo_network._sumo_home()
        if home:
            os.environ["SUMO_HOME"] = home
    if home:                                    # utilise les outils de la meme version que SUMO
        sys.path.insert(0, os.path.join(home, "tools"))
    import traci
    return traci


RING_ZONE = 7        # le rond-point (anneau + routes transversales) appartient a la zone 7


def zone_of_road(road_id):
    """e5 / w5 -> 5 ; anneau (r..) et routes transversales (a..) -> zone 7 ;
    arete interne (:n5_0) ou vide -> None."""
    if not road_id or road_id.startswith(":"):
        return None
    if road_id[0] in "ew":
        try:
            return int(road_id[1:])
        except ValueError:
            return None
    if road_id[0] in "ra":
        return RING_ZONE
    return None


def fog_of_zone(zone):
    return 0 if zone < NUM_ZONES // 2 else 1
