"""API du tableau de bord V2X (FastAPI).

Deux modes :
 - REPLAY : rejeu d'une run accident enregistree (positions.csv, handovers.csv,
   accident_*.csv, sim_trace.csv) diffusee comme un flux temps reel ;
 - LIVE   : lancement reel d'une co-simulation SUMO + YAFS (accident physique,
   architecture au choix parmi A-E) diffusee au fur et a mesure.

Usage : PYTHONPATH=src python -m api --port 8000
"""
from api.app import create_app

__all__ = ["create_app"]
