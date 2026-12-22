"""Application FastAPI : REST (resultats, metadonnees) + WebSocket (replay/live)
+ service du tableau de bord (export statique Next.js) si le dossier est present."""
import asyncio
import os

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from api import data as D
from api.frames import FrameHub
from api.replay import ReplayServer
from api.live import LiveRunner

LIVE_DURATION_MS = 120_000       # duree d'une run live lancee depuis le tableau de bord
LIVE_ACCIDENT_S = 40.0           # accident declenche a t = 40 s (vehicules tous partis)


def create_app(dashboard_dir=None):
    app = FastAPI(title="V2X Edge/Fog/Cloud — API du tableau de bord", version="2.0")
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"],
                       allow_headers=["*"])

    state = {"live_runner": None, "live_lock": asyncio.Lock()}

    # ------------------------------------------------------------ REST
    @app.get("/api/health")
    def health():
        return {"status": "ok", "mode": "v2x-edge-fog"}

    @app.get("/api/meta")
    def meta():
        return {"network": D.network(), "architectures": D.architectures(),
                "campaign": D.campaign()}

    @app.get("/api/campaign")
    def campaign():
        return D.campaign()

    @app.get("/api/accident")
    def accident():
        return {"aggregate": D.accident_aggregate(), "scenarios": D.accident_list()}

    @app.get("/api/accident/{config}")
    def accident_config(config: str, seed: int = 1):
        delays = D.accident_delays(config, seed)
        if delays is None:
            raise HTTPException(404, "Run accident introuvable pour %s graine %d" % (config, seed))
        return {"config": config, "seed": seed, "delays": delays}

    @app.get("/api/status")
    def status():
        runner = state["live_runner"]
        return {"live_running": bool(runner and runner.running),
                "live_error": runner.error if runner else None,
                "replays": len(D.accident_list())}

    # ------------------------------------------------------------ WebSocket
    @app.websocket("/ws")
    async def ws(websocket: WebSocket):
        await websocket.accept()
        params = websocket.query_params
        mode = params.get("mode", "replay")
        hub = FrameHub()
        hub.bind_loop(asyncio.get_event_loop())
        replay = None
        runner = None
        try:
            if mode == "replay":
                config = params.get("config", "E_ADAPTIVE")
                seed = int(params.get("seed", 1))
                speed = float(params.get("speed", 4))
                replay = ReplayServer(config, seed, hub, speed=speed)
                if not replay.available:
                    await websocket.send_text(
                        '{"event": "error", "message": "Aucune run enregistree pour %s graine %d"}'
                        % (config, seed))
                    await websocket.close()
                    return
                replay.start()
                await hub.stream(websocket)
            elif mode == "live":
                if state["live_runner"] and state["live_runner"].running:
                    await websocket.send_text(
                        '{"event": "error", "message": "Une simulation live tourne deja ; patientez ou rechargez la page."}')
                    await websocket.close()
                    return
                config = params.get("config", "E_ADAPTIVE")
                vehicles = int(params.get("vehicles", 50))
                seed = int(params.get("seed", 1))
                accident_s = float(params.get("accident", LIVE_ACCIDENT_S))
                source = params.get("source", "v12")
                radius = float(params.get("radius", 300))
                duration = float(params.get("duration", LIVE_DURATION_MS))
                runner = LiveRunner(hub, config, vehicles, seed, accident_s, source, radius,
                                    duration_ms=duration)
                runner.start(hub._loop)
                state["live_runner"] = runner
                await hub.stream(websocket)
                # le thread se termine tout seul ; on ne l'interrompt pas
            else:
                await websocket.send_text('{"event": "error", "message": "mode inconnu"}')
                await websocket.close()
                return
        except WebSocketDisconnect:
            pass
        except Exception as exc:      # noqa: BLE001
            try:
                await websocket.send_text('{"event": "error", "message": "%s"}' % exc)
            except Exception:
                pass
        finally:
            if replay is not None:
                await replay.stop()
            try:
                await websocket.close()
            except Exception:
                pass

    # ------------------------------------------------------------ tableau de bord
    # l'export statique Next.js (v2x-dashboard/out) est servi a la racine ;
    # les routes /api et /ws sont deja enregistrees et prennent la priorite.
    if dashboard_dir is None:
        dashboard_dir = os.path.normpath(os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "..", "v2x-dashboard", "out"))
    if os.path.isdir(os.path.join(dashboard_dir, "_next")) or os.path.isfile(
            os.path.join(dashboard_dir, "index.html")):
        app.mount("/", StaticFiles(directory=dashboard_dir, html=True), name="dashboard")
    return app
