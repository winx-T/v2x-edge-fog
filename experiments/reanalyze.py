"""
Reconstruit les resumes a partir des simulations deja faites, sans les relancer.
Cherche tous les  <CONFIG>_<N>/seed_<s>/sim_trace.csv  (ou <CONFIG>_<N>/sim_trace.csv).

Usage :  python experiments/reanalyze.py --results results/raw/sumo
         (resultats dans results/processed/<meme nom>/, ou --out ; --time par defaut :
          duration_ms de config/simulation.yaml)
"""
import os, glob, argparse, sys

import pandas as pd

from common.config import load
from common.paths import RAW_DIR, PROCESSED_DIR
from metrics.analyze import summarize, link_load
from metrics.aggregate import aggregate

ap = argparse.ArgumentParser()
ap.add_argument("--time", type=float, default=load("simulation")["duration_ms"],
                help="duree simulee (ms) utilisee au lancement")
ap.add_argument("--results", default=os.path.join(RAW_DIR, "sumo"), help="dossier des traces brutes")
ap.add_argument("--out", default=None, help="dossier des resultats (defaut : results/processed/<nom>)")
a = ap.parse_args()

root = os.path.abspath(a.results)
print("Recherche dans :", root)
frames, loads = [], []
for csv in sorted(glob.glob(os.path.join(root, "**", "sim_trace.csv"), recursive=True)):
    d = os.path.dirname(csv)
    seed = 1
    if os.path.basename(d).startswith("seed_"):
        seed = int(os.path.basename(d)[5:])
        d = os.path.dirname(d)
    name = os.path.basename(d)
    if "_" not in name or not name.rsplit("_", 1)[1].isdigit():
        continue
    cfg, n = name.rsplit("_", 1)
    r = summarize(csv, int(n), a.time)
    for col, val in (("seed", seed), ("vehicles", int(n)), ("config", cfg)):
        r.insert(0, col, val)
    frames.append(r)
    loads.append(dict(config=cfg, vehicles=int(n), seed=seed, **link_load(csv, a.time)))

if not frames:
    print("\nAucun fichier sim_trace.csv de type <CONFIG>_<N> trouve.")
    print("-> indiquez le bon dossier avec --results, ou relancez experiments/run_experiments.py")
    sys.exit(1)

dest = a.out or os.path.join(PROCESSED_DIR, os.path.basename(root))
os.makedirs(dest, exist_ok=True)
summary = pd.concat(frames)
summary.to_csv(os.path.join(dest, "summary.csv"), index=False)
aggregate(summary).to_csv(os.path.join(dest, "summary_agg.csv"), index=False)
pd.DataFrame(loads).to_csv(os.path.join(dest, "link_load.csv"), index=False)
print("ecrit dans", dest)
