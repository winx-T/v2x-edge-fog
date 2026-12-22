"use client";
/**
 * Page Télémétrie : carte animée de la ville + flux temps réel.
 *  - mode REPLAY : rejeu d'une run accident enregistrée (résultats de campagne) ;
 *  - mode LIVE  : lancement réel d'une co-simulation SUMO + YAFS depuis le navigateur.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  Boxes,
  MapIcon,
  Play,
  RotateCcw,
  Siren,
  Square,
  TrafficCone,
  TriangleAlert,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { CityMap } from "@/components/CityMap";
import { Chart } from "@/components/Chart";
import { useSimStream } from "@/lib/ws";
import type {
  AccidentRun,
  NetworkGeometry,
  ArchitectureInfo,
  SimFrame,
} from "@/lib/types";

// jumeau numérique 3D (Three.js) — chargé à la demande, côté client uniquement
const CityMap3D = dynamic(
  () => import("@/components/CityMap3D").then((m) => m.CityMap3D),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full w-full items-center justify-center rounded-lg bg-[#d7e8f7] text-sm text-slate-500">
        Chargement de la ville 3D…
      </div>
    ),
  },
);

const APPS = ["Alert", "Traffic", "HDMap"] as const;
const APP_META: Record<string, { icon: LucideIcon; deadline: number; unit: string }> = {
  Alert: { icon: Siren, deadline: 20, unit: "ms" },
  Traffic: { icon: TrafficCone, deadline: 500, unit: "ms" },
  HDMap: { icon: MapIcon, deadline: 5000, unit: "ms" },
};

export default function TelemetryPage() {
  const [geometry, setGeometry] = useState<NetworkGeometry | null>(null);
  const [architectures, setArchitectures] = useState<ArchitectureInfo[]>([]);
  const [scenarios, setScenarios] = useState<AccidentRun[]>([]);
  const [mode, setMode] = useState<"replay" | "live">("replay");
  const [config, setConfig] = useState("E_ADAPTIVE");
  const [seed, setSeed] = useState(1);
  const [speed, setSpeed] = useState(4);
  const [liveVehicles, setLiveVehicles] = useState(50);
  const [liveAccident, setLiveAccident] = useState(40);
  const [running, setRunning] = useState(false);
  const [wsUrl, setWsUrl] = useState<string | null>(null);
  const [mapMode, setMapMode] = useState<"2d" | "3d">("3d");

  // --- metadonnees ---
  useEffect(() => {
    fetch("/api/meta")
      .then((r) => r.json())
      .then((d) => {
        setGeometry(d.network);
        setArchitectures(d.architectures);
      })
      .catch(() => {});
    fetch("/api/accident")
      .then((r) => r.json())
      .then((d) => {
        const runs: AccidentRun[] = d.scenarios || [];
        setScenarios(runs);
        const seeds = [...new Set(runs.map((r) => r.seed))].sort((a, b) => a - b);
        if (seeds.length && !seeds.includes(1)) setSeed(seeds[0]);
      })
      .catch(() => {});
  }, []);

  const start = () => {
    const p = new URLSearchParams({ mode, config, seed: String(seed) });
    if (mode === "replay") p.set("speed", String(speed));
    else {
      p.set("vehicles", String(liveVehicles));
      p.set("accident", String(liveAccident));
      p.set("source", "v12");
    }
    setRunning(true);
    setWsUrl(`/ws?${p.toString()}`);
  };
  const stop = () => {
    setRunning(false);
    setWsUrl(null);
  };

  const { frames, status, ended } = useSimStream(running ? wsUrl : null);
  const last = frames.length ? frames[frames.length - 1] : null;

  // --- etats derives ---
  const notifiedDelays = useMemo(() => {
    const out: number[] = [];
    for (const f of frames) if (f.notified) for (const [, d] of f.notified) out.push(d);
    return out;
  }, [frames]);

  const handoverCount = useMemo(
    () => frames.reduce((acc, f) => acc + (f.handovers?.length || 0), 0),
    [frames],
  );

  const [events, setEvents] = useState<
    { t: number; kind: "handover" | "accident" | "info"; text: string }[]
  >([]);
  const [accidentInfo, setAccidentInfo] = useState<
    { t: number; source: string; targets: number; radius: number; gateway: number } | null
  >(null);
  // --- journal des événements : TOUTES les nouvelles frames du paquet ws sont
  //     traitées (un accident n'apparaît que sur une seule frame !)
  const eventsDoneRef = useRef(0);
  const accidentSeenRef = useRef(false);
  const handoverTick = useRef(0);
  useEffect(() => {
    if (frames.length < eventsDoneRef.current) {
      // nouvelle run : le flux a été remis à zéro
      eventsDoneRef.current = 0;
      accidentSeenRef.current = false;
      setEvents([]);
      setAccidentInfo(null);
      return;
    }
    if (!frames.length) return;
    const fresh = frames.slice(eventsDoneRef.current);
    eventsDoneRef.current = frames.length;
    if (!fresh.length) return;

    const additions: { t: number; kind: "handover" | "accident" | "info"; text: string }[] = [];

    // l'accident n'apparaît que sur UNE frame : il faut la trouver dans le lot.
    // (la bannière rouge dédiée raconte l'événement — pas d'entrée de journal)
    if (!accidentSeenRef.current) {
      const acc = fresh.find((f) => f.accident);
      if (acc?.accident) {
        accidentSeenRef.current = true;
        setAccidentInfo({
          t: acc.t || 0,
          source: acc.accident.source,
          targets: acc.accident.targets,
          radius: acc.accident.radius_m,
          gateway: acc.accident.gateway_rsu,
        });
      }
    }

    // toutes les frames de notification du lot (et pas seulement la dernière)
    for (const f of fresh) {
      if (!f.notified?.length) continue;
      additions.push({
        t: f.t || 0,
        kind: "info",
        text: `${f.notified.length} véhicule(s) alerté(s) — délai min ${Math.round(Math.min(...f.notified.map((n) => n[1])))} ms / max ${Math.round(Math.max(...f.notified.map((n) => n[1])))} ms`,
      });
    }

    // les handovers arrivent à chaque pas : on en journalise un de temps en
    // temps seulement, pour ne pas noyer les alertes (l'essentiel du récit)
    handoverTick.current += 1;
    const hand = fresh.flatMap((f) => f.handovers ?? []);
    if (hand.length && handoverTick.current % 12 === 0) {
      additions.unshift({
        t: fresh[fresh.length - 1].t || 0,
        kind: "handover",
        text: `${hand.length} handover(s) RSU (ex. véhicule ${hand[0][0]} → RSU ${hand[0][2]})`,
      });
    }

    if (additions.length) setEvents((prev) => [...additions, ...prev].slice(0, 60));
  }, [frames]);

  // --- serie de latences pour le graphique roulant ---
  const kpiHistory = useMemo(() => {
    return frames
      .filter((f) => f.kpi && Object.keys(f.kpi).length)
      .map((f) => ({
        t: f.t || 0,
        Alert: f.kpi?.Alert?.mean_ms ?? null,
        Traffic: f.kpi?.Traffic?.mean_ms ?? null,
        HDMap: f.kpi?.HDMap?.mean_ms ?? null,
      }));
  }, [frames]);

  // dernière fenêtre KPI réellement disponible (les dernières frames d'une run
  // peuvent être vides : on remonte jusqu'à la dernière fenêtre mesurée)
  const lastKpi = useMemo(() => {
    for (let i = frames.length - 1; i >= 0; i--) {
      const k = frames[i].kpi;
      if (k && Object.keys(k).length) return k;
    }
    return null;
  }, [frames]);

  const availableSeeds = useMemo(
    () =>
      [...new Set(scenarios.filter((s) => s.config === config).map((s) => s.seed))].sort(
        (a, b) => a - b,
      ),
    [scenarios, config],
  );

  const configLabel =
    architectures.find((a) => a.config === config)?.label ?? config;

  const statusMeta = {
    open: { dot: "bg-emerald-500", label: "flux actif" },
    connecting: { dot: "bg-amber-500", label: "connexion…" },
    error: { dot: "bg-red-500", label: "erreur" },
    closed: { dot: "bg-slate-400", label: ended && running ? "terminé" : "arrêté" },
    idle: { dot: "bg-slate-400", label: "arrêté" },
  }[status] ?? { dot: "bg-slate-400", label: "arrêté" };

  return (
    <div className="flex flex-col gap-4">
      {/* ---------------- barre de controle ---------------- */}
      <div className="panel flex flex-wrap items-center gap-4 px-4 py-3">
        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
          <button
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-semibold ${mode === "replay" ? "bg-sky-600 text-white shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
            onClick={() => setMode("replay")}
          >
            <RotateCcw className="h-4 w-4" aria-hidden />
            Rejeu (campagne)
          </button>
          <button
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-semibold ${mode === "live" ? "bg-fuchsia-600 text-white shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
            onClick={() => setMode("live")}
          >
            <Zap className="h-4 w-4" aria-hidden />
            Simulation live
          </button>
        </div>

        <label className="flex items-center gap-2 text-sm text-slate-700">
          Architecture
          <select
            className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-800"
            value={config}
            onChange={(e) => setConfig(e.target.value)}
          >
            {architectures.map((a) => (
              <option key={a.config} value={a.config}>
                {a.label}
              </option>
            ))}
          </select>
        </label>

        {mode === "replay" ? (
          <>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Graine
              <select
                className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-800"
                value={seed}
                onChange={(e) => setSeed(Number(e.target.value))}
              >
                {(availableSeeds.length ? availableSeeds : [1, 2, 3, 4, 5]).map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Vitesse ×{speed}
              <input
                type="range"
                min={1}
                max={16}
                step={1}
                value={speed}
                onChange={(e) => setSpeed(Number(e.target.value))}
                className="accent-sky-600"
              />
            </label>
          </>
        ) : (
          <>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Véhicules
              <select
                className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-800"
                value={liveVehicles}
                onChange={(e) => setLiveVehicles(Number(e.target.value))}
              >
                {[20, 30, 50].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Accident à t =
              <input
                type="number"
                min={5}
                max={110}
                step={5}
                value={liveAccident}
                onChange={(e) => setLiveAccident(Number(e.target.value))}
                className="w-16 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-slate-800"
              />
              s
            </label>
          </>
        )}

        <div className="ml-auto flex items-center gap-3">
          <span
            className={`badge ${status === "open" ? "bg-emerald-100 text-emerald-700" : status === "error" ? "bg-red-100 text-red-700" : "bg-slate-100 text-slate-600"}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`} aria-hidden />
            {statusMeta.label}
          </span>
          {!running ? (
            <button
              onClick={start}
              className="flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white hover:bg-sky-700"
            >
              <Play className="h-4 w-4 fill-current" aria-hidden />
              Lancer {mode === "replay" ? "le rejeu" : "la simulation"}
            </button>
          ) : (
            <button
              onClick={stop}
              className="flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
            >
              <Square className="h-4 w-4 fill-current" aria-hidden />
              Arrêter
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[2fr_1fr]">
        {/* ---------------- carte ---------------- */}
        <div className="panel flex flex-col overflow-hidden">
          <div className="border-b border-slate-200 px-4 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-bold text-slate-900">
                  Ville SUMO — 5×5 · 14 RSU · 2 Fog · 1 Cloud
                </div>
                <div className="text-[11px] text-slate-500">
                  {mode === "replay" ? "Rejeu d'une run accident enregistrée" : "Co-simulation SUMO + YAFS en cours"}{" "}
                  · {configLabel} · graine {seed}
                </div>
              </div>
              {/* Bascule de rendu : plan 2D (canvas) ou jumeau numérique 3D (Three.js) */}
              <div className="flex shrink-0 items-center gap-1 rounded-lg bg-slate-100 p-1">
                <button
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                    mapMode === "2d"
                      ? "bg-sky-600 text-white shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                  onClick={() => setMapMode("2d")}
                >
                  <MapIcon className="h-3.5 w-3.5" aria-hidden />
                  Plan 2D
                </button>
                <button
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                    mapMode === "3d"
                      ? "bg-sky-600 text-white shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                  onClick={() => setMapMode("3d")}
                >
                  <Boxes className="h-3.5 w-3.5" aria-hidden />
                  Ville 3D
                </button>
              </div>
            </div>
            {/* Légende groupée — une famille de formes par catégorie :
                points pour les véhicules, segments pour la couleur des routes,
                marqueurs (pastille cerclée / carrés / nuage) pour l'infrastructure. */}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-slate-600">
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
                  Véhicules
                </span>
                <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full border border-slate-300 bg-[#e8edf6]" /> voiture</span>
                <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#fbbf24] ring-2 ring-[#fbbf24]/25" /> alertée</span>
                <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#f0524f] ring-2 ring-[#f0524f]/25" /> accidentée</span>
              </div>
              <span className="h-4 w-px bg-slate-200" />
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
                  Trafic
                </span>
                <span className="flex items-center gap-1"><span className="h-[3px] w-4 rounded-full bg-[#31c26f]" /> fluide</span>
                <span className="flex items-center gap-1"><span className="h-[3px] w-4 rounded-full bg-[#f0a83c]" /> ralenti</span>
                <span className="flex items-center gap-1"><span className="h-[3px] w-4 rounded-full bg-[#e5484d]" /> bloqué</span>
              </div>
              <span className="h-4 w-px bg-slate-200" />
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-bold uppercase tracking-wider text-slate-400">
                  Infrastructure
                </span>
                <span className="flex items-center gap-1">
                  <span className="relative flex h-3 w-3 items-center justify-center">
                    <span className="absolute inset-0 rounded-full border border-slate-400" />
                    <span className="h-[6px] w-[6px] rounded-full bg-[#22c55e]" />
                  </span>
                  RSU
                </span>
                <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-[3px] bg-[#d97706]" /> Fog 1</span>
                <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-[3px] bg-[#0284c7]" /> Fog 2</span>
                <span className="flex items-center gap-1">
                  <svg className="h-2.5 w-[14px]" viewBox="0 0 14 10" fill="#dc2626" aria-hidden="true">
                    <circle cx="4.2" cy="6.4" r="2.5" />
                    <circle cx="7" cy="4.6" r="3.1" />
                    <circle cx="9.8" cy="6.4" r="2.5" />
                    <rect x="3.6" y="6.6" width="6.8" height="2.3" rx="1.15" />
                  </svg>
                  Cloud
                </span>
              </div>
            </div>
          </div>
          <div className="aspect-square max-h-[640px] w-full p-2">
            {mapMode === "3d" ? (
              <CityMap3D geometry={geometry} frames={running ? frames : null} />
            ) : (
              <CityMap geometry={geometry} frames={running ? frames : null} />
            )}
          </div>
          {last && (
            <div className="grid grid-cols-4 gap-px border-t border-slate-200 bg-slate-200 text-center">
              <Metric label="Temps simulé" value={`${(last.t ?? 0).toFixed(1)} s`} />
              <Metric
                label="Véhicules connectés"
                value={String(last.vehicles?.length ?? 0)}
              />
              <Metric label="Handovers" value={String(handoverCount)} />
              <Metric
                label="Véhicules alertés"
                value={String(notifiedDelays.length)}
                accent={notifiedDelays.length > 0}
              />
            </div>
          )}
        </div>

        {/* ---------------- colonne KPI ---------------- */}
        <div className="flex flex-col gap-4">
          <div className="panel px-4 py-3">
            <div className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-500">
              Latence moyenne par application (fenêtre glissante 5 s)
            </div>
            <Chart
              height={190}
              option={{
                backgroundColor: "transparent",
                grid: { top: 34, right: 14, bottom: 24, left: 44 },
                tooltip: { trigger: "axis", backgroundColor: "#ffffff", borderColor: "#e2e8f0", textStyle: { color: "#334155" } },
                legend: { top: 0, textStyle: { color: "#64748b", fontSize: 10 }, itemWidth: 14 },
                xAxis: { type: "category", data: kpiHistory.map((k) => k.t.toFixed(1)), axisLine: { lineStyle: { color: "#cbd5e1" } }, axisLabel: { color: "#64748b", fontSize: 9 } },
                yAxis: {
                  type: "log",
                  axisLine: { lineStyle: { color: "#cbd5e1" } },
                  axisLabel: { color: "#64748b", fontSize: 9 },
                  splitLine: { lineStyle: { color: "#eef2f7" } },
                },
                series: [
                  { name: "Alert", type: "line", showSymbol: false, data: kpiHistory.map((k) => k.Alert), itemStyle: { color: "#dc2626" }, lineStyle: { width: 2 } },
                  { name: "Traffic", type: "line", showSymbol: false, data: kpiHistory.map((k) => k.Traffic), itemStyle: { color: "#d97706" }, lineStyle: { width: 2 } },
                  { name: "HDMap", type: "line", showSymbol: false, data: kpiHistory.map((k) => k.HDMap), itemStyle: { color: "#0284c7" }, lineStyle: { width: 2 } },
                ],
              }}
            />
          </div>

          <div className="grid grid-cols-3 gap-3">
            {APPS.map((app) => {
              const k = lastKpi?.[app];
              const meta = APP_META[app];
              const Icon = meta.icon;
              const ok = k ? k.mean_ms <= meta.deadline : true;
              return (
                <div key={app} className="panel px-3 py-2.5">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1 text-xs font-semibold text-slate-700">
                      <Icon className="h-3.5 w-3.5" aria-hidden />
                      {app}
                    </span>
                    <span className={`badge whitespace-nowrap ${ok ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"}`}>
                      ≤ {meta.deadline} ms
                    </span>
                  </div>
                  <div className={`stat-value mt-1 text-xl ${ok ? "text-slate-900" : "text-red-600"}`}>
                    {k ? k.mean_ms.toFixed(1) : "—"}
                    <span className="ml-1 text-xs font-normal text-slate-500">ms</span>
                  </div>
                  <div className="text-[10px] text-slate-500">
                    P95 {k ? k.p95_ms.toFixed(1) : "—"} ms · {k ? k.n : 0} réponses/5s
                  </div>
                </div>
              );
            })}
          </div>

          <div className="panel flex-1 px-4 py-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Journal des événements
              </span>
              {notifiedDelays.length > 0 && (
                <span className="badge bg-amber-100 text-amber-700">
                  délai moyen {Math.round(notifiedDelays.reduce((a, b) => a + b, 0) / notifiedDelays.length)} ms
                </span>
              )}
            </div>
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1 text-[12px] leading-snug">
              {events.length === 0 && !accidentInfo && (
                <div className="text-slate-500">
                  {mode === "replay"
                    ? "Lancez le rejeu : l'accident survient à t = 60 s (run enregistrée) — les véhicules ciblés s'illuminent à la réception de l'alerte."
                    : "Lancez la simulation : co-simulation SUMO + YAFS en temps réel (1 s simulée = 1 s) — l'accident se déclenche à l'instant choisi."}
                </div>
              )}
              {accidentInfo && (
                <div className="sticky top-0 z-10 flex items-start gap-2 rounded-md border-l-2 border-red-500 bg-red-50 px-2.5 py-1.5 text-red-700 backdrop-blur">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  <span>
                    <span className="mr-2 font-mono text-[10px] text-slate-500">t={accidentInfo.t.toFixed(1)}s</span>
                    Accident du véhicule {accidentInfo.source} — {accidentInfo.targets} véhicules ciblés dans un rayon de {accidentInfo.radius} m — alerte V2X diffusée par le RSU passerelle n°{accidentInfo.gateway}
                  </span>
                </div>
              )}
              {events.map((e, i) => (
                <div
                  key={i}
                  className={`rounded-md border-l-2 px-2.5 py-1.5 ${
                    e.kind === "accident"
                      ? "border-red-500 bg-red-50 text-red-700"
                      : e.kind === "handover"
                        ? "border-sky-500 bg-sky-50 text-slate-700"
                        : "border-amber-500 bg-amber-50 text-amber-800"
                  }`}
                >
                  <span className="mr-2 font-mono text-[10px] text-slate-500">t={e.t.toFixed(1)}s</span>
                  {e.text}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Metric({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="bg-slate-50 px-2 py-2">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`stat-value text-base ${accent ? "text-amber-600" : "text-slate-900"}`}>{value}</div>
    </div>
  );
}
