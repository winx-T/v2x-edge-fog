"use client";
/** Client WebSocket avec reconnexion automatique + rejeu des frames. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { SimFrame } from "./types";

type Status = "idle" | "connecting" | "open" | "closed" | "error";

export function useSimStream(url: string | null) {
  const [frames, setFrames] = useState<SimFrame[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [ended, setEnded] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const bufferRef = useRef<SimFrame[]>([]);
  const rafRef = useRef<number | null>(null);

  const flush = useCallback(() => {
    rafRef.current = null;
    if (bufferRef.current.length) {
      const incoming = bufferRef.current;
      bufferRef.current = [];
      setFrames((prev) => {
        const next = prev.concat(incoming);
        // marge large : une run complète de 120 s à 0,1 s/pas = ~1200 frames
        return next.length > 2000 ? next.slice(next.length - 2000) : next;
      });
    }
  }, []);

  useEffect(() => {
    if (!url) {
      setStatus("idle");
      return;
    }
    setFrames([]);
    setEnded(false);
    setStatus("connecting");
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const wsUrl = url.startsWith("ws") ? url : `${proto}://${window.location.host}${url}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    ws.onopen = () => setStatus("open");
    ws.onmessage = (ev) => {
      let frame: SimFrame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (frame.event === "ping") return;
      if (frame.event === "end") {
        setEnded(true);
        setStatus("closed");
        return;
      }
      if (frame.event === "error") {
        setStatus("error");
        setFrames((p) => p.concat([frame]));
        return;
      }
      bufferRef.current.push(frame);
      if (rafRef.current === null) rafRef.current = window.setTimeout(flush, 40);
    };
    ws.onclose = () => {
      setStatus("closed");
      setEnded(true);
    };
    ws.onerror = () => setStatus("error");
    return () => {
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
      wsRef.current = null;
      if (rafRef.current !== null) {
        clearTimeout(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [url, flush]);

  return { frames, status, ended };
}
