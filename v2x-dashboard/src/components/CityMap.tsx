"use client";
/**
 * Plan de ville réaliste (style carte de navigation diurne, thème clair) pour la grille SUMO
 * 5 x 5 + rond-point central.
 *
 * Rendu Canvas en deux couches :
 *  1. couche STATIQUE (offscreen, reconstruite seulement au redimensionnement) :
 *     fond vignetté, quartiers avec trottoirs, bâtiments extrudés en 2,5 D
 *     (ombres portées, façades, fenêtres allumées — génération déterministe
 *     par PRNG semé), parcs avec allées et étang, routes sombres avec bordures
 *     claires, lignes axales, passages piétons à chaque carrefour, lampadaires avec
 *     halos de lumière, rond-point (anneau, terre-plein arboré, chevrons
 *     giratoires, cédez-le-passage), zones de couverture Fog teintées avec frontière ;
 *  2. couche DYNAMIQUE (requestAnimationFrame) : état du trafic par segment
 *     (vert = fluide / ambre = ralenti / rouge = bloqué), véhicules orientés
 *     interpolés entre deux frames (cônes de phares, feux stop, warnings,
 *     traînées de vitesse), radars RSU animés, baies serveur Fog, zone
 *     d'alerte V2X de l'accident, ondes d'alerte, accident, boussole, échelle,
 *     légende et info-bulles au survol (véhicule / RSU / Fog / accident).
 */
import { useEffect, useRef } from "react";
import type { NetworkGeometry, SimFrame, VehiclePoint } from "@/lib/types";

const TAU = Math.PI * 2;

// ------------------------------------------------------------------ design

const M_STREET = 14; // largeur visuelle d'une rue bidirectionnelle (m)
const M_RING = 11; // largeur de l'anneau du rond-point (m)
const V_RING = 8.33; // vitesse max sur l'anneau (m/s)
const V_GRID = 11.11; // vitesse max sur la grille (m/s)
const PARKS = new Set(["0,3", "3,0"]); // cellules-parcs (i,j), déterministe

// Palette JOUR (thème clair) : carte de ville façon atlas — fond gris-bleu clair,
// voirie sombre (asphalte foncé) bordée de gris clair, bâtiments clairs à
// extrusion douce, parcs verts pastel.
const COL = {
  bg: "#e9edf2",
  block: "#f4f6f9",
  blockEdge: "rgba(100,116,139,0.22)",
  wall: ["#c8ced9", "#bfc7d3", "#cdd3dd"],
  roofs: ["#dde3ec", "#d5dce8", "#e2e7ef", "#cfd8e6", "#d9e0ea"],
  roofTop: "rgba(255,255,255,0.55)",
  winLit: "rgba(148,163,184,0.75)",
  winDark: "rgba(71,85,105,0.5)",
  park: "#d7e8d0",
  parkEdge: "rgba(74,124,89,0.5)",
  tree: "#5d8a63",
  treeHi: "#7fae7f",
  pond: "#c3dded",
  pondRim: "#7fa8c9",
  path: "rgba(180,158,116,0.5)",
  roadCase: "#cdd5e0",
  street: "#3b4454",
  major: "#454f63",
  laneDash: "rgba(214,178,90,0.85)",
  laneDouble: "rgba(214,178,90,0.9)",
  edgeLine: "rgba(203,213,225,0.45)",
  zebra: "rgba(226,232,240,0.55)",
  lamp: "#fde68a",
  lampPool: "rgba(255,236,180,0.1)",
  labelHalo: "rgba(255,255,255,0.85)",
};


// ------------------------------------------------------------------ types

type Pt = [number, number];

interface Seg {
  key: string; // paire de jonctions triée : les deux sens d'une rue partagent la clé
  a: Pt;
  b: Pt;
  lim: number; // vitesse maximale (m/s) pour le ratio de trafic
  ring: boolean;
}

interface Pulse {
  x: number;
  y: number;
  t0: number; // performance.now()
  kind: "accident" | "notified";
}

interface Interp {
  t0: number; // performance.now() à l'arrivée de la frame
  interval: number; // intervalle moyen d'arrivée (ms), lissé
  prev: Map<string, VehiclePoint>;
  next: Map<string, VehiclePoint>;
}

interface AccidentState {
  x: number;
  y: number;
  t0: number;
  source: string;
  gateway: number;
  radius: number;
}

interface StaticLayer {
  c: HTMLCanvasElement;
  w: number;
  h: number;
  geom: NetworkGeometry;
  compact: boolean;
}

// ------------------------------------------------------------------ outils

