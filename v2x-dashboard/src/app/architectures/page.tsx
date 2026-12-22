"use client";
/**
 * Page Architectures : schéma de placement A-E (quelles couches servent quelles
 * applications) + principe de l'architecture E adaptative + chiffres clés.
 */
import { useEffect, useMemo, useState } from "react";
import { MapIcon, Siren, TrafficCone } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ArchitectureInfo, CampaignData } from "@/lib/types";

const TIERS = [
  { key: "rsu", label: "Edge — RSU", desc: "14 RSU · 1000 MIPS · 2 réplicas", color: "#16a34a" },
  { key: "fog", label: "Fog", desc: "2 serveurs · 4000 MIPS · 4 réplicas", color: "#d97706" },
  { key: "cloud", label: "Cloud", desc: "1 datacenter · 10 000 MIPS · 8 réplicas", color: "#dc2626" },
];

const APPS: { key: string; label: string; icon: LucideIcon; hint: string }[] = [
  { key: "Alert", label: "Alert", icon: Siren, hint: "5 MI · 500 o → 200 o · 500 ms · échéance 20 ms" },
  { key: "Traffic", label: "Traffic", icon: TrafficCone, hint: "200 MI · 20 ko → 5 ko · 2 s · échéance 500 ms" },
  { key: "HDMap", label: "HDMap", icon: MapIcon, hint: "1000 MI · 50 ko → 500 ko · 10 s · échéance 5 s" },
];

const DESCRIPTIONS: Record<string, string> = {
  A_CLOUD_ONLY:
    "Tout au Cloud. Le délai de propagation aller-retour (72 ms) dépasse l'échéance de l'Alerte (20 ms) par construction.",
  B_EDGE_CLOUD:
    "L'alerte est traitée directement sur le RSU du véhicule (2 ms A/R) ; Traffic et HDMap restent au Cloud.",
  C_FOG_CLOUD:
    "Alert et Traffic sur les serveurs Fog (12 ms A/R) ; HDMap au Cloud. Le Fog sature au-delà de ≈ 350 véhicules.",
  D_EDGE_FOG_CLOUD:
    "Chaque application sur la couche adaptée à sa contrainte : Alert au RSU, Traffic au Fog, HDMap au Cloud.",
  E_ADAPTIVE:
    "Architecture ADAPTATIVE : chaque requête choisit l'instance au délai total estimé minimal (propagation + attente de file + service) parmi les couches autorisées. Alert déborde du RSU vers le Fog quand la file RSU croît (ex. rafale d'accident), Traffic du Fog vers le Cloud avant la saturation.",
};

export default function ArchitecturesPage() {
  const [architectures, setArchitectures] = useState<ArchitectureInfo[]>([]);
  const [campaign, setCampaign] = useState<CampaignData | null>(null);

  useEffect(() => {
    fetch("/api/meta").then((r) => r.json()).then((d) => setArchitectures(d.architectures)).catch(() => {});
    fetch("/api/campaign").then((r) => r.json()).then(setCampaign).catch(() => {});
  }, []);

  const stat = useMemo(() => {
    const get = (metric: string, app: string, config: string, fleet: number) =>
      campaign?.series[metric]?.[app]?.[config]?.[String(fleet)]?.mean ?? null;
    return (config: string, app: string, fleet: number) => ({
      lat: get("mean_ms", app, config, fleet),
      succ: get("success_rate", app, config, fleet),
    });
  }, [campaign]);

  return (
    <div className="flex flex-col gap-5">
      <section className="panel px-5 py-4">
        <h2 className="text-base font-bold text-slate-900">Les quatre architectures statiques… et la cinquième, adaptative</h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Placement des services défini dans <code className="text-amber-700">config/architectures.yaml</code> :
          le service de chaque application est déployé sur une couche (A-D) ou sur plusieurs couches
          autorisées (E) — le routage choisit alors l&apos;instance à chaque requête.
        </p>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {architectures.map((arch) => (
          <div key={arch.config} className="panel flex flex-col px-4 py-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-bold text-slate-900">{arch.label}</span>
              {arch.adaptive && (
                <span className="badge bg-fuchsia-100 text-fuchsia-700">dynamique</span>
              )}
            </div>
            <div className="mb-3 space-y-2">
              {TIERS.map((tier) => {
                const apps = APPS.filter((a) => arch.placement[a.key]?.includes(tier.key));
                return (
                  <div
                    key={tier.key}
                    className="flex items-center gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2"
                    style={{ borderLeft: `3px solid ${tier.color}` }}
                  >
                    <div className="min-w-[130px]">
                      <div className="text-xs font-semibold" style={{ color: tier.color }}>
                        {tier.label}
                      </div>
                      <div className="text-[10px] text-slate-500">{tier.desc}</div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {apps.length === 0 && (
                        <span className="text-[10px] italic text-slate-400">relais réseau</span>
                      )}
                      {apps.map((a) => {
                        const Icon = a.icon;
                        return (
                          <span key={a.key} className="badge bg-slate-100 text-slate-700" title={a.hint}>
                            <Icon className="h-3 w-3" aria-hidden />
                            {a.label}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="mt-auto text-[11px] leading-relaxed text-slate-500">{DESCRIPTIONS[arch.config]}</p>
            <div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-200 pt-2 text-center">
              <MiniStat label="Alert @50" value={stat(arch.config, "Alert", 50)} unit="ms" />
              <MiniStat label="Traffic @350" value={stat(arch.config, "Traffic", 350)} unit="ms" />
              <MiniStat
                label="Succès Traffic @350"
                value={stat(arch.config, "Traffic", 350)}
                unit="%"
                percent
              />
            </div>
          </div>
        ))}
      </div>

      <section className="panel px-5 py-4">
        <h3 className="text-sm font-bold text-slate-900">Architecture E — routage à moindre délai estimé</h3>
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="text-[11px] font-bold uppercase text-fuchsia-700">1 · Déploiement multi-couches</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              Alert est déployée sur les RSU <em>et</em> le Fog ; Traffic sur le Fog <em>et</em> le
              Cloud ; HDMap au Cloud. Chaque couche garde son nombre de réplicas (2 / 4 / 8).
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="text-[11px] font-bold uppercase text-fuchsia-700">2 · Estimation de file</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              Le routeur connaît le temps de service déterministe (instructions / MIPS) et tout ce
              qu&apos;il a routé : il maintient une file FIFO virtuelle par instance et estime
              l&apos;attente résiduelle.
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="text-[11px] font-bold uppercase text-fuchsia-700">3 · Débordement</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              La requête va à l&apos;instance qui minimise propagation + attente + service, avec une
              marge en faveur de la couche la plus proche : rafale d&apos;alertes → débordement RSU → Fog ;
              saturation du Fog à ~350 véhicules → Traffic déborde vers le Cloud.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}

function MiniStat({
  label,
  value,
  unit,
  percent,
}: {
  label: string;
  value: { lat: number | null; succ: number | null } | undefined;
  unit: string;
  percent?: boolean;
}) {
  const v = percent ? value?.succ : value?.lat;
  return (
    <div>
      <div className="text-[9px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="stat-value text-sm text-slate-900">
        {v == null ? "—" : percent ? `${Math.round(v * 100)}${unit}` : `${Math.round(v)} ${unit}`}
      </div>
    </div>
  );
}
