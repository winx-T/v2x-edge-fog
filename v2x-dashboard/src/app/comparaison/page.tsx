"use client";
/**
 * Page Comparaison : résultats de la campagne générale (5 architectures × 4 flottes
 * × 5 graines) et du scénario d'accident (5 graines), courbes + IC 95 % + verdict.
 */
import { useEffect, useMemo, useState } from "react";
import { MapIcon, Siren, TrafficCone } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Chart } from "@/components/Chart";
import {
  CONFIG_COLORS,
  type AccidentAgg,
  type AccidentRun,
  type CampaignData,
} from "@/lib/types";

const APPS = ["Alert", "Traffic", "HDMap"] as const;
const APP_UNITS: Record<string, { icon: LucideIcon; deadline?: number }> = {
  Alert: { icon: Siren, deadline: 20 },
  Traffic: { icon: TrafficCone, deadline: 500 },
  HDMap: { icon: MapIcon },
};

/** Etiquettes courtes pour les legendes des graphiques. */
const SHORT: Record<string, string> = {
  A_CLOUD_ONLY: "A",
  B_EDGE_CLOUD: "B",
  C_FOG_CLOUD: "C",
  D_EDGE_FOG_CLOUD: "D",
  E_ADAPTIVE: "E adapt.",
};

type MetricKey = "mean_ms" | "p95_ms" | "success_rate" | "pdr" | "cpu_rsu_util" | "cpu_fog_util" | "cpu_cloud_util";

const METRICS: { key: MetricKey; label: string; unit: string; log: boolean; percent?: boolean }[] = [
  { key: "mean_ms", label: "Latence moyenne", unit: "ms", log: true },
  { key: "p95_ms", label: "Latence P95", unit: "ms", log: true },
  { key: "success_rate", label: "Taux de succès (≤ échéance)", unit: "%", log: false, percent: true },
  { key: "pdr", label: "PDR (réponses reçues)", unit: "%", log: false, percent: true },
  { key: "cpu_rsu_util", label: "Charge CPU — Edge (RSU)", unit: "%", log: false, percent: true },
  { key: "cpu_fog_util", label: "Charge CPU — Fog", unit: "%", log: false, percent: true },
  { key: "cpu_cloud_util", label: "Charge CPU — Cloud", unit: "%", log: false, percent: true },
];

