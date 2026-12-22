"""Diffusion de frames temps reel vers les clients WebSocket."""
import asyncio
import json


class FrameHub:
    """File de frames + reevent ; un consommateur par client WebSocket."""

    def __init__(self, maxlen=600):
        self._loop = None
        self._queue = asyncio.Queue(maxsize=maxlen)
        self.listeners = 0
        self.current = None          # derniere frame emise
        self.finished = False

    def bind_loop(self, loop):
        self._loop = loop

    def put(self, frame):
        """Appele depuis le thread de simulation (thread-safe)."""
        self.current = frame
        if self._loop is None:
            return
        def _put():
            try:
                self._queue.put_nowait(frame)
            except asyncio.QueueFull:
                try:
                    self._queue.get_nowait()
                    self._queue.put_nowait(frame)
                except Exception:
                    pass
        try:
            self._loop.call_soon_threadsafe(_put)
        except RuntimeError:
            pass

    def close(self):
        self.finished = True

    async def stream(self, websocket, on_start=None, on_stop=None):
        """Boucle de diffusion ; on_start/on_stop encadrent la consommation."""
        if on_start:
            on_start()
        self.listeners += 1
        try:
            while True:
                try:
                    frame = await asyncio.wait_for(self._queue.get(), timeout=1.0)
                except asyncio.TimeoutError:
                    if self.finished and self._queue.empty():
                        if self.current is not None:
                            end = dict(self.current)
                            end["event"] = "end"
                            await websocket.send_text(json.dumps(end))
                        break
                    await websocket.send_text(json.dumps({"event": "ping"}))
                    continue
                await websocket.send_text(json.dumps(frame))
        finally:
            self.listeners -= 1
            if on_stop:
                on_stop()
