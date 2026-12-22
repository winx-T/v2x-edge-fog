"""Mode LIVE : lance une vraie co-simulation SUMO + YAFS dans un thread et
diffuse les frames (positions, handovers, accident physique, notifications,
KPI rouleurs lus dans la trace YAFS au fur et a mesure)."""
import os
import threading

import pandas as pd

from yafs_simulation.runner import RunObserver, run_one


class _TailReader:
    """Lit les nouvelles lignes d'un CSV en cours d'ecriture (YAFS flush a chaque pas)."""

    def __init__(self, path):
        self.path = path
        self._offset = 0
        self._header = None

    def read_new(self):
        if not os.path.isfile(self.path):
            return pd.DataFrame()
        try:
            with open(self.path, encoding="utf-8") as f:
                f.seek(self._offset)
                lines = f.readlines()
                self._offset = f.tell()
        except OSError:
            return pd.DataFrame()
        if not lines:
            return pd.DataFrame()
        if self._header is None:
            self._header = lines[0].strip().split(",")
            lines = lines[1:]
        rows = [ln.strip().split(",") for ln in lines if ln.strip()]
        if not rows:
            return pd.DataFrame(columns=self._header)
        return pd.DataFrame(rows, columns=self._header)


class _LiveObserver(RunObserver):
    """Convertit les evenements de run_one en frames pour le hub."""

    def __init__(self, hub, config, seed, out_dir):
        self.hub = hub
        self.config = config
        self.seed = seed
        self.out_dir = out_dir
        self.tail = _TailReader(os.path.join(out_dir, "sim_trace.csv"))
        self.accident_time_ms = None
        self.injected = {}          # id du message alerte -> noeud vehicule cible
        self.waiting = {}           # (noeud vehicule, time_out arrondi) -> id
        self.notified_buffer = []   # notifications de ce pas : [(vehicule, delai_ms)]
        self.kpi_window = 5000.0      # fenetre glissante des 5 dernieres secondes
        self.stats = {}               # app -> [(t_reception, latence)]

    def _rolling_kpi(self, now_ms):
        out = {}
        for app, samples in self.stats.items():
            recent = [lat for t, lat in samples if now_ms - t <= self.kpi_window]
            if recent:
                out[app] = {"mean_ms": round(sum(recent) / len(recent), 2),
                            "p95_ms": round(sorted(recent)[int(0.95 * (len(recent) - 1))], 2),
                            "n": len(recent)}
        return out

    def _update_stats(self, now_ms):
        """Lit les nouvelles lignes de la trace YAFS : KPI roulants + (apres
        accident) appariement des alertes injectees pour les notifications."""
        df = self.tail.read_new()
        if df.empty or "type" not in df.columns:
            return
        try:
            # notifications de l'accident : COMP_M des messages injectes ...
            # (appariement identique a _write_accident_metrics : le SINK_M d'une
            #  cible porte time_emit == time_out du COMP_M et TOPO.dst = cible)
            if self.injected and self.accident_time_ms is not None:
                comp = df[(df["type"] == "COMP_M") & (df["app"] == "Alert")]
                for _, r in comp.iterrows():
                    try:
                        mid = int(float(r["id"]))
                    except (TypeError, ValueError):
                        continue
                    if mid in self.injected:
                        key = (round(float(r["time_out"]), 3), self.injected[mid])
                        self.waiting[key] = mid
                # ... appariees avec leur SINK_M (reponse recue par le vehicule)
                sink = df[(df["type"] == "SINK_M") & (df["app"] == "Alert")]
                for _, r in sink.iterrows():
                    key = (round(float(r["time_emit"]), 3), int(r["TOPO.dst"]))
                    if key in self.waiting:
                        node = key[1]
                        delay = float(r["time_reception"]) - self.accident_time_ms
                        self.notified_buffer.append(
                            ("v%d" % (node - 17), round(delay, 1)))
                        self.waiting.pop(key, None)
            # KPI roulants : toutes les reponses recues
            resp = df[df["type"] == "SINK_M"]
            for app, t_rec, lat in zip(resp["app"],
                                      resp["time_reception"].astype(float),
                                      resp["time_reception"].astype(float)
                                      - resp["time_emit"].astype(float)):
                self.stats.setdefault(app, []).append((t_rec, lat))
        except Exception:
            pass

    def on_step(self, t_s, vehicles, attachments, handovers=None):
        now_ms = t_s * 1000.0
        self._update_stats(now_ms)
        frame = {"event": "frame", "mode": "live", "config": self.config, "seed": self.seed,
                 "t": round(t_s, 2), "step_s": 0.5,
                 "vehicles": [{"id": name, "x": round(x, 1), "y": round(y, 1),
                               "speed": round(speed, 2),
                               "rsu": attachments.get(17 + int(name[1:]))}
                              for name, x, y, speed in vehicles],
                 "handovers": [[int(v), int(o), int(n)]
                               for v, o, n in (handovers or [])],
                 "kpi": self._rolling_kpi(now_ms)}
        if self.notified_buffer:
            frame["notified"] = self.notified_buffer
            self.notified_buffer = []
        self.hub.put(frame)

    def on_accident(self, event):
        self.accident_time_ms = float(event.get("timestamp_s", 60.0)) * 1000.0
        self.injected = {int(item["id"]): int(item["vehicle_node"])
                         for item in event.get("injected_messages", [])}
        frame = {"event": "frame", "mode": "live", "config": self.config, "seed": self.seed,
                 "t": round(float(event.get("timestamp_s", 60.0)), 2), "accident": {
                     "x": event.get("position_x"), "y": event.get("position_y"),
                     "source": event.get("source_vehicle"), "gateway_rsu": event.get("gateway_rsu"),
                     "radius_m": event.get("radius_m"), "targets": event.get("target_count")}}
        self.hub.put(frame)

    def on_done(self, out_dir):
        # fin de flux (les notifications ont deja ete diffusees au fil de l'eau)
        self.hub.close()


