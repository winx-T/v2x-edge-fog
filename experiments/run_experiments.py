"""
Lance les architectures A, B, C, D, E pour plusieurs nombres de vehicules et plusieurs graines.
Valeurs par defaut : config/simulation.yaml.

Usage :  python experiments/run_experiments.py --sumo          (positions issues de SUMO)
         python experiments/run_experiments.py                 (positions aleatoires)
         python experiments/run_experiments.py --vehicles 50 200 --seeds 1 2 3 --jobs 4

Scenario accident (mode live, mobilite reelle SUMO + accident PHYSIQUE) :
         python experiments/run_experiments.py --scenario accident \
                --configs A_CLOUD_ONLY B_EDGE_CLOUD C_FOG_CLOUD D_EDGE_FOG_CLOUD E_ADAPTIVE \
                --seeds 1 2 3 4 5 --jobs 3

Sorties : traces brutes -> results/raw/<nom>/<CONFIG>_<N>/seed_<s>/sim_trace*.csv
          resultats     -> results/processed/<nom>/
               summary.csv      une ligne par (architecture, vehicules, application, graine)
               summary_agg.csv  moyenne et IC 95 % sur les graines
               link_load.csv    debit moyen des liens par simulation
          (<nom> = "random" ou "sumo", ou --name)

Scenario accident -> results_accident/<CONFIG>_<N>/seed_<s>/
               positions.csv, handovers.csv, accident_*.csv/json, sim_trace*.csv
               + accident_summary_agg.csv (moyennes et IC 95 % sur les graines)
               + accident_delays_all.csv (tous les delais par vehicule)
"""
import os, json, argparse, logging
from concurrent.futures import ProcessPoolExecutor

import pandas as pd

from common.config import load
from common.paths import RAW_DIR, PROCESSED_DIR, ROAD_DIR
from metrics.analyze import summarize, link_load
from metrics.aggregate import aggregate


def _one(job):
    cfg, n, seed, sim_time, raw, zones, sync, step_s = job
    logging.basicConfig(level=logging.ERROR)
    from yafs_simulation.runner import run_one
    csv = run_one(cfg, n, sim_time, os.path.join(raw, "%s_%d" % (cfg, n), "seed_%d" % seed),
                  seed=seed, rsu_of_vehicle=zones, sync=sync, step_s=step_s)
    df = summarize(csv, n, sim_time)
    # architecture E : etiquette de couche STABLE ("adaptive") pour toutes les graines,
    # sinon l'agregation eclate les groupes quand le debordement n'a pas lieu.
    from yafs_simulation.architectures import CONFIGS
    for app, tiers in CONFIGS.get(cfg, {}).items():
        if isinstance(tiers, list):
            df.loc[df["app"] == app, "tier"] = "adaptive"
    for col, val in (("seed", seed), ("vehicles", n), ("config", cfg)):
        df.insert(0, col, val)
    load_row = dict(config=cfg, vehicles=n, seed=seed, **link_load(csv, sim_time))
    return df, load_row


def _one_accident(job):
    """Une run accident (mode live) : SUMO + YAFS + arret physique du vehicule percute."""
    cfg, n, seed, duration_ms, out_root, accident_time, source, radius, step_s = job
    logging.basicConfig(level=logging.ERROR)
    from yafs_simulation.runner import run_one
    target = os.path.join(out_root, "%s_%d" % (cfg, n), "seed_%d" % seed)
    os.makedirs(target, exist_ok=True)
    trace = run_one(cfg, n, duration_ms, target, seed=seed, sync="live", step_s=step_s,
                    accident={"time_s": accident_time, "source": source, "radius_m": radius},
                    route_seed=seed)      # mobilite SUMO differente a chaque graine
    return cfg, n, seed, trace


def aggregate_accident(out_root, configs, seeds, vehicles):
    """Synthese multi-graines du scenario accident : moyenne + IC 95 % (Student)."""
    from metrics.aggregate import _ci95
    rows, delays = [], []
    for cfg in configs:
        for seed in seeds:
            d = os.path.join(out_root, "%s_%d" % (cfg, vehicles), "seed_%d" % seed,
                             "accident_summary.csv")
            if not os.path.isfile(d):
                continue
            s = pd.read_csv(d).iloc[0]
            rows.append({"config": cfg, "seed": seed, "vehicles": vehicles,
                         "targets_received": s.get("targets_received"),
                         "mean_notification_ms": s.get("mean_notification_ms"),
                         "p95_notification_ms": s.get("p95_notification_ms"),
                         "max_notification_ms": s.get("max_notification_ms")})
            dd = os.path.join(os.path.dirname(d), "accident_delays.csv")
            if os.path.isfile(dd):
                df = pd.read_csv(dd)
                df.insert(0, "config", cfg)
                df.insert(1, "seed", seed)
                delays.append(df)
    if not rows:
        return None, None
    detail = pd.DataFrame(rows)
    detail.to_csv(os.path.join(out_root, "accident_summary_detail.csv"), index=False)
    if delays:
        pd.concat(delays).to_csv(os.path.join(out_root, "accident_delays_all.csv"), index=False)
    agg = detail.groupby("config").agg(
        seeds=("seed", "nunique"),
        targets_received_mean=("targets_received", "mean"),
        mean_notification_ms_mean=("mean_notification_ms", "mean"),
        p95_notification_ms_mean=("p95_notification_ms", "mean"),
        max_notification_ms_mean=("max_notification_ms", "mean"),
        mean_notification_ms_ci95=("mean_notification_ms", _ci95),
        p95_notification_ms_ci95=("p95_notification_ms", _ci95),
        max_notification_ms_ci95=("max_notification_ms", _ci95),
    ).reset_index()
    agg.to_csv(os.path.join(out_root, "accident_summary_agg.csv"), index=False)
    return detail, agg