export default function ComparisonPage() {
  const [campaign, setCampaign] = useState<CampaignData | null>(null);
  const [accAgg, setAccAgg] = useState<AccidentAgg[]>([]);
  const [accRuns, setAccRuns] = useState<AccidentRun[]>([]);
  const [delays, setDelays] = useState<Record<string, Record<string, number>>>({});
  const [metric, setMetric] = useState<MetricKey>("mean_ms");

  useEffect(() => {
    fetch("/api/campaign").then((r) => r.json()).then(setCampaign).catch(() => {});
    fetch("/api/accident")
      .then((r) => r.json())
      .then((d) => {
        setAccAgg(d.aggregate || []);
        setAccRuns(d.scenarios || []);
      })
      .catch(() => {});
    (["A_CLOUD_ONLY", "B_EDGE_CLOUD", "C_FOG_CLOUD", "D_EDGE_FOG_CLOUD", "E_ADAPTIVE"] as const).forEach(
      (c) => {
        fetch(`/api/accident/${c}?seed=1`)
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d) setDelays((prev) => ({ ...prev, [c]: d.delays }));
          })
          .catch(() => {});
      },
    );
  }, []);

  const metricInfo = METRICS.find((m) => m.key === metric)!;

  const campaignCharts = useMemo(() => {
    if (!campaign || !campaign.series[metric]) return null;
    return APPS.map((app) => {
      const byConfig = campaign.series[metric][app] || {};
      const series = campaign.configs.map((config) => {
        const pts = campaign.fleets.map((n) => byConfig[config]?.[String(n)]);
        return {
          name: SHORT[config] ?? config,
          type: "line" as const,
          symbolSize: 6,
          data: pts.map((p) => (p && p.mean != null ? p.mean : null)),
          itemStyle: { color: CONFIG_COLORS[config] },
          lineStyle: { width: 2 },
        };
      });
      return { app, series, deadline: APP_UNITS[app].deadline };
    });
  }, [campaign, metric]);

  const accidentBars = useMemo(() => {
    return {
      labels: accAgg.map((a) => a.label.replace("— ", "")),
      mean: accAgg.map((a) => a.mean_ms),
      ci: accAgg.map((a) => a.mean_ci95 ?? 0),
      colors: accAgg.map((a) => CONFIG_COLORS[a.config] ?? "#94a3b8"),
      targets: accAgg.map((a) => Math.round(a.targets)),
    };
  }, [accAgg]);

  const delaysChart = useMemo(() => {
    const configs = Object.keys(delays);
    if (!configs.length) return null;
    return {
      series: configs.map((config) => {
        const entries = Object.entries(delays[config]).sort(
          (a, b) => parseInt(a[0].slice(1)) - parseInt(b[0].slice(1)),
        );
        return {
          name: SHORT[config] ?? config,
          type: "scatter" as const,
          symbolSize: 5,
          data: entries.map(([v, d], i) => [i, d]),
          itemStyle: { color: CONFIG_COLORS[config] ?? "#94a3b8", opacity: 0.75 },
        };
      }),
      count: Math.max(...configs.map((c) => Object.keys(delays[c]).length)),
    };
  }, [delays]);

  const verdict = useMemo(() => {
    if (!campaign || !accAgg.length) return null;
    const at = (metricKey: string, app: string, config: string, fleet: number) =>
      campaign.series[metricKey]?.[app]?.[config]?.[String(fleet)]?.mean ?? null;
    const bestAlertLat = campaign.configs.reduce(
      (best, c) => {
        const v = at("mean_ms", "Alert", c, 50);
        return v != null && (best == null || v < best.v) ? { c, v } : best;
      },
      null as { c: string; v: number } | null,
    );
    const bestTraffic350 = campaign.configs.reduce(
      (best, c) => {
        const v = at("mean_ms", "Traffic", c, 350);
        return v != null && (best == null || v < best.v) ? { c, v } : best;
      },
      null as { c: string; v: number } | null,
    );
    const bestAccident = accAgg.reduce(
      (best, a) => (a.mean_ms != null && (best == null || a.mean_ms < best.mean_ms!) ? a : best),
      null as AccidentAgg | null,
    );
    const eSuccess350 = at("success_rate", "Traffic", "E_ADAPTIVE", 350);
    const dSuccess350 = at("success_rate", "Traffic", "D_EDGE_FOG_CLOUD", 350);
    return { bestAlertLat, bestTraffic350, bestAccident, eSuccess350, dSuccess350 };
  }, [campaign, accAgg]);

  return (
    <div className="flex flex-col gap-5">
      <section className="panel px-5 py-4">
        <h2 className="text-base font-bold text-slate-900">
          Simulation générale — route droite (snapshot), 5 graines, IC 95 %
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Chaque véhicule exécute les trois applications (Alert 20 ms · Traffic 500 ms · HDMap 5 s).
          Flottes de 50 à 500 véhicules. Le Fog sature à partir de ≈ 350 véhicules dans les
          architectures C et D ; l&apos;architecture{" "}
          <span className="font-semibold text-fuchsia-700">E adaptative</span> déborde alors vers la
          couche suivante.
        </p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {METRICS.map((m) => (
            <button
              key={m.key}
              onClick={() => setMetric(m.key)}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold ${metric === m.key ? "bg-sky-600 text-white shadow-sm" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
            >
              {m.label}
            </button>
          ))}
        </div>
        {campaignCharts && (
          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
            {campaignCharts.map(({ app, series, deadline }) => {
              const Icon = APP_UNITS[app].icon;
              return (
                <div key={app} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="flex items-center gap-1 text-xs font-bold text-slate-700">
                      <Icon className="h-3.5 w-3.5" aria-hidden />
                      {app}
                    </span>
                    {deadline && (
                      <span className="badge bg-slate-200 text-slate-600">échéance {deadline} ms</span>
                    )}
                  </div>
                  <Chart
                    height={220}
                    option={{
                      backgroundColor: "transparent",
                      grid: { top: 30, right: 10, bottom: 26, left: 46 },
                      tooltip: { trigger: "axis", backgroundColor: "#ffffff", borderColor: "#e2e8f0", textStyle: { color: "#334155", fontSize: 11 } },
                      legend: { top: 0, textStyle: { color: "#64748b", fontSize: 9 }, itemWidth: 12, itemHeight: 8 },
                      xAxis: {
                        type: "category",
                        name: "véh.",
                        nameTextStyle: { color: "#64748b" },
                        data: campaign?.fleets.map(String) ?? [],
                        axisLine: { lineStyle: { color: "#cbd5e1" } },
                        axisLabel: { color: "#64748b", fontSize: 10 },
                      },
                      yAxis: {
                        type: metricInfo.log ? "log" : "value",
                        max: metricInfo.percent ? 1 : undefined,
                        axisLine: { lineStyle: { color: "#cbd5e1" } },
                        axisLabel: {
                          color: "#64748b",
                          fontSize: 10,
                          formatter: metricInfo.percent ? "{value}" : "{value}",
                        },
                        splitLine: { lineStyle: { color: "#eef2f7" } },
                      },
                      series: [
                        ...series.map((s) => ({
                          ...s,
                          data: metricInfo.percent ? s.data.map((v) => (v == null ? null : v)) : s.data,
                        })),
                        ...(deadline
                          ? [
                              {
                                name: "échéance",
                                type: "line" as const,
                                markLine: {
                                  silent: true,
                                  symbol: "none",
                                  lineStyle: { color: "#94a3b8", type: "dashed" as const, width: 1 },
                                  data: [{ yAxis: deadline }],
                                  label: { show: false },
                                },
                                data: [] as (number | null)[],
                              },
                            ]
                          : []),
                      ],
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}
        {!campaignCharts && (
          <div className="mt-6 rounded-lg border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
            Résultats de campagne indisponibles — lancez{" "}
            <code className="text-amber-700">experiments/run_experiments.py --sumo</code> puis rechargez.
          </div>
        )}
      </section>

      <section className="panel px-5 py-4">
        <h2 className="text-base font-bold text-slate-900">
          Scénario d&apos;accident — ville (mode live), 50 véhicules, 5 graines, IC 95 %
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Accident physique à t = 60 s (v12 s&apos;arrête, les suiveurs freinent). Les véhicules dans
          un rayon de 300 m sont notifiés. Délai mesuré : instant de l&apos;accident → réception de
          l&apos;alerte par le véhicule.
        </p>
        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="mb-1 text-xs font-bold text-slate-700">
              Délai moyen de notification (ms) — moyenne sur 5 graines
            </div>
            {accidentBars.labels.length ? (
              <Chart
                height={240}
                option={{
                  backgroundColor: "transparent",
                  grid: { top: 24, right: 16, bottom: 40, left: 48 },
                  tooltip: { trigger: "axis", backgroundColor: "#ffffff", borderColor: "#e2e8f0", textStyle: { color: "#334155", fontSize: 11 } },
                  xAxis: {
                    type: "category",
                    data: accidentBars.labels,
                    axisLine: { lineStyle: { color: "#cbd5e1" } },
                    axisLabel: { color: "#64748b", fontSize: 10, rotate: 12 },
                  },
                  yAxis: {
                    type: "value",
                    name: "ms",
                    nameTextStyle: { color: "#64748b" },
                    axisLine: { lineStyle: { color: "#cbd5e1" } },
                    axisLabel: { color: "#64748b", fontSize: 10 },
                    splitLine: { lineStyle: { color: "#eef2f7" } },
                  },
                  series: [
                    {
                      type: "bar",
                      barWidth: 34,
                      data: accidentBars.mean.map((v, i) => ({
                        value: v == null ? null : Math.round(v),
                        itemStyle: { color: accidentBars.colors[i], borderRadius: [4, 4, 0, 0] },
                      })),
                      label: {
                        show: true,
                        position: "insideTop",
                        color: "#ffffff",
                        fontWeight: "bold",
                        fontSize: 10,
                      },
                    },
                  ],
                }}
              />
            ) : (
              <div className="p-8 text-center text-sm text-slate-500">
                Aucune run accident — lancez{" "}
                <code className="text-amber-700">run_experiments.py --scenario accident</code>.
              </div>
            )}
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="mb-1 text-xs font-bold text-slate-700">
              Délai de notification par véhicule (graine 1) — rafale d&apos;alertes
            </div>
            {delaysChart ? (
              <Chart
                height={240}
                option={{
                  backgroundColor: "transparent",
                  grid: { top: 24, right: 16, bottom: 30, left: 48 },
                  tooltip: { trigger: "item", backgroundColor: "#ffffff", borderColor: "#e2e8f0", textStyle: { color: "#334155", fontSize: 11 } },
                  legend: { top: 0, textStyle: { color: "#64748b", fontSize: 9 }, itemWidth: 12 },
                  xAxis: {
                    type: "value",
                    name: "véhicules ciblés (triés)",
                    nameTextStyle: { color: "#64748b", fontSize: 9 },
                    max: delaysChart.count,
                    axisLine: { lineStyle: { color: "#cbd5e1" } },
                    axisLabel: { color: "#64748b", fontSize: 9 },
                    splitLine: { show: false },
                  },
                  yAxis: {
                    type: "value",
                    name: "ms",
                    nameTextStyle: { color: "#64748b" },
                    axisLine: { lineStyle: { color: "#cbd5e1" } },
                    axisLabel: { color: "#64748b", fontSize: 10 },
                    splitLine: { lineStyle: { color: "#eef2f7" } },
                  },
                  series: delaysChart.series,
                }}
              />
            ) : (
              <div className="p-8 text-center text-sm text-slate-500">Détails par véhicule indisponibles.</div>
            )}
          </div>
        </div>

        {accAgg.length > 0 && (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500">
                <tr className="border-b border-slate-200">
                  <th className="py-2 pr-4">Architecture</th>
                  <th className="py-2 pr-4">Graines</th>
                  <th className="py-2 pr-4">Cibles notifiées</th>
                  <th className="py-2 pr-4">Délai moyen (ms)</th>
                  <th className="py-2 pr-4">IC 95 %</th>
                  <th className="py-2 pr-4">P95 (ms)</th>
                  <th className="py-2 pr-4">Max (ms)</th>
                </tr>
              </thead>
              <tbody className="text-slate-700">
                {accAgg.map((a) => (
                  <tr key={a.config} className="border-b border-slate-100">
                    <td className="py-2 pr-4">
                      <span className="mr-2 inline-block h-2.5 w-2.5 rounded-full" style={{ background: CONFIG_COLORS[a.config] }} />
                      {a.label}
                    </td>
                    <td className="py-2 pr-4">{a.seeds}</td>
                    <td className="py-2 pr-4">{a.targets}</td>
                    <td className="py-2 pr-4 font-bold">{a.mean_ms ?? "—"}</td>
                    <td className="py-2 pr-4 text-slate-500">± {a.mean_ci95 ?? "—"}</td>
                    <td className="py-2 pr-4">{a.p95_ms ?? "—"}</td>
                    <td className="py-2 pr-4">{a.max_ms ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {verdict && (
        <section className="panel px-5 py-4">
          <h2 className="text-base font-bold text-slate-900">
            Verdict — pas d&apos;architecture statique optimale… sauf l&apos;adaptative
          </h2>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-lg border border-red-200 bg-red-50 p-3">
              <div className="text-[11px] font-bold uppercase text-red-600">Alerte (50 véhicules)</div>
              <div className="mt-1 text-sm text-slate-700">
                Meilleure latence : <b>{verdict.bestAlertLat?.c}</b> ({verdict.bestAlertLat?.v.toFixed(1)} ms)
                — le RSU (Edge) est imbattable quand la file est courte.
              </div>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <div className="text-[11px] font-bold uppercase text-amber-700">Traffic (350 véhicules)</div>
              <div className="mt-1 text-sm text-slate-700">
                Meilleure latence : <b>{verdict.bestTraffic350?.c}</b> ({verdict.bestTraffic350?.v.toFixed(0)} ms).
                C/D s&apos;effondrent (saturation Fog) ; E garde ~100 % de succès
                {verdict.eSuccess350 != null && verdict.dSuccess350 != null
                  ? ` (${Math.round(verdict.eSuccess350 * 100)} % contre ${Math.round(verdict.dSuccess350 * 100)} % pour D)`
                  : ""}
                .
              </div>
            </div>
            <div className="rounded-lg border border-fuchsia-200 bg-fuchsia-50 p-3">
              <div className="text-[11px] font-bold uppercase text-fuchsia-700">Accident (rafale d&apos;alertes)</div>
              <div className="mt-1 text-sm text-slate-700">
                Meilleur délai : <b>{verdict.bestAccident?.label}</b> ({verdict.bestAccident?.mean_ms?.toFixed(1)} ms)
                — E déborde la rafale vers le Fog au lieu d&apos;engorger un seul RSU.
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
