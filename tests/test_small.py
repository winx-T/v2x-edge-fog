"""Petit test (5 vehicules, 15 s simulees, architecture D) pour valider le montage.
Mesure de 5 s a 10 s (fenetre de config/simulation.yaml).
Usage :  python tests/test_small.py"""
import os, sys, logging, tempfile

import pandas as pd

from yafs_simulation.runner import run_one
from metrics.analyze import summarize

logging.basicConfig(level=logging.ERROR)

SIM_MS = 15000
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(tempfile.gettempdir(), "v2x_results_test")
csv = run_one("D_EDGE_FOG_CLOUD", 5, SIM_MS, out)
raw = pd.read_csv(csv)
print("\n--- 6 premieres lignes du CSV ---")
print(raw.head(6).to_string())
print("\n--- resume ---")
summary = summarize(csv, 5, SIM_MS)
print(summary.round(2).to_string(index=False))
assert (summary.completed > 0).all(), "une application n'a recu aucune reponse"
print("\nOK : le montage YAFS fonctionne.")