def main(argv=None):
    sim = load("simulation")
    ap = argparse.ArgumentParser()
    ap.add_argument("--vehicles", type=int, nargs="+", default=sim["vehicles"])
    ap.add_argument("--time", type=float, default=sim["duration_ms"], help="duree simulee en ms")
    ap.add_argument("--configs", nargs="+", default=sim["architectures"])
    ap.add_argument("--seeds", type=int, nargs="+", default=sim["seeds"])
    ap.add_argument("--jobs", type=int, default=1, help="simulations en parallele (coeurs)")
    ap.add_argument("--name", default=None, help="nom de la serie (defaut : random, ou sumo avec --sumo)")
    ap.add_argument("--raw", default=None, help="dossier des traces (defaut : results/raw/<nom>)")
    ap.add_argument("--out", default=None, help="dossier des resultats (defaut : results/processed/<nom> ou results_accident)")
    ap.add_argument("--sumo", action="store_true", help="positions SUMO (scenarios/road/zones_N.json)")
    ap.add_argument("--zones-dir", default=None, help="dossier contenant zones_<N>.json")
    ap.add_argument("--sync", choices=["snapshot", "live"], default="snapshot")
    ap.add_argument("--step-s", type=float, default=0.5, help="pas TraCI en secondes pour --sync live")
    ap.add_argument("--scenario", choices=["periodic", "accident"], default="periodic")
    ap.add_argument("--accident-time", type=float, default=60.0, help="instant de l'accident SUMO (s)")
    ap.add_argument("--accident-source", default="v12", help="ID SUMO du vehicule source (defaut v12)")
    ap.add_argument("--radius", type=float, default=300.0, help="rayon de notification (m)")
    ap.add_argument("--aftermath-s", type=float, default=90.0,
                    help="duree simulee APRES l'accident (s) : bouchon + alertes + handovers")
    args = ap.parse_args(argv)

    if args.scenario == "accident":
        accident_time_ms = args.accident_time * 1000.0
        duration_ms = max(args.time, accident_time_ms + args.aftermath_s * 1000.0)
        out_root = args.out or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                            "results_accident")
        os.makedirs(out_root, exist_ok=True)
        # le reseau est genere une fois ici (ecritures atomiques ensuite, mais on evite
        # deux netconvert concurrents) ; les routes sont propres a chaque graine
        from mobility import sumo_network
        from yafs_simulation.runner import run_one  # noqa: F401  (import prealable des modules)
        for seed in args.seeds:
            sumo_network.ensure_setup(args.vehicles[0], spread=40.0, scenario="city", route_seed=seed)

        jobs = [(cfg, n, seed, duration_ms, out_root, args.accident_time,
                 args.accident_source, args.radius, args.step_s)
                for cfg in args.configs for n in args.vehicles for seed in args.seeds]
        if args.jobs > 1:
            with ProcessPoolExecutor(max_workers=args.jobs) as pool:
                for cfg, n, seed, trace in pool.map(_one_accident, jobs):
                    print("== Accident %s | %d vehicules | graine %d ==> %s" % (cfg, n, seed, trace), flush=True)
        else:
            for job in jobs:
                cfg, n, seed, trace = _one_accident(job)
                print("== Accident %s | %d vehicules | graine %d ==> %s" % (cfg, n, seed, trace), flush=True)
        detail, agg = aggregate_accident(out_root, args.configs, args.seeds, args.vehicles[0])
        if agg is not None:
            print(agg.round(2).to_string(index=False), flush=True)
            print("Resultats accident ecrits dans", out_root, flush=True)
        return

    if args.sumo and not args.zones_dir:
        args.zones_dir = ROAD_DIR
    name = args.name or ("sumo" if args.zones_dir else "random")
    raw = args.raw or os.path.join(RAW_DIR, name)
    out = args.out or os.path.join(PROCESSED_DIR, name)
    os.makedirs(out, exist_ok=True)

    jobs = []
    for cfg in args.configs:
        for n in args.vehicles:
            zones = None
            if args.zones_dir:
                zf = os.path.join(args.zones_dir, "zones_%d.json" % n)
                if os.path.isfile(zf):
                    with open(zf) as f:
                        zones = json.load(f)
                else:
                    print("   (pas de %s : positions aleatoires)" % zf, flush=True)
            for seed in args.seeds:
                jobs.append((cfg, n, seed, args.time, raw, zones, args.sync, args.step_s))

    frames, loads = [], []
    with ProcessPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for job, (df, load_row) in zip(jobs, pool.map(_one, jobs)):
            print("== %s | %d vehicules | graine %d | sync %s ==" % (job[0], job[1], job[2], job[6]), flush=True)
            print(df[["app", "tier", "sent", "pdr", "success_rate", "mean_ms", "p95_ms", "cpu_util"]]
                  .round(3).to_string(index=False), flush=True)
            frames.append(df)
            loads.append(load_row)

    summary = pd.concat(frames)
    summary.to_csv(os.path.join(out, "summary.csv"), index=False)
    aggregate(summary).to_csv(os.path.join(out, "summary_agg.csv"), index=False)
    pd.DataFrame(loads).to_csv(os.path.join(out, "link_load.csv"), index=False)
    print("Resultats ecrits dans", out)


if __name__ == "__main__":
    main()