class LiveRunner:
    """Lance run_one() en mode live dans un thread et alimente un FrameHub."""

    def __init__(self, hub, config, vehicles, seed, accident_time, source, radius,
                 duration_ms, route_seed=None):
        self.hub = hub
        self.config = config
        self.vehicles = vehicles
        self.seed = seed
        self.accident_time = accident_time
        self.source = source
        self.radius = radius
        self.duration_ms = duration_ms
        self.route_seed = route_seed if route_seed is not None else seed
        self.thread = None
        self.out_dir = None
        self.error = None

    def start(self, loop):
        from common.paths import ROOT
        self.out_dir = os.path.join(ROOT, "results", "raw", "live", "%s_%d_seed%d"
                                   % (self.config, self.vehicles, self.seed))
        observer = _LiveObserver(self.hub, self.config, self.seed, self.out_dir)
        accident = None
        if self.accident_time and self.accident_time > 0:
            accident = {"time_s": float(self.accident_time), "source": self.source,
                         "radius_m": float(self.radius)}

        def _work():
            self.hub.finished = False
            try:
                # realtime=True : cadencee sur l'horloge murale pour la demo
                # (les campagnes, elles, tournent a la vitesse machine)
                run_one(self.config, self.vehicles, self.duration_ms, self.out_dir,
                        seed=self.seed, sync="live", step_s=0.5, accident=accident,
                        observer=observer, route_seed=self.route_seed, realtime=True)
            except Exception as exc:      # noqa: BLE001 : remonte au client
                self.error = str(exc)
                self.hub.put({"event": "error", "message": str(exc)})
                self.hub.close()
            except BaseException as exc:  # SystemExit & co : jamais de flux muet
                self.error = str(exc)
                self.hub.put({"event": "error",
                              "message": "simulation interrompue : %s" % exc})
                self.hub.close()

        self.thread = threading.Thread(target=_work, daemon=True, name="v2x-live")
        self.thread.start()
        return True

    @property
    def running(self):
        return self.thread is not None and self.thread.is_alive()
