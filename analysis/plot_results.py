"""Trace les graphes des slides a partir d'un summary_agg.csv (moyenne et IC 95 % sur les graines).
Usage :  python analysis/plot_results.py results/processed/sumo/summary_agg.csv
(les images sont ecrites a cote du fichier)"""
import os, sys

import pandas as pd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

from common.paths import PROCESSED_DIR
from metrics.analyze import DEADLINE_MS

path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(PROCESSED_DIR, "sumo", "summary_agg.csv")
df = pd.read_csv(path)
apps = list(DEADLINE_MS)
label = {"A_CLOUD_ONLY": "A Cloud seul", "B_EDGE_CLOUD": "B Edge+Cloud",
         "C_FOG_CLOUD": "C Fog+Cloud", "D_EDGE_FOG_CLOUD": "D Edge+Fog+Cloud"}
# petit decalage horizontal pour voir les courbes qui se superposent (meme placement)
offset = {"A_CLOUD_ONLY": -9, "B_EDGE_CLOUD": -3, "C_FOG_CLOUD": 3, "D_EDGE_FOG_CLOUD": 9}
style = {"A_CLOUD_ONLY": ("#d62728", "o"), "B_EDGE_CLOUD": ("#2ca02c", "s"),
         "C_FOG_CLOUD": ("#ff7f0e", "^"), "D_EDGE_FOG_CLOUD": ("#1f77b4", "D")}

charts = [
    ("mean_ms", "Latence moyenne (ms)", "latence_moyenne.png", True),
    ("p95_ms", "Latence p95 (ms)", "latence_p95.png", True),
    ("success_rate", "Part des requetes dans l'echeance", "taux_succes.png", False),
    ("pdr", "PDR (reponses recues / requetes)", "pdr.png", False),
    ("cpu_util", "Charge CPU du service", "charge_cpu.png", False),
]
for metric, title, fname, logy in charts:
    if metric + "_mean" not in df:
        continue
    fig, axes = plt.subplots(1, len(apps), figsize=(5 * len(apps), 4))
    for ax, app in zip(axes, apps):
        for cfg, g in df[df.app == app].groupby("config"):
            g = g.sort_values("vehicles")
            color, marker = style.get(cfg, (None, "o"))
            ax.errorbar(g.vehicles + offset.get(cfg, 0), g[metric + "_mean"], yerr=g.get(metric + "_ci95"),
                        marker=marker, color=color, capsize=3, alpha=.85, label=label.get(cfg, cfg))
        if metric in ("mean_ms", "p95_ms"):
            ax.axhline(DEADLINE_MS[app], color="grey", ls="--", lw=1, label="echeance")
        ax.set_title(app); ax.set_xlabel("Nombre de vehicules"); ax.set_ylabel(title)
        if logy:
            ax.set_yscale("log")
        elif metric in ("success_rate", "pdr", "cpu_util"):
            ax.set_ylim(-0.03, 1.05)
        ax.grid(alpha=.3)
    axes[0].legend(fontsize=8)
    fig.tight_layout()
    out = os.path.join(os.path.dirname(path), fname)
    fig.savefig(out, dpi=150)
    plt.close(fig)
    print("ecrit", out)
