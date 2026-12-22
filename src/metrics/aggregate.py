"""Moyenne et intervalle de confiance a 95 % sur les graines (seeds)."""
import numpy as np
import pandas as pd

# quantile 0.975 de la loi de Student pour n-1 degres de liberte (n = 2..10)
_T975 = {1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262}


def _ci95(series):
    """Demi-largeur de l'IC 95 % (Student) d'une serie de valeurs par graine."""
    v = series.dropna()
    if len(v) < 2:
        return np.nan
    return _T975.get(len(v) - 1, 1.96) * v.std(ddof=1) / np.sqrt(len(v))

METRICS = ["sent", "completed", "pdr", "success_rate", "throughput_rps", "mean_ms", "p50_ms",
           "p95_ms", "uplink_ms", "compute_queue_ms", "downlink_ms", "cpu_util",
           "service_ms_mean", "service_rsu_ms_mean", "service_fog_ms_mean", "service_cloud_ms_mean",
           "cpu_rsu_util", "cpu_fog_util", "cpu_cloud_util", "in_flight_or_unobserved"]


def aggregate(df, keys=("config", "vehicles", "app", "tier")):
    """df : une ligne par (config, vehicles, app, seed). Retourne <metrique>_mean et
    <metrique>_ci95 (demi-largeur de l'intervalle) par (config, vehicles, app)."""
    rows = []
    for k, g in df.groupby(list(keys)):
        row = dict(zip(keys, k))
        row["seeds"] = len(g)
        for col in METRICS:
            if col not in g:
                continue
            v = g[col].dropna()
            row[col + "_mean"] = v.mean() if len(v) else np.nan
            row[col + "_std"] = v.std(ddof=1) if len(v) > 1 else np.nan
            row[col + "_ci95"] = (_T975.get(len(v) - 1, 1.96) * v.std(ddof=1) / np.sqrt(len(v))
                                  if len(v) > 1 else np.nan)
        rows.append(row)
    return pd.DataFrame(rows)