/** PRNG déterministe (mulberry32) : la ville générée est toujours la même. */
function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Petit hachage stable dérivé de l'identifiant (pour les variantes visuelles). */
function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Rectangle arrondi (compatible partout, sans dépendre de ctx.roundRect). */
function rr(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/** Interlignage des libellés (propriété récente, ignorée si absente). */
function setSpacing(ctx: CanvasRenderingContext2D, px: number) {
  (ctx as unknown as { letterSpacing: string }).letterSpacing = `${px}px`;
}

function makeTransform(
  g: NetworkGeometry,
  w: number,
  h: number,
  compact: boolean,
) {
  const [minx, miny, maxx, maxy] = g.extent;
  const pad = compact ? 16 : 30;
  const dx = maxx - minx;
  const dy = maxy - miny;
  const scale = Math.min((w - 2 * pad) / dx, (h - 2 * pad) / dy);
  const ox = (w - dx * scale) / 2;
  const oy = (h - dy * scale) / 2;
  const S = (x: number, y: number): Pt => [
    ox + (x - minx) * scale,
    h - (oy + (y - miny) * scale), // axe Y SUMO vers le nord
  ];
  return { S, scale };
}

function buildSegs(g: NetworkGeometry): Seg[] {
  return g.edges.flatMap((e) => {
    const a = g.junctions[e.from];
    const b = g.junctions[e.to];
    if (!a || !b) return [];
    return [
      {
        key: [e.from, e.to].sort().join("~"),
        a,
        b,
        lim: e.ring ? V_RING : V_GRID,
        ring: e.ring,
      },
    ];
  });
}

/** Assigne chaque véhicule à son segment de rue le plus proche -> ratio vitesse. */
function assignTraffic(
  vehicles: VehiclePoint[],
  segs: Seg[],
): Map<string, number> {
  const acc = new Map<string, { sum: number; n: number }>();
  for (const v of vehicles) {
    let best: Seg | null = null;
    let bestD = Infinity;
    for (const s of segs) {
      const dx = s.b[0] - s.a[0];
      const dy = s.b[1] - s.a[1];
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((v.x - s.a[0]) * dx + (v.y - s.a[1]) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = s.a[0] + t * dx - v.x;
      const py = s.a[1] + t * dy - v.y;
      const d = px * px + py * py;
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    if (!best) continue;
    const e = acc.get(best.key) ?? { sum: 0, n: 0 };
    e.sum += Math.min(v.speed / best.lim, 1);
    e.n += 1;
    acc.set(best.key, e);
  }
  const out = new Map<string, number>();
  for (const [k, e] of acc) out.set(k, e.sum / e.n);
  return out;
}

/** Libellé cartographique : texte majuscule interligné avec halo sombre,
 *  éventuellement posé sur une pastille sombre (lisibilité sur les parcs). */
function mapLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  size: number,
  color: string,
  angle = 0,
  pill = false,
) {
  ctx.save();
  ctx.translate(x, y);
  if (angle) ctx.rotate(angle);
  setSpacing(ctx, Math.max(1, size * 0.16));
  ctx.font = `bold ${size}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (pill) {
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = "rgba(255,255,255,0.78)";
    rr(ctx, -tw / 2 - 6, -size * 0.9, tw + 12, size * 1.8, size);
    ctx.fill();
  }
  ctx.lineJoin = "round";
  ctx.strokeStyle = COL.labelHalo;
  ctx.lineWidth = 3;
  ctx.strokeText(text, 0, 0);
  ctx.fillStyle = color;
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

// ----------------------------------------------- couche statique : la ville

/** Bâtiments extrudés en 2,5 D (ombre portée, façade sud, toit, fenêtres). */
interface Lot {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}
function drawBuildings(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => Pt,
  x0: number,
  y0: number,
  s: number,
  ci: number,
  cj: number,
  lots: Lot[],
) {
  const rng = mulberry32(ci * 977 + cj * 131 + 7);
  const inset = 5; // retrait par rapport au trottoir
  const zx = x0 + inset;
  const zy = y0 + inset;
  const zs = s - 2 * inset; // 78 m constructibles
  const rows = 2 + (rng() < 0.6 ? 1 : 0);
  const cols = 2 + (rng() < 0.55 ? 1 : 0);
  const gap = 3.2;
  const cw = zs / cols;
  const ch = zs / rows;
  for (let r = 0; r < rows; r++) {
    for (let q = 0; q < cols; q++) {
      if (rng() < 0.12) continue; // cour / parking à ciel ouvert
      const mx = rng() * 2.2;
      const my = rng() * 2.2;
      const bx = zx + q * cw + gap / 2 + mx * 0.5;
      const by = zy + r * ch + gap / 2 + my * 0.5;
      const bw = cw - gap - mx;
      const bh = ch - gap - my;
      if (bw < 6 || bh < 6) continue;
      // lot réservé (serveur Fog ou chanfrein d'îlot central, même règle
      // qu'en 3D) — les tirages aléatoires ci-dessous restent consommés à
      // l'identique afin de garder la même ville d'un rendu à l'autre ;
      // seul le dessin est écarté
      const inLot = lots.some(
        (l) => bx < l.x1 && bx + bw > l.x0 && by < l.z1 && by + bh > l.z0,
      );
      const [ax, ay] = P(bx, by);
      const [cx2, cy2] = P(bx + bw, by + bh);
      const X = Math.min(ax, cx2);
      const Y = Math.min(ay, cy2);
      const W = Math.abs(cx2 - ax);
      const H = Math.abs(cy2 - ay);

      const floors = 1 + ((rng() * 4) | 0); // 1 à 4 étages
      const d = floors * 1.9; // profondeur d'extrusion (px)
      const wallCol = COL.wall[(rng() * COL.wall.length) | 0];
      // fenêtres allumées sur la façade (tirages d'abord, dessin ensuite)
      const winPts: { x: number; y: number; lit: boolean }[] = [];
      if (W >= 6.5 && d >= 2) {
        const winRows = Math.max(1, Math.round(d / 2.8));
        const winCols = Math.max(1, Math.floor(W / 4.6));
        for (let wr = 0; wr < winRows; wr++) {
          for (let wc = 0; wc < winCols; wc++) {
            winPts.push({
              x: X + ((wc + 0.5) * W) / winCols - 0.7,
              y: Y + H + 0.7 + ((wr + 0.4) * d) / winRows,
              lit: rng() < 0.36,
            });
          }
        }
      }
      const roofCol = COL.roofs[(rng() * COL.roofs.length) | 0];
      const hasAc = W > 11 && H > 9 && rng() < 0.55;
      if (inLot) continue; // lot réservé (Fog / chanfrein) : reste dégagé

      // ombre portée (soleil bas au nord-ouest)
      ctx.fillStyle = "rgba(100,116,139,0.3)";
      rr(ctx, X + 2.4, Y + 2.6, W, H + d, 2);
      ctx.fill();
      // façade sud (extrusion)
      ctx.fillStyle = wallCol;
      rr(ctx, X, Y, W, H + d, 2);
      ctx.fill();
      // fenêtres
      for (const wp of winPts) {
        ctx.fillStyle = wp.lit ? COL.winLit : COL.winDark;
        ctx.fillRect(wp.x, wp.y, 1.4, 1.3);
      }
      // toit
      ctx.fillStyle = roofCol;
      rr(ctx, X, Y, W, H, 2);
      ctx.fill();
      // liseré éclairé côté nord du toit
      ctx.fillStyle = COL.roofTop;
      rr(ctx, X, Y, W, Math.max(1.2, H * 0.16), 2);
      ctx.fill();
      // équipement de toit (clim / gaine technique, très discret)
      if (hasAc) {
        ctx.fillStyle = "rgba(100,116,139,0.22)";
        ctx.fillRect(X + W * 0.62, Y + H * 0.2, Math.max(2, W * 0.16), Math.max(2, H * 0.18));
      }
    }
  }
}

/** Parc : allée sablée, étang, arbres à deux tons. */
function drawPark(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => Pt,
  scale: number,
  x0: number,
  y0: number,
  s: number,
  ci: number,
  cj: number,
) {
  const rng = mulberry32(ci * 313 + cj * 57 + 29);
  const [ax, ay] = P(x0 + 2, y0 + 2);
  const [bx, by] = P(x0 + s - 2, y0 + s - 2);
  ctx.fillStyle = COL.park;
  rr(ctx, Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay), 6);
  ctx.fill();
  ctx.strokeStyle = COL.parkEdge;
  ctx.lineWidth = 1;
  ctx.stroke();

  // allée sablée en travers du parc
  ctx.strokeStyle = COL.path;
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";
  const [p1x, p1y] = P(x0 + s * 0.18, y0 + s * 0.24);
  const [p2x, p2y] = P(x0 + s * 0.52, y0 + s * 0.5);
  const [p3x, p3y] = P(x0 + s * 0.86, y0 + s * 0.78);
  ctx.beginPath();
  ctx.moveTo(p1x, p1y);
  ctx.quadraticCurveTo(p2x, p2y, p3x, p3y);
  ctx.stroke();

  // étang dans le parc nord-ouest
  if (`${ci},${cj}` === "0,3") {
    const [ex, ey] = P(x0 + s * 0.6, y0 + s * 0.38);
    ctx.save();
    ctx.translate(ex, ey);
    ctx.rotate(0.45);
    ctx.beginPath();
    ctx.ellipse(0, 0, 10 * scale, 6 * scale, 0, 0, TAU);
    ctx.fillStyle = COL.pond;
    ctx.fill();
    ctx.strokeStyle = COL.pondRim;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  // arbres (base sombre + reflet clair décalé)
  const n = 9 + ((rng() * 4) | 0);
  for (let k = 0; k < n; k++) {
    const tx = x0 + 9 + rng() * (s - 18);
    const ty = y0 + 9 + rng() * (s - 18);
    if (
      `${ci},${cj}` === "0,3" &&
      Math.hypot(tx - (x0 + s * 0.6), ty - (y0 + s * 0.38)) < 13
    )
      continue;
    const [px, py] = P(tx, ty);
    const r = 2.2 + rng() * 1.8;
    ctx.fillStyle = COL.tree;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, TAU);
    ctx.fill();
    ctx.fillStyle = COL.treeHi;
    ctx.beginPath();
    ctx.arc(px - r * 0.28, py - r * 0.28, r * 0.58, 0, TAU);
    ctx.fill();
  }
}

/** Bande de passage piéton : rayures perpendiculaires au sens de circulation. */
function zebraBand(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => Pt,
  cx: number,
  cy: number,
  along: "x" | "y",
  halfW: number,
) {
  ctx.strokeStyle = COL.zebra;
  ctx.lineWidth = 1.25;
  ctx.lineCap = "butt";
  for (let k = 0; k < 5; k++) {
    const t = (k - 2) * 2.4;
    let a: Pt;
    let b: Pt;
    if (along === "x") {
      a = P(cx + t, cy - halfW);
      b = P(cx + t, cy + halfW);
    } else {
      a = P(cx - halfW, cy + t);
      b = P(cx + halfW, cy + t);
    }
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
  }
}

/** Quatre passages piétons autour d'un carrefour intérieur de la grille. */
function junctionCrosswalks(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => Pt,
  jx: number,
  jy: number,
) {
  const off = M_STREET / 2 + 3.4;
  const halfW = M_STREET / 2 - 1.5;
  zebraBand(ctx, P, jx + off + 1.6, jy, "x", halfW);
  zebraBand(ctx, P, jx - off - 1.6, jy, "x", halfW);
  zebraBand(ctx, P, jx, jy + off + 1.6, "y", halfW);
  zebraBand(ctx, P, jx, jy - off - 1.6, "y", halfW);
}

/** Lampadaires d'angle : points chauds + flaques de lumière sur la chaussée. */
function junctionLamps(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => Pt,
  jx: number,
  jy: number,
) {
  for (const dx of [-7, 7]) {
    for (const dy of [-7, 7]) {
      const [lx, ly] = P(jx + dx, jy + dy);
      ctx.fillStyle = COL.lampPool;
      ctx.beginPath();
      ctx.arc(lx, ly, 8, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "rgba(255,236,180,0.28)";
      ctx.beginPath();
      ctx.arc(lx, ly, 3.2, 0, TAU);
      ctx.fill();
      ctx.fillStyle = COL.lamp;
      ctx.beginPath();
      ctx.arc(lx, ly, 1.05, 0, TAU);
      ctx.fill();
    }
  }
}

// ----------------------------------------------- couche statique : assemblage

function buildStatic(
  g: NetworkGeometry,
  w: number,
  h: number,
  dpr: number,
  compact: boolean,
): StaticLayer {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * dpr));
  c.height = Math.max(1, Math.round(h * dpr));
  const ctx = c.getContext("2d")!;
  ctx.scale(dpr, dpr);
  const { S, scale } = makeTransform(g, w, h, compact);
  const P = S;

  // fond + vignette
  ctx.fillStyle = COL.bg;
  ctx.fillRect(0, 0, w, h);
  const vg = ctx.createRadialGradient(
    w / 2,
    h / 2,
    Math.min(w, h) * 0.28,
    w / 2,
    h / 2,
    Math.max(w, h) * 0.74,
  );
  vg.addColorStop(0, "rgba(0,0,0,0)");
  vg.addColorStop(1, "rgba(148,163,184,0.22)");
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, w, h);

  // --- zones de couverture Fog (teinte douce par moitié de ville)
  if (!compact) {
    const [wx0, wy0] = P(0, 400);
    const [wx1, wy1] = P(200, 0);
    ctx.fillStyle = "rgba(217,119,6,0.055)";
    ctx.fillRect(Math.min(wx0, wx1), Math.min(wy0, wy1), Math.abs(wx1 - wx0), Math.abs(wy1 - wy0));
    const [ex0, ey0] = P(200, 400);
    const [ex1, ey1] = P(400, 0);
    ctx.fillStyle = "rgba(2,132,199,0.055)";
    ctx.fillRect(Math.min(ex0, ex1), Math.min(ey0, ey1), Math.abs(ex1 - ex0), Math.abs(ey1 - ey0));
  }

  // --- îlots : 4 x 4 cellules de 100 m (trottoir + bâtiments/parc) ; les
  // lots des serveurs Fog et les chanfreins des îlots centraux (autour du
  // rond-point) restent dégagés — même règle que la vue 3D
  const lots: Lot[] = g.fog.map((f) => ({
    x0: f.x - 9.5, x1: f.x + 9.5, z0: f.y - 9.5, z1: f.y + 9.5,
  }));
  for (const ci of [1, 2]) {
    for (const cj of [1, 2]) {
      const bx = ci * 100 + 6;
      const bz = cj * 100 + 6;
      lots.push({
        x0: ci < 2 ? bx + 88 - 26 : bx,
        x1: ci < 2 ? bx + 88 : bx + 26,
        z0: cj < 2 ? bz + 88 - 26 : bz,
        z1: cj < 2 ? bz + 88 : bz + 26,
      });
    }
  }
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const x0 = i * 100 + 6;
      const y0 = j * 100 + 6;
      const s = 88;
      const [ax, ay] = P(x0, y0);
      const [bx, by] = P(x0 + s, y0 + s);
      const X = Math.min(ax, bx);
      const Y = Math.min(ay, by);
      const W = Math.abs(bx - ax);
      const H = Math.abs(by - ay);
      ctx.fillStyle = COL.block;
      rr(ctx, X, Y, W, H, 4);
      ctx.fill();
      ctx.strokeStyle = COL.blockEdge;
      ctx.lineWidth = 1;
      ctx.stroke();
      if (PARKS.has(`${i},${j}`)) drawPark(ctx, P, scale, x0, y0, s, i, j);
      else drawBuildings(ctx, P, x0, y0, s, i, j, lots);
    }
  }

  // --- écrêtage autour du rond-point (l'anneau mord sur les 4 îlots centraux)
  const [rcx, rcy] = P(200, 200);
  const clearR = 33 * scale;
  ctx.fillStyle = COL.bg;
  ctx.beginPath();
  ctx.arc(rcx, rcy, clearR, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = "rgba(100,116,139,0.2)";
  ctx.lineWidth = 1;
  ctx.stroke();

  const isSpoke = (from: string, to: string) =>
    from.startsWith("c") || to.startsWith("c");

  // --- bordures des routes (casing)
  ctx.lineCap = "round";
  for (const e of g.edges) {
    if (e.ring) continue; // l'anneau est dessiné comme un vrai cercle
    const a = g.junctions[e.from];
    const b = g.junctions[e.to];
    if (!a || !b) continue;
    const [ax, ay] = P(a[0], a[1]);
    const [bx, by] = P(b[0], b[1]);
    const wM = isSpoke(e.from, e.to) ? M_RING + 2 : M_STREET;
    ctx.strokeStyle = COL.roadCase;
    ctx.lineWidth = wM * scale + 3;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }
  // --- revêtement
  for (const e of g.edges) {
    if (e.ring) continue;
    const a = g.junctions[e.from];
    const b = g.junctions[e.to];
    if (!a || !b) continue;
    const [ax, ay] = P(a[0], a[1]);
    const [bx, by] = P(b[0], b[1]);
    const spoke = isSpoke(e.from, e.to);
    ctx.strokeStyle = spoke ? COL.major : COL.street;
    ctx.lineWidth = (spoke ? M_RING + 2 : M_STREET) * scale;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }
  // --- lignes de rive sur les boulevards radiaux
  ctx.strokeStyle = COL.edgeLine;
  ctx.lineWidth = 0.8;
  for (const e of g.edges) {
    if (e.ring || !isSpoke(e.from, e.to)) continue;
    const a = g.junctions[e.from];
    const b = g.junctions[e.to];
    if (!a || !b) continue;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const off = (M_RING + 2) / 2 - 1.2; // décalage latéral en mètres
    for (const sgn of [-1, 1]) {
      const [ax, ay] = P(a[0] + nx * off * sgn, a[1] + ny * off * sgn);
      const [bx, by] = P(b[0] + nx * off * sgn, b[1] + ny * off * sgn);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }
  }
  // --- marquage axial : double ligne sur les boulevards, pointillé ailleurs
  const seen = new Set<string>();
  for (const e of g.edges) {
    if (e.ring) continue;
    const key = [e.from, e.to].sort().join("~");
    if (seen.has(key)) continue;
    seen.add(key);
    const a = g.junctions[e.from];
    const b = g.junctions[e.to];
    if (!a || !b) continue;
    const [ax, ay] = P(a[0], a[1]);
    const [bx, by] = P(b[0], b[1]);
    if (isSpoke(e.from, e.to)) {
      // double ligne continue
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy) || 1;
      const nx = (-dy / len) * 1.1;
      const ny = (dx / len) * 1.1;
      ctx.strokeStyle = COL.laneDouble;
      ctx.lineWidth = 0.9;
      for (const sgn of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(ax + nx * sgn, ay + ny * sgn);
        ctx.lineTo(bx + nx * sgn, by + ny * sgn);
        ctx.stroke();
      }
    } else {
      ctx.setLineDash([5, 6]);
      ctx.strokeStyle = COL.laneDash;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // --- passages piétons aux carrefours intérieurs de la grille
  for (let i = 1; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) {
      if (i === 2 && j === 2) continue; // le rond-point a ses propres passages
      junctionCrosswalks(ctx, P, i * 100, j * 100);
    }
  }

  // --- lampadaires aux carrefours intérieurs
  for (let i = 1; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) {
      if (i === 2 && j === 2) continue;
      junctionLamps(ctx, P, i * 100, j * 100);
    }
  }

  // --- rond-point : anneau + terre-plein + sens giratoire + cédez le passage
  ctx.strokeStyle = COL.roadCase;
  ctx.lineWidth = M_RING * scale + 3;
  ctx.beginPath();
  ctx.arc(rcx, rcy, 26 * scale, 0, TAU);
  ctx.stroke();
  ctx.strokeStyle = COL.major;
  ctx.lineWidth = M_RING * scale;
  ctx.beginPath();
  ctx.arc(rcx, rcy, 26 * scale, 0, TAU);
  ctx.stroke();

  // terre-plein central arboré
  const islandR = (26 - M_RING / 2) * scale;
  ctx.fillStyle = COL.park;
  ctx.beginPath();
  ctx.arc(rcx, rcy, islandR, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = COL.parkEdge;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  for (let k = 0; k < 5; k++) {
    const ang = (k / 5) * TAU + 0.5;
    const tx = rcx + Math.cos(ang) * islandR * 0.55;
    const ty = rcy + Math.sin(ang) * islandR * 0.55;
    const r = 2 * scale;
    ctx.fillStyle = COL.tree;
    ctx.beginPath();
    ctx.arc(tx, ty, r, 0, TAU);
    ctx.fill();
    ctx.fillStyle = COL.treeHi;
    ctx.beginPath();
    ctx.arc(tx - r * 0.28, ty - r * 0.28, r * 0.55, 0, TAU);
    ctx.fill();
  }

  // chevrons de sens giratoire (sens réel des voies de l'anneau)
  const chevron = (ang: number) => {
    const a = P(200 + 26 * Math.cos(ang), 200 + 26 * Math.sin(ang));
    const b = P(
      200 + 26 * Math.cos(ang + 0.45),
      200 + 26 * Math.sin(ang + 0.45),
    );
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const px = a[0] + ux * len * 0.5;
    const py = a[1] + uy * len * 0.5;
    ctx.strokeStyle = "rgba(100,116,139,0.5)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(px - ux * 3 - uy * 2.4, py - uy * 3 + ux * 2.4);
    ctx.lineTo(px, py);
    ctx.lineTo(px - ux * 3 + uy * 2.4, py - uy * 3 - ux * 2.4);
    ctx.stroke();
  };
  for (const ang of [Math.PI / 2, Math.PI / 2 + 1.57, Math.PI / 2 + 3.14, Math.PI / 2 + 4.71])
    chevron(ang);

  // passages piétons + triangles « cédez le passage » aux 4 entrées
  const zebra = (ex: number, ey: number, axis: "h" | "v", dir: 1 | -1) => {
    ctx.strokeStyle = COL.zebra;
    ctx.lineWidth = 1.3 * scale;
    for (let k = 0; k < 5; k++) {
      const o = dir * (4 + k * 2.4);
      const [ax, ay] =
        axis === "h" ? P(ex + o, ey - 5.5) : P(ex - 5.5, ey + o);
      const [bx, by] =
        axis === "h" ? P(ex + o, ey + 5.5) : P(ex + 5.5, ey + o);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }
  };
  const yieldTri = (ex: number, ey: number, ux: number, uy: number) => {
    // triangle pointé vers l'anneau (marquage « cédez le passage »)
    const [tx, ty] = P(ex + ux * 7.5, ey + uy * 7.5);
    const [lx, ly] = P(ex + ux * 4.6 - uy * 2.2, ey + uy * 4.6 + ux * 2.2);
    const [rx, ry] = P(ex + ux * 4.6 + uy * 2.2, ey + uy * 4.6 - ux * 2.2);
    ctx.strokeStyle = "rgba(100,116,139,0.5)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(lx, ly);
    ctx.lineTo(rx, ry);
    ctx.closePath();
    ctx.stroke();
  };
  zebra(226, 200, "h", 1); // entrée est
  zebra(174, 200, "h", -1); // entrée ouest
  zebra(200, 226, "v", 1); // entrée nord
  zebra(200, 174, "v", -1); // entrée sud
  yieldTri(229, 200, -1, 0);
  yieldTri(171, 200, 1, 0);
  yieldTri(200, 229, 0, -1);
  yieldTri(200, 171, 0, 1);

  // --- frontière entre zones Fog (méridienne centrale, interrompue au rond-point)
  if (!compact) {
    ctx.strokeStyle = "rgba(100,116,139,0.45)";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([6, 7]);
    for (const [y0, y1] of [
      [0, 160],
      [240, 400],
    ] as [number, number][]) {
      const a = P(200, y0);
      const b = P(200, y1);
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    // libellés de zone (bord sud, au milieu des îlots pour éviter les rues)
    const zw = P(50, 24);
    const ze = P(350, 24);
    mapLabel(ctx, zw[0], zw[1], "ZONE FOG OUEST", 10, "rgba(180,120,10,0.9)", 0, true);
    mapLabel(ctx, ze[0], ze[1], "ZONE FOG EST", 10, "rgba(3,105,161,0.9)", 0, true);
  }

  return { c, w, h, geom: g, compact };
}

// ------------------------------------------------------------- composant

/** Carrosseries « normales » : légères variations autour du blanc. */
const WHITES = ["#e8edf6", "#dbe3ee", "#cfd9e8", "#e2e6ef"];

export function CityMap({
  geometry,
  frames,
  compact = false,
}: {
  geometry: NetworkGeometry | null;
  /** Toutes les frames du flux (les événements en milieu de paquet ws sont
   *  pris en compte) ; null = affichage figé (simulation arrêtée). */
  frames: SimFrame[] | null;
  compact?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const segsRef = useRef<Seg[]>([]);
  const rsuMapRef = useRef(
    new Map<number, { node: number; x: number; y: number; fog: number }>(),
  );
  const processedRef = useRef(0);
  const interpRef = useRef<Interp | null>(null);
  const headingRef = useRef(new Map<string, number>()); // cap mesuré
  const smoothRef = useRef(new Map<string, number>()); // cap affiché (lissé)
  const trafficRef = useRef<Map<string, number>>(new Map());
  const staticRef = useRef<StaticLayer | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef(0);
  const mouseRef = useRef({ x: 0, y: 0, in: false });
  const stRef = useRef({
    notified: new Set<string>(),
    notifiedAt: new Map<string, number>(), // instant de réception de l'alerte (halo temporaire)
    crashed: new Set<string>(),
    accident: null as AccidentState | null,
    pulses: [] as Pulse[],
  });

  // géométrie dérivée (segments + index RSU)
  useEffect(() => {
    segsRef.current = geometry ? buildSegs(geometry) : [];
    rsuMapRef.current = new Map(
      (geometry?.rsu ?? []).map((r) => [r.node, r]),
    );
  }, [geometry]);

  // --- ingestion des frames : événements de TOUTES les nouvelles frames,
  //     positions interpolées depuis la dernière
  useEffect(() => {
    const st = stRef.current;
    if (!frames) return; // simulation arrêtée : on fige l'affichage
    if (frames.length < processedRef.current) {
      // nouvelle run : remise à zéro complète
      st.notified.clear();
      st.notifiedAt.clear();
      st.crashed.clear();
      st.accident = null;
      st.pulses = [];
      processedRef.current = 0;
      interpRef.current = null;
      headingRef.current.clear();
      smoothRef.current.clear();
      trafficRef.current.clear();
    }
    const from = processedRef.current;
    const now = performance.now();

    for (let i = from; i < frames.length; i++) {
      const f = frames[i];
      if (f.accident) {
        st.accident = {
          x: f.accident.x,
          y: f.accident.y,
          t0: now,
          source: f.accident.source,
          gateway: f.accident.gateway_rsu,
          radius: f.accident.radius_m,
        };
        if (f.accident.source) st.crashed.add(f.accident.source);
        st.pulses.push({ x: f.accident.x, y: f.accident.y, t0: now, kind: "accident" });
      }
      if (f.notified?.length && f.vehicles) {
        const pos = new Map(f.vehicles.map((v) => [v.id, v]));
        for (const [id] of f.notified) {
          st.notified.add(id);
          st.notifiedAt.set(id, now);
          const v = pos.get(id);
          if (v) st.pulses.push({ x: v.x, y: v.y, t0: now, kind: "notified" });
        }
      }
    }

    const last = frames[frames.length - 1];
    if (last?.vehicles) {
      const prev = interpRef.current;
      const next = new Map(last.vehicles.map((v) => [v.id, v]));
      let interval = prev?.interval ?? 90;
      if (prev)
        interval = Math.min(500, Math.max(16, interval * 0.7 + (now - prev.t0) * 0.3));
      interpRef.current = { t0: now, interval, prev: prev?.next ?? new Map(), next };
      // cap des positions réelles pour les prochaines ondes
      trafficRef.current = assignTraffic(last.vehicles, segsRef.current);
      // orientations : delta entre la frame précédente et la courante
      const heads = headingRef.current;
      for (const [id, v] of next) {
        const p = prev?.next.get(id);
        if (p) {
          const dx = v.x - p.x;
          const dy = v.y - p.y;
          if (dx * dx + dy * dy > 0.09)
            heads.set(id, Math.atan2(-dy, dx)); // écran : y vers le bas
        }
      }
    }
    processedRef.current = frames.length;
  }, [frames]);

  // --- pointeur : info-bulles au survol
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onMove = (ev: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      mouseRef.current = { x: ev.clientX - r.left, y: ev.clientY - r.top, in: true };
    };
    const onLeave = () => {
      mouseRef.current = { x: 0, y: 0, in: false };
    };
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    return () => {
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  // --- boucle de rendu
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !geometry) return;
    const ctx = canvas.getContext("2d")!;

    const render = () => {
      rafRef.current = requestAnimationFrame(render);
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (!w || !h) return;

      if (
        canvas.width !== Math.round(w * dpr) ||
        canvas.height !== Math.round(h * dpr)
      ) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const now = performance.now();
      const dt = Math.min(64, now - (lastTimeRef.current || now));
      lastTimeRef.current = now;

      // plan statique (reconstruit seulement si la taille change)
      const stat = staticRef.current;
      if (!stat || stat.w !== w || stat.h !== h || stat.geom !== geometry || stat.compact !== compact) {
        staticRef.current = buildStatic(geometry, w, h, dpr, compact);
      }
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(staticRef.current!.c, 0, 0, w, h);

      const { S, scale } = makeTransform(geometry, w, h, compact);
      const st = stRef.current;
      const interp = interpRef.current;
      const font = (px: number, bold = false) =>
        `${bold ? "bold " : ""}${px}px system-ui, -apple-system, sans-serif`;

      // --- état du trafic par segment (plan de circulation)
      const traf = trafficRef.current;
      if (traf.size) {
        ctx.lineCap = "round";
        for (const s of segsRef.current) {
          const ratio = traf.get(s.key);
          if (ratio === undefined) continue;
          const [ax, ay] = S(s.a[0], s.a[1]);
          const [bx, by] = S(s.b[0], s.b[1]);
          const color = ratio >= 0.66 ? "#31c26f" : ratio >= 0.33 ? "#f0a83c" : "#e5484d";
          ctx.strokeStyle = color;
          ctx.lineWidth = (s.ring ? M_RING : M_STREET) * scale * 0.55;
          ctx.globalAlpha = 0.85;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }

      // --- positions interpolées, cap lissé et charge par RSU
      type VDraw = {
        id: string;
        sx: number;
        sy: number;
        v: VehiclePoint;
        heading: number;
        crashed: boolean;
        notified: boolean;
        van: boolean;
        body: string;
      };
      const cars: VDraw[] = [];
      const rsuLoad = new Map<number, number>();
      if (interp) {
        const a = Math.min((now - interp.t0) / Math.max(interp.interval, 30), 1.2);
        for (const [id, v] of interp.next) {
          const p = interp.prev.get(id);
          const x = p ? p.x + (v.x - p.x) * a : v.x;
          const y = p ? p.y + (v.y - p.y) * a : v.y;
          const target = headingRef.current.get(id);
          let cur = smoothRef.current.get(id) ?? target ?? 0;
          if (target !== undefined) {
            let d = target - cur;
            while (d > Math.PI) d -= TAU;
            while (d < -Math.PI) d += TAU;
            cur += d * Math.min(1, dt / 110);
            smoothRef.current.set(id, cur);
          }
          if (v.rsu != null) rsuLoad.set(v.rsu, (rsuLoad.get(v.rsu) ?? 0) + 1);
          const crashed = st.crashed.has(id);
          const notified = st.notified.has(id);
          const hash = hashId(id);
          const van = hash % 8 === 0; // utilitaires un peu plus longs
          let body = WHITES[hash % WHITES.length];
          if (crashed) body = "#f0524f";
          else if (notified) body = "#fbbf24";
          else if (van) body = v.speed < 0.5 ? "#6f7d95" : "#b9c4d6";
          else if (v.speed < 0.5) body = "#8494ac";
          const [sx, sy] = S(x, y);
          cars.push({ id, sx, sy, v, heading: cur, crashed, notified, van, body });
        }
      }

      // --- rattachements véhicule -> RSU (fil discret)
      if (!compact) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(100,116,139,0.16)";
        for (const c of cars) {
          if (c.v.rsu == null) continue;
          const rsu = rsuMapRef.current.get(c.v.rsu);
          if (!rsu) continue;
          const [rx, ry] = S(rsu.x, rsu.y);
          ctx.beginPath();
          ctx.moveTo(c.sx, c.sy);
          ctx.lineTo(rx, ry);
          ctx.stroke();
        }
      }

      // --- (plus de cônes de phares : la carte est en mode jour)

      // --- véhicules (orientés, interpolés, phares / feux stop / warnings)
      for (const c of cars) {
        const L = c.van ? (compact ? 8.6 : 11.2) : compact ? 7 : 9.6;
        const W = c.van ? (compact ? 4.1 : 5.4) : compact ? 3.4 : 4.8;

        // halo temporaire : accidenté (permanent) / alerté (6 s après réception,
        // pour ne pas noyer la carte quand toute une zone est alertée)
        if (c.crashed || c.notified) {
          const fresh = c.notified && now - (st.notifiedAt.get(c.id) ?? 0) < 6000;
          if (c.crashed || fresh) {
            const breathe = 0.5 + 0.5 * Math.sin((now - (c.crashed ? st.accident?.t0 ?? now : now)) / 380);
            ctx.strokeStyle = c.crashed
              ? `rgba(220,38,38,${0.35 + 0.25 * breathe})`
              : `rgba(217,119,6,${0.35 + 0.25 * breathe})`;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(c.sx, c.sy, c.crashed ? 9 : 7.5, 0, TAU);
            ctx.stroke();
          }
        }

        // traînée de vitesse
        if (!compact && !c.crashed && c.v.speed >= 6) {
          const tl = Math.min(16, 3 + c.v.speed * 0.5);
          const hx = Math.cos(c.heading);
          const hy = Math.sin(c.heading);
          ctx.strokeStyle = `rgba(100,116,139,${Math.min(0.35, 0.15 + c.v.speed / 80)})`;
          ctx.lineWidth = 2;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(c.sx - hx * (L / 2 + 1), c.sy - hy * (L / 2 + 1));
          ctx.lineTo(c.sx - hx * (L / 2 + tl), c.sy - hy * (L / 2 + tl));
          ctx.stroke();
        }

        ctx.save();
        ctx.translate(c.sx, c.sy);
        ctx.rotate(c.heading);
        // ombre portée
        ctx.fillStyle = "rgba(51,65,85,0.3)";
        rr(ctx, -L / 2 + 0.7, -W / 2 + 1, L, W, 1.8);
        ctx.fill();
        // carrosserie
        ctx.fillStyle = c.body;
        rr(ctx, -L / 2, -W / 2, L, W, c.van ? 1.4 : 1.8);
        ctx.fill();
        ctx.strokeStyle = "rgba(5,9,18,0.95)";
        ctx.lineWidth = 1;
        ctx.stroke();
        // vitres : pare-brise + lunette arrière
        ctx.fillStyle = "rgba(13,20,34,0.55)";
        rr(ctx, L * 0.1, -W / 2 + 0.7, L * 0.22, W - 1.4, 0.9);
        ctx.fill();
        rr(ctx, -L * 0.34, -W / 2 + 0.8, L * 0.16, W - 1.6, 0.9);
        ctx.fill();
        // toit
        ctx.fillStyle = "rgba(226,232,240,0.2)";
        rr(ctx, -L * 0.16, -W / 2 + 0.8, L * 0.24, W - 1.6, 1);
        ctx.fill();
        // éclairage
        const blink = c.crashed && now % 700 < 380; // warnings
        if (c.crashed) {
          ctx.fillStyle = blink ? "rgba(255,176,64,0.98)" : "rgba(255,90,90,0.85)";
        } else if (c.v.speed >= 0.5) {
          ctx.fillStyle = "rgba(255,241,196,0.95)";
        } else {
          ctx.fillStyle = "rgba(255,80,80,0.95)";
        }
        if (c.v.speed >= 0.5 || c.crashed) {
          // phares avant
          ctx.fillRect(L / 2 - 1.3, -W / 2 + 0.5, 1.1, 0.9);
          ctx.fillRect(L / 2 - 1.3, W / 2 - 1.4, 1.1, 0.9);
        }
        if (c.v.speed < 0.5 || c.crashed) {
          // feux stop
          ctx.fillStyle = blink ? "rgba(255,176,64,0.98)" : "rgba(255,80,80,0.95)";
          ctx.fillRect(-L / 2 + 0.2, -W / 2 + 0.5, 1.0, 0.9);
          ctx.fillRect(-L / 2 + 0.2, W / 2 - 1.4, 1.0, 0.9);
        }
        ctx.restore();
      }

      // --- RSU : pastille verte, halo du Fog, balayage radar
      for (const r of geometry.rsu) {
        const [x, y] = S(r.x, r.y);
        const R = compact ? 5 : 7;
        const fogCol = r.fog === 1 ? "245,158,11" : "56,189,248";
        const grad = ctx.createRadialGradient(x, y, 0, x, y, R * 2.1);
        grad.addColorStop(0, `rgba(${fogCol},0.14)`);
        grad.addColorStop(1, `rgba(${fogCol},0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, R * 2.1, 0, TAU);
        ctx.fill();
        // balayage radar
        const ang = ((now / 1400 + r.node * 1.37) % 1) * TAU;
        ctx.strokeStyle = `rgba(${fogCol},0.4)`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(x, y, R * 0.95, ang, ang + 0.9);
        ctx.stroke();
        // cœur
        ctx.fillStyle = "#22c55e";
        ctx.beginPath();
        ctx.arc(x, y, compact ? 2.4 : 3, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = `rgba(${fogCol},0.9)`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(x, y, compact ? 3.6 : 4.4, 0, TAU);
        ctx.stroke();
      }

      // --- serveurs Fog (baies de serveurs)
      for (const fog of geometry.fog) {
        const [x, y] = S(fog.x, fog.y);
        const s = compact ? 4.5 : 6;
        const col = fog.node === 1 ? "245,158,11" : "56,189,248";
        const glow = ctx.createRadialGradient(x, y, 0, x, y, s * 2.6);
        glow.addColorStop(0, `rgba(${col},0.2)`);
        glow.addColorStop(1, `rgba(${col},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(x, y, s * 2.6, 0, TAU);
        ctx.fill();
        // baie : châssis + tiroirs + LED
        ctx.fillStyle = "#0d1526";
        rr(ctx, x - s, y - s, s * 2, s * 2, 2.2);
        ctx.fill();
        ctx.strokeStyle = `rgba(${col},0.95)`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.strokeStyle = `rgba(${col},0.55)`;
        ctx.lineWidth = 0.9;
        for (let k = 1; k <= 3; k++) {
          const yy = y - s + (k * s * 2) / 4;
          ctx.beginPath();
          ctx.moveTo(x - s * 0.6, yy);
          ctx.lineTo(x + s * 0.6, yy);
          ctx.stroke();
        }
        if ((now / 700 + fog.node) % 1 < 0.55) {
          ctx.fillStyle = "#4ade80";
          ctx.beginPath();
          ctx.arc(x + s * 0.55, y - s * 0.55, 1, 0, TAU);
          ctx.fill();
        }
        if (!compact) {
          ctx.font = font(7.5, true);
          ctx.textAlign = "center";
          ctx.fillStyle = `rgba(${col},0.9)`;
          ctx.fillText(`FOG ${fog.node}`, x, y + s + 8);
        }
      }

      // --- zone d'alerte V2X de l'accident (rayon de diffusion)
      if (st.accident && !compact) {
        const [x, y] = S(st.accident.x, st.accident.y);
        const r = Math.min(st.accident.radius, 380) * scale;
        // voile rouge très léger à l'intérieur de la zone
        ctx.fillStyle = "rgba(239,68,68,0.045)";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = "rgba(239,68,68,0.5)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([7, 7]);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.stroke();
        ctx.setLineDash([]);
        const ly = y - r - 6;
        if (ly > 16) {
          ctx.font = font(8.5, true);
          ctx.textAlign = "center";
          ctx.fillStyle = "rgba(153,27,27,0.9)";
          ctx.fillText(`zone d'alerte — ${st.accident.radius} m`, x, ly);
        }
      }

      // --- ondes d'alerte V2X (propagation de la notification)
      st.pulses = st.pulses.filter((p) => now - p.t0 < 1400);
      for (const p of st.pulses) {
        const [x, y] = S(p.x, p.y);
        const age = (now - p.t0) / 1400;
        const col = p.kind === "accident" ? "239,68,68" : "251,191,36";
        const r = 4 + age * (compact ? 26 : 38);
        ctx.strokeStyle = `rgba(${col},${(1 - age) * 0.85})`;
        ctx.lineWidth = 2.5 * (1 - age) + 0.5;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = `rgba(${col},${(1 - age) * 0.35})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(x, y, r * 0.6, 0, TAU);
        ctx.stroke();
      }

      // --- accident physique (croix + halo rouge persistant)
      if (st.accident) {
        const [x, y] = S(st.accident.x, st.accident.y);
        const age = (now - st.accident.t0) / 1000;
        const breathe = 0.5 + 0.5 * Math.sin(age * 4);
        ctx.fillStyle = `rgba(239,68,68,${0.14 + 0.12 * breathe})`;
        ctx.beginPath();
        ctx.arc(x, y, (compact ? 15 : 21) + 5 * breathe, 0, TAU);
        ctx.fill();
        // point d'ancrage + croix
        ctx.strokeStyle = "rgba(254,226,226,0.9)";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(x, y, compact ? 10 : 13, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 2.6;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(x - 6.5, y - 6.5);
        ctx.lineTo(x + 6.5, y + 6.5);
        ctx.moveTo(x + 6.5, y - 6.5);
        ctx.lineTo(x - 6.5, y + 6.5);
        ctx.stroke();
      }

      // --- boussole
      const cxp = 24;
      const cyp = 26;
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.beginPath();
      ctx.arc(cxp, cyp, 12.5, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "rgba(148,163,184,0.5)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.strokeStyle = "rgba(148,163,184,0.5)";
      for (let k = 0; k < 8; k++) {
        const an = (k / 8) * TAU;
        const r0 = k % 2 === 0 ? 9 : 10.4;
        ctx.beginPath();
        ctx.moveTo(cxp + Math.cos(an) * r0, cyp + Math.sin(an) * r0);
        ctx.lineTo(cxp + Math.cos(an) * 11.4, cyp + Math.sin(an) * 11.4);
        ctx.stroke();
      }
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.moveTo(cxp, cyp - 8);
      ctx.lineTo(cxp - 2.8, cyp + 1);
      ctx.lineTo(cxp + 2.8, cyp + 1);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#94a3b8";
      ctx.beginPath();
      ctx.moveTo(cxp, cyp + 8);
      ctx.lineTo(cxp - 2.8, cyp - 1);
      ctx.lineTo(cxp + 2.8, cyp - 1);
      ctx.closePath();
      ctx.fill();
      ctx.font = font(8, true);
      ctx.textAlign = "center";
      ctx.fillStyle = "#475569";
      ctx.fillText("N", cxp, cyp - 15);

      // --- échelle segmentée (100 m)
      const barM = 100;
      const barPx = barM * scale;
      const segN = 4;
      const segW = barPx / segN;
      const blX = 16;
      const blY = h - 22;
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      rr(ctx, blX - 7, blY - 13, barPx + 46, 25, 6);
      ctx.fill();
      ctx.strokeStyle = "rgba(148,163,184,0.45)";
      ctx.lineWidth = 1;
      ctx.stroke();
      for (let k = 0; k < segN; k++) {
        if (k % 2 === 0) {
          ctx.fillStyle = "rgba(71,85,105,0.85)";
          ctx.fillRect(blX + k * segW, blY - 2, segW, 3.2);
        } else {
          ctx.strokeStyle = "rgba(71,85,105,0.65)";
          ctx.lineWidth = 0.8;
          ctx.strokeRect(blX + k * segW + 0.4, blY - 1.6, segW - 0.8, 2.4);
        }
      }
      ctx.strokeStyle = "rgba(71,85,105,0.8)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(blX, blY - 5);
      ctx.lineTo(blX, blY + 3);
      ctx.moveTo(blX + barPx, blY - 5);
      ctx.lineTo(blX + barPx, blY + 3);
      ctx.stroke();
      ctx.font = font(9);
      ctx.textAlign = "left";
      ctx.fillStyle = "#475569";
      ctx.fillText(`${barM} m`, blX + barPx + 7, blY + 3);

      // --- légende trafic (titre + segments, comme la légende d'en-tête)
      if (!compact) {
        const items: [string, string][] = [
          ["#31c26f", "fluide"],
          ["#f0a83c", "ralenti"],
          ["#e5484d", "bloqué"],
        ];
        ctx.font = font(9, true);
        const title = "Trafic";
        const titleW = ctx.measureText(title).width;
        ctx.font = font(9);
        let lw = 9 + titleW + 9;
        for (const [, label] of items) lw += ctx.measureText(label).width + 24;
        lw += 2;
        const lx = w - lw - 12;
        const ly = h - 30;
        ctx.fillStyle = "rgba(255,255,255,0.88)";
        rr(ctx, lx, ly, lw, 20, 6);
        ctx.fill();
        ctx.strokeStyle = "rgba(148,163,184,0.45)";
        ctx.lineWidth = 1;
        ctx.stroke();
        let ox = lx + 9;
        ctx.font = font(9, true);
        ctx.textAlign = "left";
        ctx.fillStyle = "#64748b";
        ctx.fillText(title, ox, ly + 13);
        ox += titleW + 9;
        ctx.font = font(9);
        for (const [color, label] of items) {
          ctx.strokeStyle = color;
          ctx.lineWidth = 3.4;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(ox, ly + 10);
          ctx.lineTo(ox + 10, ly + 10);
          ctx.stroke();
          ctx.fillStyle = "#475569";
          ctx.textAlign = "left";
          ctx.fillText(label, ox + 15, ly + 13);
          ox += 15 + ctx.measureText(label).width + 9;
        }
      }

      // --- marqueur Cloud (nuage dessiné, halo pulsant)
      const clx = w - 30;
      const cly = 26;
      const breatheC = 0.5 + 0.5 * Math.sin(now / 900);
      const cg = ctx.createRadialGradient(clx, cly, 2, clx, cly, 16);
      cg.addColorStop(0, `rgba(239,68,68,${0.16 + 0.08 * breatheC})`);
      cg.addColorStop(1, "rgba(239,68,68,0)");
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(clx, cly, 16, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.arc(clx - 6.5, cly + 2, 5, 0, TAU);
      ctx.arc(clx, cly - 3, 6.4, 0, TAU);
      ctx.arc(clx + 6.5, cly + 2, 5, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "rgba(254,226,226,0.7)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(clx, cly - 3, 6.4, 0, TAU);
      ctx.stroke();
      ctx.font = font(9, true);
      ctx.textAlign = "right";
      ctx.fillStyle = "#b91c1c";
      ctx.fillText("CLOUD", clx - 13, cly + 3);

      // --- attribution
      ctx.font = font(8);
      ctx.textAlign = "center";
      ctx.fillStyle = "rgba(100,116,139,0.6)";
      ctx.fillText("Ville SUMO · 400 m × 400 m · 25 carrefours", w / 2, h - 8);

      // --- survol : mise en évidence + info-bulle
      const mouse = mouseRef.current;
      let hover: {
        kind: "vehicle" | "rsu" | "fog" | "accident";
        id?: string;
        node?: number;
        x: number;
        y: number;
      } | null = null;
      if (mouse.in) {
        let bestD = 121; // 11 px de rayon
        for (const c of cars) {
          const d = (c.sx - mouse.x) ** 2 + (c.sy - mouse.y) ** 2;
          if (d < bestD) {
            bestD = d;
            hover = { kind: "vehicle", id: c.id, x: c.sx, y: c.sy };
          }
        }
        if (!hover) {
          for (const r of geometry.rsu) {
            const [x, y] = S(r.x, r.y);
            if (Math.hypot(x - mouse.x, y - mouse.y) < 9) {
              hover = { kind: "rsu", node: r.node, x, y };
              break;
            }
          }
        }
        if (!hover) {
          for (const f of geometry.fog) {
            const [x, y] = S(f.x, f.y);
            if (Math.hypot(x - mouse.x, y - mouse.y) < 11) {
              hover = { kind: "fog", node: f.node, x, y };
              break;
            }
          }
        }
        if (!hover && st.accident) {
          const [x, y] = S(st.accident.x, st.accident.y);
          if (Math.hypot(x - mouse.x, y - mouse.y) < 12) {
            hover = { kind: "accident", x, y };
          }
        }
      }
      canvas.style.cursor = hover ? "pointer" : "default";
      if (hover) {
        ctx.strokeStyle = "rgba(226,232,240,0.9)";
        ctx.lineWidth = 1.3;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(hover.x, hover.y, hover.kind === "fog" ? 11 : 9, 0, TAU);
        ctx.stroke();
        ctx.setLineDash([]);

        let title = "";
        const rows: [string, string][] = [];
        if (hover.kind === "vehicle" && interp) {
          const v = interp.next.get(hover.id!);
          title = hover.id!;
          if (v) {
            const state = st.crashed.has(hover.id!)
              ? "accidentée"
              : st.notified.has(hover.id!)
                ? "alertée (V2X)"
                : v.speed < 0.5
                  ? "à l'arrêt"
                  : v.speed < 4
                    ? "ralentie"
                    : "en circulation";
            rows.push(["Vitesse", `${(v.speed * 3.6).toFixed(0)} km/h`]);
            rows.push(["RSU", v.rsu != null ? `n°${v.rsu}` : "—"]);
            rows.push(["État", state]);
          }
        } else if (hover.kind === "rsu") {
          const r = rsuMapRef.current.get(hover.node!);
          if (r) {
            title = `RSU n°${r.node}`;
            rows.push(["Rattaché au", `Fog ${r.fog}`]);
            rows.push(["Charge", `${rsuLoad.get(r.node) ?? 0} véhicule(s)`]);
          }
        } else if (hover.kind === "fog") {
          const zone = hover.node === 1 ? "Ouest" : "Est";
          title = `Serveur Fog ${hover.node}`;
          const nRsu = geometry.rsu.filter((r) => r.fog === hover.node).length;
          const nVeh = [...rsuLoad.entries()]
            .filter(([node]) => rsuMapRef.current.get(node)?.fog === hover.node)
            .reduce((a, [, c]) => a + c, 0);
          rows.push(["Zone", zone]);
          rows.push(["RSU", String(nRsu)]);
          rows.push(["Véhicules", String(nVeh)]);
        } else {
          title = "Accident V2X";
          if (st.accident) {
            rows.push(["Véhicule", st.accident.source]);
            rows.push(["RSU passerelle", `n°${st.accident.gateway}`]);
            rows.push(["Rayon d'alerte", `${st.accident.radius} m`]);
          }
        }

        if (title) {
          ctx.font = font(10, true);
          let boxW = ctx.measureText(title).width + 20;
          ctx.font = font(9.5);
          for (const [k, val] of rows) {
            const tw = ctx.measureText(`${k} : ${val}`).width + 20;
            if (tw > boxW) boxW = tw;
          }
          const boxH = 14 + rows.length * 13 + 8;
          let bx = hover.x + 14;
          let by = hover.y - 10;
          if (bx + boxW > w - 6) bx = hover.x - boxW - 14;
          if (by + boxH > h - 6) by = h - boxH - 6;
          if (by < 6) by = 6;
          ctx.shadowColor = "rgba(15,23,42,0.18)";
          ctx.shadowBlur = 8;
          ctx.shadowOffsetY = 2;
          ctx.fillStyle = "rgba(255,255,255,0.98)";
          rr(ctx, bx, by, boxW, boxH, 6);
          ctx.fill();
          ctx.shadowColor = "transparent";
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
          ctx.strokeStyle = "rgba(148,163,184,0.6)";
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.font = font(10, true);
          ctx.textAlign = "left";
          ctx.fillStyle = "#0f172a";
          ctx.fillText(title, bx + 10, by + 15);
          ctx.font = font(9.5);
          rows.forEach(([k, val], i) => {
            ctx.fillStyle = "#64748b";
            ctx.fillText(`${k} :`, bx + 10, by + 30 + i * 13);
            ctx.fillStyle = "#334155";
            ctx.fillText(val, bx + 10 + ctx.measureText(`${k} : `).width, by + 30 + i * 13);
          });
        }
      }
    };

    rafRef.current = requestAnimationFrame(render);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [geometry, compact]);

  return (
    <canvas
      ref={canvasRef}
      className="h-full w-full rounded-lg"
      style={{ minHeight: 320 }}
    />
  );
}


