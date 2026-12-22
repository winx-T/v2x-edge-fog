/** Types du tableau de bord (alignés sur l'API FastAPI src/api/). */

export interface VehiclePoint {
  id: string;
  x: number;
  y: number;
  speed: number;
  rsu: number | null;
}

export interface AppKpi {
  mean_ms: number;
  p95_ms: number;
  n: number;
}

export interface SimFrame {
  event: "frame" | "ping" | "error" | "end";
  mode?: "replay" | "live";
  config?: string;
  seed?: number;
  t?: number;
  step_s?: number;
  vehicles?: VehiclePoint[];
  handovers?: [number, number, number][]; // [noeud vehicule, ancien RSU, nouveau RSU]
  accident?: {
    x: number;
    y: number;
    source: string;
    gateway_rsu: number;
    radius_m: number;
    targets: number;
  };
  notified?: [string, number][]; // [vehicule, delai_ms]
  kpi?: Record<string, AppKpi>;
  message?: string;
}

export interface Junctions {
  [id: string]: [number, number];
}

export interface NetworkGeometry {
  junctions: Junctions;
  edges: { id: string; from: string; to: string; ring: boolean }[];
  rsu: { node: number; x: number; y: number; fog: number }[];
  fog: { node: number; x: number; y: number }[];
  cloud: { node: number };
  extent: [number, number, number, number];
  tiers: Record<string, { count: number; mips: number }>;
  links: Record<string, { bandwidth_mbps: number; delay_ms: number }>;
  apps: Record<
    string,
    { deadline_ms: number; period_ms: number; request_bytes: number; response_bytes: number; instructions_mi: number }
  >;
  configs: Record<string, string>;
}

export interface ArchitectureInfo {
  config: string;
  label: string;
  placement: Record<string, string[]>;
  adaptive: boolean;
}

export interface CampaignData {
  fleets: number[];
  configs: string[];
  apps: NetworkGeometry["apps"];
  series: Record<string, Record<string, Record<string, Record<string, { mean: number | null; ci95: number | null }>>>>;
}

export interface AccidentRun {
  config: string;
  label: string;
  vehicles: number;
  seed: number;
  targets: number;
  mean_ms: number | null;
  p95_ms: number | null;
  max_ms: number | null;
  has_positions: boolean;
}

export interface AccidentAgg {
  config: string;
  label: string;
  seeds: number;
  targets: number;
  mean_ms: number | null;
  mean_ci95: number | null;
  p95_ms: number | null;
  p95_ci95: number | null;
  max_ms: number | null;
}

export const CONFIG_COLORS: Record<string, string> = {
  A_CLOUD_ONLY: "#ef4444",
  B_EDGE_CLOUD: "#22c55e",
  C_FOG_CLOUD: "#f59e0b",
  D_EDGE_FOG_CLOUD: "#3b82f6",
  E_ADAPTIVE: "#a855f7",
};

export const TIER_COLORS: Record<string, string> = {
  cloud: "#ef4444",
  fog: "#f59e0b",
  rsu: "#22c55e",
  vehicle: "#94a3b8",
};

export const TIER_LABELS: Record<string, string> = {
  cloud: "Cloud",
  fog: "Fog",
  rsu: "Edge (RSU)",
  vehicle: "Véhicule",
};
