"""Rejeu d'une run accident enregistree : diffuse positions, handovers, alertes
et KPI rouleurs comme un flux temps reel."""
import asyncio
import json
import os

import pandas as pd

from api import data as D


def _load_run(config, seed):
    base = None
    for entry in os.listdir(D.ACCIDENT_DIR):
        run_dir = os.path.join(D.ACCIDENT_DIR, entry)
        if entry.startswith(config + "_") and os.path.isdir(run_dir):
            d = os.path.join(run_dir, "seed_%d" % seed)
            if os.path.isfile(os.path.join(d, "positions.csv")):
                base = d
                break
    if base is None:
        return None
    out = {"dir": base}
    for name in ("positions", "handovers", "accident_delays"):
        path = os.path.join(base, name + ".csv")
        out[name] = pd.read_csv(path) if os.path.isfile(path) else pd.DataFrame()
    event_path = os.path.join(base, "accident_event.json")
    out["event"] = json.load(open(event_path, encoding="utf-8")) if os.path.isfile(event_path) else None
    return out


def _latency_by_bucket(trace_path, step_s=0.5):
    """Latence E2E par application et par pas de temps (appariement comme analyze.py)."""
    if not os.path.isfile(trace_path):
        return {}
    try:
        df = pd.read_csv(trace_path)
    except Exception:
        return {}
    if df.empty:
        return {}
    comp = df[df["type"] == "COMP_M"].copy()
    sink = df[df["type"] == "SINK_M"].copy()
    if comp.empty or sink.empty:
        return {}
    comp["vehicle"] = comp["TOPO.src"]
    sink["vehicle"] = sink["TOPO.dst"]
    comp["key"] = comp["time_out"].round(6)
    sink["key"] = sink["time_emit"].round(6)
    sink = sink.drop_duplicates(["app", "vehicle", "key"])
    m = comp.merge(sink, on=["app", "vehicle", "key"], suffixes=("_c", "_s"))
    m["latency"] = m["time_reception_s"] - m["time_emit_c"]
    m["bucket"] = (m["time_reception_s"] / 1000.0 / step_s).astype(int)
    out = {}
    for (app, bucket), g in m.groupby(["app", "bucket"]):
        out.setdefault(float(bucket * step_s), {})[app] = {
            "mean_ms": round(float(g["latency"].mean()), 2),
            "p95_ms": round(float(g["latency"].quantile(0.95)), 2),
            "n": int(len(g)),
        }
    return out


class ReplayServer:
    """Diffuse une run enregistree dans un hub de frames, a vitesse ajustable."""

    def __init__(self, config, seed, hub, speed=4.0, step_s=0.5):
        self.config, self.seed, self.hub = config, seed, hub
        self.speed = speed          # multiple du temps reel
        self.step_s = step_s
        self.task = None
        self.run = _load_run(config, seed)
        if self.run:
            self.kpis = _latency_by_bucket(os.path.join(self.run["dir"], "sim_trace.csv"), step_s)
        else:
            self.kpis = {}

    @property
    def available(self):
        return self.run is not None

    def start(self):
        if self.available and self.task is None:
            self.hub.finished = False
            self.task = asyncio.get_event_loop().create_task(self._stream())
        return self.available

    async def stop(self):
        if self.task is not None:
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass
            self.task = None

    async def _stream(self):
        import time
        pos = self.run["positions"]
        if pos.empty:
            self.hub.close()
            return
        hand = self.run["handovers"]
        delays = self.run["accident_delays"]
        event = self.run["event"] or {}
        accident_t = event.get("timestamp_s", 60.0)
        # notifications recues avant chaque instant (delai connu a la reception) ;
        # recu a 62,34 s -> compte dans le pas t = 62,0 s
        notified_at = {}
        if not delays.empty:
            for _, r in delays.iterrows():
                bucket = round(int(float(r["received_s"]) / self.step_s) * self.step_s, 2)
                notified_at.setdefault(bucket, []).append(
                    (str(r["vehicle"]), round(float(r["notification_delay_ms"]), 2)))
        base = {"event": "frame", "mode": "replay", "config": self.config, "seed": self.seed,
                "step_s": self.step_s, "speed": self.speed}
        for t, g in pos.groupby("t_s"):
            t = round(float(t), 2)
            vehicles = [{"id": r.vehicle, "x": round(float(r.x), 1), "y": round(float(r.y), 1),
                         "speed": round(float(r.speed_mps), 2),
                         "rsu": int(r.rsu) if pd.notna(r.rsu) else None}
                        for r in g.itertuples()]
            handovers = [[int(r.vehicle), int(r.old_rsu), int(r.new_rsu)]
                         for r in hand[(hand.t_s > t - self.step_s - 1e-9) & (hand.t_s <= t + 1e-9)].itertuples()
                         if pd.notna(r.old_rsu)] \
                if not hand.empty else []
            frame = dict(base)
            frame.update({"t": t, "vehicles": vehicles, "handovers": handovers,
                          "kpi": self.kpis.get(t, {})})
            if abs(t - accident_t) < self.step_s / 2 + 1e-9:
                frame["accident"] = {"x": event.get("position_x"), "y": event.get("position_y"),
                                     "source": event.get("source_vehicle"),
                                     "gateway_rsu": event.get("gateway_rsu"),
                                     "radius_m": event.get("radius_m"),
                                     "targets": event.get("target_count")}
            new_notified = notified_at.get(t) or []
            if new_notified:
                frame["notified"] = new_notified
            self.hub.put(frame)
            await asyncio.sleep(self.step_s / self.speed)
        self.hub.close()
