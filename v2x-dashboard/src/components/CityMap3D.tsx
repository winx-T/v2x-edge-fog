"use client";
/**
 * Jumeau numérique 3D de la ville (Three.js, scène de JOUR claire) pour la grille
 * SUMO 5 x 5 + rond-point central.
 *
 * Principes (identiques au plan 2D CityMap) :
 *  - la géométrie est calée sur les coordonnées SUMO réelles (via /api/meta) :
 *    rues, rond-point, RSU, Fog, zones — rien de décoratif côté données ;
 *  - les véhicules sont interpolés entre deux frames du flux WebSocket
 *    (rejeu ou co-simulation live), orientés par delta de position ;
 *  - les événements réels sont visualisés : accident (balise + zone d'alerte),
 *    notifications V2X (ondes + véhicules ambrés), trafic par segment
 *    (vert/ambre/rouge), chemin de la requête selon l'architecture
 *    (véhicule -> RSU -> Fog/Cloud), couverture RSU au survol ;
 *  - interaction : orbite / zoom / panoramique, vues enregistrées, survol
 *    (info-bulles véhicule / RSU / Fog / Cloud / accident), clic (sélection
 *    et suivi d'un véhicule).
 *
 * Ambiance « journée ensoleillée » (thème clair, aligné sur le reste du
 * tableau de bord) : ciel bleu clair, soleil directionnel avec ombres douces
 * (PCF), façades claires aux vitres bleutées, rues d'asphalte sombre (repère
 * visuel du 2D conservé) aux marquages dorés, végétation fraîche.
 *
 * La ville (bâtiments, arbres, lampadaires) est générée de façon
 * déterministe (PRNG semé, mêmes graines que le plan 2D pour les blocs) ;
 * l'instanciation garde le rendu fluide sur graphics intégrés.
 */
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { LucideIcon } from "lucide-react";
import { Box, Orbit, ArrowDown } from "lucide-react";
import type { NetworkGeometry, SimFrame, VehiclePoint } from "@/lib/types";

// ------------------------------------------------------------------ mesure

const TAU = Math.PI * 2;
const M_STREET = 14; // largeur d'une rue de grille (m)
const M_SPOKE = 13; // largeur d'un boulevard radial (m)
const M_RING = 11; // largeur de l'anneau du rond-point (m)
const R_RING = 26; // rayon de l'anneau (m)
const PARKS = new Set(["0,3", "3,0"]); // cellules-parcs (i,j)
const MAX_CARS = 520;
const CITY = 200; // demi-emprise : la ville fait 400 m x 400 m, centrée en (0,0)

/** Palette jour — ciel et brouillard clair. */
const SKY = 0xd7e8f7;

/** PRNG déterministe (mulberry32) — mêmes graines que le plan 2D. */
function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** SUMO (x, y) -> three (x, y_hauteur, z) ; la ville est centrée sur l'origine. */
const tx = (x: number) => x - CITY;
const tz = (y: number) => y - CITY;

/** Teinte uniformément tous les sommets d'une géométrie (pour la fusion). */
function paintGeometry(g: THREE.BufferGeometry, r: number, g2: number, b: number) {
  const n = g.attributes.position.count;
  const colors = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) {
    colors[k * 3] = r;
    colors[k * 3 + 1] = g2;
    colors[k * 3 + 2] = b;
  }
  g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return g;
}

// ------------------------------------------------------------------ types

interface Seg {
  key: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  ring: boolean;
  spoke: boolean;
  lim: number;
}

interface TooltipData {
  title: string;
  rows: [string, string][];
}

type HoverKind = "vehicle" | "rsu" | "fog" | "cloud" | "accident";

interface Engine {
  ingest: (frames: SimFrame[] | null) => void;
  setView: (v: "orbit" | "top" | "iso") => void;
  setFollow: (id: string | null) => void;
  dispose: () => void;
}

interface EngineHooks {
  onTooltip: (d: TooltipData | null) => void;
  onSelect: (id: string | null) => void;
  onFollow: (id: string | null) => void;
}

// ------------------------------------------------------------------ rendu 3D

function createEngine(
  host: HTMLDivElement,
  geo: NetworkGeometry,
  hooks: EngineHooks,
): Engine {
  // ---- objets Three de base ------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(host.clientWidth || 640, host.clientHeight || 640, false);
  renderer.domElement.style.display = "block";
  renderer.domElement.style.touchAction = "none";
  // ombres douces + rendu « photo » légèrement contrasté, adapté au plein jour
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.18;
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(SKY);
  scene.fog = new THREE.Fog(SKY, 1000, 2300);

  const camera = new THREE.PerspectiveCamera(
    46, (host.clientWidth || 1) / (host.clientHeight || 1), 1, 4000,
  );
  camera.position.set(150, 185, -330);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 35);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI / 2 - 0.03;
  controls.minDistance = 40;
  controls.maxDistance = 1400;
  controls.update();

  // éclairage diurne : ciel + soleil (ombres) + contre-jour bleuté doux
  scene.add(new THREE.HemisphereLight(0xeef6ff, 0xd8d2c4, 0.95));
  const sun = new THREE.DirectionalLight(0xfff2df, 1.28);
  sun.position.set(300, 430, -230);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -460;
  sun.shadow.camera.right = 460;
  sun.shadow.camera.top = 460;
  sun.shadow.camera.bottom = -460;
  sun.shadow.camera.near = 60;
  sun.shadow.camera.far = 1500;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.7;
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xcbdcff, 0.32);
  fill.position.set(-240, 180, 280);
  scene.add(fill);

  const disposables: { dispose(): void }[] = [];
  const track = <T extends { dispose(): void }>(x: T): T => {
    disposables.push(x);
    return x;
  };
  const allMats: THREE.Material[] = [];
  const mat = <T extends THREE.Material>(x: T): T => {
    allMats.push(x);
    return x;
  };

  // ---- sol : campagne verte + dalle urbaine claire ---------------------------
  const terrain = new THREE.Mesh(
    track(new THREE.PlaneGeometry(2600, 2600)),
    mat(new THREE.MeshLambertMaterial({ color: 0xb8cf9e })),
  );
  terrain.rotation.x = -Math.PI / 2;
  terrain.position.y = -0.06;
  terrain.receiveShadow = true;
  scene.add(terrain);
  const platform = new THREE.Mesh(
    track(new THREE.BoxGeometry(432, 0.12, 432)),
    mat(new THREE.MeshLambertMaterial({ color: 0xd2d6dc })),
  );
  platform.position.y = -0.02;
  platform.receiveShadow = true;
  scene.add(platform);

  // ---- texture façades (vitres bleutées de jour) -----------------------------
  function facadeTexture(): THREE.Texture {
    const S = 128;
    const cells = 4;
    const cw = S / cells;
    const rng = mulberry32(4242);
    const face = document.createElement("canvas");
    face.width = face.height = S;
    const gf = face.getContext("2d")!;
    gf.fillStyle = "#efece5"; // mur clair
    gf.fillRect(0, 0, S, S);
    const GLASS = ["#8ca6c0", "#9db4ca", "#7d99b6", "#a8bcd2"];
    for (let i = 0; i < cells; i++) {
      for (let j = 0; j < cells; j++) {
        const x = i * cw + cw * 0.24;
        const y = j * cw + cw * 0.22;
        const w = cw * 0.52;
        const h = cw * 0.5;
        gf.fillStyle = "#f9f8f4"; // encadrement
        gf.fillRect(x - 1.5, y - 1.5, w + 3, h + 3);
        // vitre bleutée, parfois claire (reflet de ciel)
        gf.fillStyle = rng() < 0.3 ? "#b9cddd" : GLASS[(rng() * GLASS.length) | 0];
        gf.fillRect(x, y, w, h);
        // léger reflet en haut de vitre
        gf.fillStyle = "rgba(255,255,255,0.30)";
        gf.fillRect(x, y, w, h * 0.32);
      }
    }
    const map = new THREE.CanvasTexture(face);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    return track(map);
  }
  const facadeMap = facadeTexture();

  /** Étiquette flottante (pastille claire + texte coloré). */
  function makeLabel(text: string, color: string, height = 8): THREE.Sprite {
    const fs = 64;
    const pad = 34;
    const c = document.createElement("canvas");
    let g = c.getContext("2d")!;
    g.font = `bold ${fs}px system-ui, -apple-system, sans-serif`;
    const w = Math.ceil(g.measureText(text).width) + pad * 2;
    c.width = w;
    c.height = fs + pad * 1.7;
    g = c.getContext("2d")!;
    const r = 22;
    g.shadowColor = "rgba(15,23,42,0.22)";
    g.shadowBlur = 10;
    g.shadowOffsetY = 3;
    g.fillStyle = "rgba(255,255,255,0.95)";
    g.beginPath();
    g.moveTo(r, 0);
    g.arcTo(w, 0, w, c.height, r);
    g.arcTo(w, c.height, 0, c.height, r);
    g.arcTo(0, c.height, 0, 0, r);
    g.arcTo(0, 0, w, 0, r);
    g.closePath();
    g.fill();
    g.shadowColor = "transparent";
    g.strokeStyle = "rgba(71,85,105,0.38)";
    g.lineWidth = 3;
    g.stroke();
    g.font = `bold ${fs}px system-ui, -apple-system, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = color;
    g.fillText(text, w / 2, c.height / 2 + 4);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const m = new THREE.SpriteMaterial({ map: track(tex), transparent: true, depthWrite: false, depthTest: false });
    const spr = new THREE.Sprite(mat(m));
    spr.renderOrder = 999; // toujours au-dessus de la géométrie (lecture garantie)
    spr.scale.set((height * w) / c.height, height, 1);
    return spr;
  }

  // ---- ville statique -------------------------------------------------------

  // îlots (trottoirs surélevés + parcs). Les 4 îlots centraux sont chanfreinés
  // au coin qui regarde le rond-point : l'anneau ne doit passer sous aucun
  // trottoir (équivalent 3D de l'écrêtage circulaire du plan 2D).
  const CHAMFER = 26; // côté du chanfrein d'angle (m)
  const blockGeos: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const s = 88;
      const x0 = i * 100 + 6;
      const z0 = j * 100 + 6;
      const push = (bx: number, bz: number, bw: number, bh: number) => {
        if (bw <= 0.5 || bh <= 0.5) return;
        const g = new THREE.BoxGeometry(bw, 0.32, bh);
        g.translate(tx(bx + bw / 2), 0.16, tz(bz + bh / 2));
        blockGeos.push(g);
      };
      const central = (i === 1 || i === 2) && (j === 1 || j === 2);
      if (central) {
        // bande z hors coupe + deux bouts dans la bande z de la coupe
        const cz0 = j < 2 ? z0 + s - CHAMFER : z0;
        const cz1 = j < 2 ? z0 + s : z0 + CHAMFER;
        const cx0 = i < 2 ? x0 + s - CHAMFER : x0;
        const cx1 = i < 2 ? x0 + s : x0 + CHAMFER;
        push(x0, z0, s, cz0 - z0);
        push(x0, cz1, s, z0 + s - cz1);
        push(x0, cz0, cx0 - x0, CHAMFER);
        push(cx1, cz0, x0 + s - cx1, CHAMFER);
      } else {
        push(x0, z0, s, s);
      }
    }
  }
  const blockMesh = new THREE.Mesh(
    track(mergeGeometries(blockGeos)!),
    mat(new THREE.MeshLambertMaterial({ color: 0xc7ccd3 })),
  );
  blockMesh.receiveShadow = true;
  blockGeos.forEach((g) => g.dispose());
  scene.add(blockMesh);

  // bâtiments : mêmes blocs et mêmes PRNG que le plan 2D (l'ordre de
  // consommation des tirages décoratifs du canvas 2D n'est pas reproduit —
  // seules l'empreinte au sol et les hauteurs sont déterministes ici).
  // Étages supplémentaires près du centre -> silhouette « centre-ville ».
  const WALLS = [0xece8df, 0xe2ddd3, 0xe7e3d9, 0xddd8cd];
  const wallGeos: THREE.BufferGeometry[] = [];
  const roofGeos: THREE.BufferGeometry[] = [];
  const roofTopGeos: THREE.BufferGeometry[] = [];
  const treePts: [number, number, number][] = [];
  // lots réservés : dalle des serveurs Fog + chanfreins des îlots centraux
  // (aucun bâtiment ne doit chevaucher le rond-point ou un serveur Fog) —
  // même règle au plan 2D, tirages PRNG inchangés (exclusion en toute fin de
  // boucle, après consommation de tous les tirages du bâtiment)
  const lots: { x0: number; x1: number; z0: number; z1: number }[] = geo.fog.map(
    (f) => ({ x0: f.x - 9.5, x1: f.x + 9.5, z0: f.y - 9.5, z1: f.y + 9.5 }),
  );
  for (const ci of [1, 2]) {
    for (const cj of [1, 2]) {
      const x0 = ci * 100 + 6;
      const z0 = cj * 100 + 6;
      lots.push({
        x0: ci < 2 ? x0 + 88 - CHAMFER : x0,
        x1: ci < 2 ? x0 + 88 : x0 + CHAMFER,
        z0: cj < 2 ? z0 + 88 - CHAMFER : z0,
        z1: cj < 2 ? z0 + 88 : z0 + CHAMFER,
      });
    }
  }
  for (let ci = 0; ci < 4; ci++) {
    for (let cj = 0; cj < 4; cj++) {
      if (PARKS.has(`${ci},${cj}`)) continue;
      const rng = mulberry32(ci * 977 + cj * 131 + 7);
      const x0 = ci * 100 + 6;
      const z0 = cj * 100 + 6;
      const inset = 5;
      const zx = x0 + inset;
      const zz = z0 + inset;
      const zs = 88 - 2 * inset;
      const rows = 2 + (rng() < 0.6 ? 1 : 0);
      const cols = 2 + (rng() < 0.55 ? 1 : 0);
      const gap = 3.2;
      const cw = zs / cols;
      const ch = zs / rows;
      for (let r = 0; r < rows; r++) {
        for (let q = 0; q < cols; q++) {
          if (rng() < 0.12) continue;
          const mx = rng() * 2.2;
          const my = rng() * 2.2;
          const bx = zx + q * cw + gap / 2 + mx * 0.5;
          const bz = zz + r * ch + gap / 2 + my * 0.5;
          const bw = cw - gap - mx;
          const bh = ch - gap - my;
          if (bw < 6 || bh < 6) continue;
          const floors = 1 + ((rng() * 4) | 0);
          const dCenter = Math.hypot(bx + bw / 2 - 200, bz + bh / 2 - 200);
          const bonus = dCenter < 90 ? 3 : dCenter < 150 ? 1 : 0;
          const height = 3.4 * (floors + bonus) + 0.9 + rng() * 0.8;
          const wall = new THREE.BoxGeometry(bw, height, bh);
          // UV : répète la texture de façade selon la taille
          const uv = wall.attributes.uv as THREE.BufferAttribute;
          const ruX = Math.max(1, Math.round(bh / 9));
          const ruZ = Math.max(1, Math.round(bw / 9));
          const rv = Math.max(1, Math.round(height / 13.6));
          for (let f = 0; f < 6; f++) {
            const horiz = f < 2 ? ruX : ruZ; // faces ±x -> profondeur, autres -> largeur
            for (let v = 0; v < 4; v++) {
              const idx = f * 4 + v;
              uv.setXY(idx, uv.getX(idx) * horiz, uv.getY(idx) * rv);
            }
          }
          // couleur de façade (attribut sommet)
          const col = new THREE.Color(WALLS[(rng() * WALLS.length) | 0]);
          paintGeometry(wall, col.r, col.g, col.b);
          // le mur pose sa BASE sur le trottoir (centre = base + demi-hauteur)
          wall.translate(tx(bx + bw / 2), 0.32 + height / 2, tz(bz + bh / 2));
          // dalle de toit posée à même le sommet du mur (bandeau débordant)
          const roof = new THREE.BoxGeometry(bw + 0.5, 0.35, bh + 0.5);
          roof.translate(tx(bx + bw / 2), 0.32 + height + 0.175, tz(bz + bh / 2));
          // édicule de toit (gaine technique / clim) pour les immeubles hauts
          let ac: THREE.BufferGeometry | null = null;
          if (floors + bonus >= 3 && rng() < 0.55) {
            ac = new THREE.BoxGeometry(2.2, 1.1, 2.2);
            ac.translate(
              tx(bx + bw / 2 + (rng() - 0.5) * (bw - 4)),
              0.32 + height + 0.35 + 0.55,
              tz(bz + bh / 2 + (rng() - 0.5) * (bh - 4)),
            );
          }
          // exclusion de dernière seconde (l'ordre des tirages aléatoires reste
          // identique à celui du plan 2D) : lots Fog et chanfreins dégagés
          const inLot = lots.some(
            (l) => bx < l.x1 && bx + bw > l.x0 && bz < l.z1 && bz + bh > l.z0,
          );
          if (!inLot) {
            wallGeos.push(wall);
            roofGeos.push(roof);
            if (ac) roofTopGeos.push(ac);
          }
        }
      }
    }
  }
  const wallMesh = new THREE.Mesh(
    track(mergeGeometries(wallGeos)!),
    mat(
      new THREE.MeshLambertMaterial({
        vertexColors: true,
        map: facadeMap,
      }),
    ),
  );
  wallMesh.castShadow = true;
  wallMesh.receiveShadow = true;
  wallGeos.forEach((g) => g.dispose());
  scene.add(wallMesh);
  const roofMesh = new THREE.Mesh(
    track(mergeGeometries(roofGeos)!),
    mat(new THREE.MeshLambertMaterial({ color: 0xb8bec6 })),
  );
  roofMesh.castShadow = true;
  roofGeos.forEach((g) => g.dispose());
  scene.add(roofMesh);
  if (roofTopGeos.length) {
    const acMesh = new THREE.Mesh(
      track(mergeGeometries(roofTopGeos)!),
      mat(new THREE.MeshLambertMaterial({ color: 0xa6adb5 })),
    );
    acMesh.castShadow = true;
    roofTopGeos.forEach((g) => g.dispose());
    scene.add(acMesh);
  }

  // parcs : pelouse, étang, arbres (treePts est déclaré avec les
  // bâtiments — les arbres portent leur altitude de base)
  for (const cell of PARKS) {
    const [ci, cj] = cell.split(",").map(Number);
    const x0 = ci * 100 + 6;
    const z0 = cj * 100 + 6;
    const s = 88;
    const lawn = new THREE.Mesh(
      track(new THREE.BoxGeometry(s - 4, 0.36, s - 4)),
      mat(new THREE.MeshLambertMaterial({ color: 0x7fc068 })),
    );
    lawn.position.set(tx(x0 + s / 2), 0.18, tz(z0 + s / 2));
    lawn.receiveShadow = true;
    scene.add(lawn);
    const rng = mulberry32(ci * 313 + cj * 57 + 29);
    const n = 9 + ((rng() * 4) | 0);
    for (let k = 0; k < n; k++) {
      const px = x0 + 9 + rng() * (s - 18);
      const pz = z0 + 9 + rng() * (s - 18);
      if (cell === "0,3" && Math.hypot(px - (x0 + s * 0.6), pz - (z0 + s * 0.38)) < 15) continue;
      treePts.push([px, pz, 0.32]);
    }
  }
  // étang du parc nord-ouest (cellule 0,3)
  const pond = new THREE.Mesh(
    track(new THREE.CircleGeometry(11, 28)),
    mat(new THREE.MeshLambertMaterial({ color: 0x9fcbe8 })),
  );
  pond.rotation.x = -Math.PI / 2;
  pond.position.set(tx(6 + 88 * 0.6), 0.39, tz(306 + 88 * 0.38));
  scene.add(pond);

  // ---- routes ----------------------------------------------------------------

  const junctions = geo.junctions;
  const isSpoke = (e: { from: string; to: string }) =>
    e.from.startsWith("c") || e.to.startsWith("c");

  // asphalte sombre (repère du plan 2D conservé), boulevards un cran plus clairs
  const asphaltMat = mat(new THREE.MeshLambertMaterial({ color: 0x34383f }));
  const majorMat = mat(new THREE.MeshLambertMaterial({ color: 0x3b4048 }));

  const roadGeos: THREE.BufferGeometry[] = [];
  const majorGeos: THREE.BufferGeometry[] = [];
  const patchGeos: THREE.BufferGeometry[] = [];

  /** Chaussée droite entre deux points SUMO (coupe aux carrefours). */
  function streetBox(
    ax: number, ay: number, bx: number, by: number,
    width: number, trimA: number, trimB: number, sink: THREE.BufferGeometry[],
  ) {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) - trimA - trimB;
    if (len <= 0.5) return;
    const cx = (ax + (dx * trimA) / Math.hypot(dx, dy) + bx - (dx * trimB) / Math.hypot(dx, dy)) / 2;
    const cz = (ay + (dy * trimA) / Math.hypot(dx, dy) + by - (dy * trimB) / Math.hypot(dx, dy)) / 2;
    const g = new THREE.BoxGeometry(width, 0.1, len + 0.3);
    g.rotateY(Math.atan2(dx, dy));
    g.translate(tx(cx), 0.05, tz(cz));
    sink.push(g);
  }

  const seen = new Set<string>();
  const segs: Seg[] = [];
  for (const e of geo.edges) {
    const key = [e.from, e.to].sort().join("~");
    if (seen.has(key)) continue;
    seen.add(key);
    const a = junctions[e.from];
    const b = junctions[e.to];
    if (!a || !b) continue;
    const lim = e.ring ? 8.33 : 11.11;
    segs.push({ key, ax: tx(a[0]), az: tz(a[1]), bx: tx(b[0]), bz: tz(b[1]), ring: !!e.ring, spoke: isSpoke(e), lim });
    if (e.ring) continue;
    if (isSpoke(e)) {
      // côté rond-point : on s'arrête au bord extérieur de l'anneau (31,5 m
      // du centre) ; côté grille : la place de carrefour recouvre l'extrémité
      const trimA = e.from.startsWith("c") ? 5.5 : 6.5;
      const trimB = e.to.startsWith("c") ? 5.5 : 6.5;
      streetBox(a[0], a[1], b[0], b[1], M_SPOKE, trimA, trimB, majorGeos);
    } else {
      streetBox(a[0], a[1], b[0], b[1], M_STREET, 7, 7, roadGeos);
    }
  }
  // tapis d'asphalte aux carrefours (les entrées du rond-point ont leur
  // propre chaussée annulaire — plus de carrés qui mordent sur l'îlot)
  const used = new Set<string>();
  for (const e of geo.edges) {
    used.add(e.from);
    used.add(e.to);
  }
  for (const id of used) {
    const j = junctions[id];
    if (!j || id.startsWith("c")) continue;
    const w = M_STREET + 0.4;
    const g = new THREE.BoxGeometry(w, 0.09, w);
    g.translate(tx(j[0]), 0.045, tz(j[1]));
    patchGeos.push(g);
  }
  const addMesh = (geos: THREE.BufferGeometry[], material: THREE.Material, shadow = false) => {
    const merged = track(mergeGeometries(geos)!);
    geos.forEach((g) => g.dispose());
    const m = new THREE.Mesh(merged, material);
    m.receiveShadow = true;
    m.castShadow = shadow;
    scene.add(m);
    return m;
  };
  addMesh(roadGeos, asphaltMat);
  addMesh(majorGeos, majorMat);
  addMesh(patchGeos, asphaltMat);

  // rond-point : chaussée annulaire au même niveau que les rues — les îlots
  // centraux chanfreinés n'empiètent plus sur l'anneau, plus besoin de tablier
  const R_IN = R_RING - M_RING / 2; // 20,5 m — bord intérieur de l'anneau
  const R_OUT = R_RING + M_RING / 2; // 31,5 m — bord extérieur
  {
    // chaussée annulaire — asphalte un cran plus sombre que les boulevards
    const roadway = new THREE.Mesh(
      track(new THREE.RingGeometry(R_IN, R_OUT, 96)),
      mat(new THREE.MeshLambertMaterial({ color: 0x33373e })),
    );
    roadway.rotation.x = -Math.PI / 2;
    roadway.position.y = 0.1;
    roadway.receiveShadow = true;
    scene.add(roadway);
    // ligne de rive blanche au bord extérieur de l'anneau
    const rim = new THREE.Mesh(
      track(new THREE.RingGeometry(R_OUT - 0.8, R_OUT - 0.35, 96)),
      mat(new THREE.MeshBasicMaterial({ color: 0xf1f4f7 })),
    );
    rim.rotation.x = -Math.PI / 2;
    rim.position.y = 0.12;
    scene.add(rim);
    // pointillés de voie blancs sur l'anneau
    const dashRing: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 36; k++) {
      const ang = (k / 36) * TAU + 0.1;
      const g = new THREE.BoxGeometry(0.55, 0.06, 3.2);
      g.rotateY(Math.atan2(Math.cos(ang), -Math.sin(ang)));
      g.translate(Math.sin(ang) * R_RING, 0.125, Math.cos(ang) * R_RING);
      dashRing.push(g);
    }
    addMesh(dashRing, mat(new THREE.MeshBasicMaterial({ color: 0xffffff })));
  }
  // îlot central : bordure béton visible + pelouse + léger tertre engazonné
  const kerb = new THREE.Mesh(
    track(new THREE.CylinderGeometry(R_IN, R_IN, 1.0, 96)),
    mat(new THREE.MeshLambertMaterial({ color: 0xc2c8d0 })),
  );
  kerb.position.y = 0.55;
  kerb.castShadow = true;
  kerb.receiveShadow = true;
  scene.add(kerb);
  const island = new THREE.Mesh(
    track(new THREE.CylinderGeometry(R_IN - 0.8, R_IN - 0.8, 0.62, 96)),
    mat(new THREE.MeshLambertMaterial({ color: 0x76b661 })),
  );
  island.position.y = 0.6;
  island.receiveShadow = true;
  scene.add(island);
  const mound = new THREE.Mesh(
    track(new THREE.CylinderGeometry(7.5, 10.5, 1.4, 32)),
    mat(new THREE.MeshLambertMaterial({ color: 0x6cad5a })),
  );
  mound.position.y = 1.6;
  mound.castShadow = true;
  scene.add(mound);
  for (let k = 0; k < 5; k++) {
    const ang = (k / 5) * TAU + 0.5;
    treePts.push([200 + Math.cos(ang) * (R_IN - M_RING / 2) * 0.55, 200 + Math.sin(ang) * (R_IN - M_RING / 2) * 0.55, 0.92]);
  }

  // marquages : pointillés axiaux dorés + doubles lignes sur les boulevards
  const dashGeos: THREE.BufferGeometry[] = [];
  const lineGeos: THREE.BufferGeometry[] = [];
  for (const e of geo.edges) {
    if (e.ring || e.from >= e.to) continue; // chaque sens ne doit être dessiné qu'une fois
    const a = junctions[e.from];
    const b = junctions[e.to];
    if (!a || !b) continue;
    if (isSpoke(e)) {
      for (const off of [-1.1, 1.1]) {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = (-dy / len) * off;
        const nz = (dx / len) * off;
        const g = new THREE.BoxGeometry(0.34, 0.08, len - 15);
        g.rotateY(Math.atan2(dx, dy));
        g.translate(tx((a[0] + b[0]) / 2 + nx), 0.1, tz((a[1] + b[1]) / 2 + nz));
        lineGeos.push(g);
      }
    } else {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uz = dy / len;
      for (let d = 8; d < len - 8; d += 5.4) {
        const g = new THREE.BoxGeometry(0.32, 0.08, 2.6);
        g.rotateY(Math.atan2(dx, dy));
        g.translate(tx(a[0] + ux * d), 0.1, tz(a[1] + uz * d));
        dashGeos.push(g);
      }
    }
  }
  const markMat = mat(new THREE.MeshBasicMaterial({ color: 0xdcae54 }));
  addMesh(dashGeos, markMat);
  addMesh(lineGeos, markMat);

  // passages piétons (carrefours intérieurs + entrées du rond-point)
  const zebraGeos: THREE.BufferGeometry[] = [];
  const zebra = (cx: number, cz: number, axis: "x" | "z", halfW: number) => {
    for (let k = 0; k < 5; k++) {
      const o = (k - 2) * 2.4;
      const g = new THREE.BoxGeometry(axis === "x" ? 0.6 : halfW * 2, 0.06, axis === "x" ? halfW * 2 : 0.6);
      if (axis === "x") g.translate(tx(cx + o), 0.1, tz(cz));
      else g.translate(tx(cx), 0.1, tz(cz + o));
      zebraGeos.push(g);
    }
  };
  for (let i = 1; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) {
      if (i === 2 && j === 2) continue;
      const jx = i * 100;
      const jz = j * 100;
      const off = M_STREET / 2 + 5;
      zebra(jx + off, jz, "z", 5.5);
      zebra(jx - off, jz, "z", 5.5);
      zebra(jx, jz + off, "x", 5.5);
      zebra(jx, jz - off, "x", 5.5);
    }
  }
  // passages piétons aux entrées du rond-point : posés sur les boulevards,
  // à l'extérieur de l'anneau (rayon 38 m)
  for (const [ex, ez] of [[238, 200], [162, 200], [200, 238], [200, 162]] as [number, number][]) {
    zebra(ex, ez, ex === 200 ? "x" : "z", 5.2);
  }
  addMesh(zebraGeos, mat(new THREE.MeshBasicMaterial({ color: 0xf1f4f7, transparent: true, opacity: 0.8 })));

  // lampadaires (poteaux discrets de jour, sans halo)
  const lampPts: [number, number][] = [];
  for (let i = 1; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) {
      if (i === 2 && j === 2) continue;
      for (const dx of [-7, 7]) for (const dz of [-7, 7]) lampPts.push([i * 100 + dx, j * 100 + dz]);
    }
  }
  {
    const poleG = track(new THREE.CylinderGeometry(0.14, 0.2, 6, 6));
    poleG.translate(0, 3, 0);
    const poleM = mat(new THREE.MeshLambertMaterial({ color: 0x99a0a9 }));
    const headG = track(new THREE.BoxGeometry(0.9, 0.28, 0.5));
    headG.translate(0, 6.0, 0.3);
    const headM = mat(new THREE.MeshLambertMaterial({ color: 0xcfd5dc }));
    const poles = new THREE.InstancedMesh(poleG, poleM, lampPts.length);
    const heads = new THREE.InstancedMesh(headG, headM, lampPts.length);
    poles.castShadow = heads.castShadow = true;
    const m4 = new THREE.Matrix4();
    lampPts.forEach(([x, y], k) => {
      m4.makeTranslation(tx(x), 0.1, tz(y));
      poles.setMatrixAt(k, m4);
      heads.setMatrixAt(k, m4);
    });
    scene.add(poles, heads);
  }

  // arbres (troncs + houppiers instanciés, verts variés)
  {
    const trunkG = track(new THREE.CylinderGeometry(0.32, 0.45, 2.4, 6));
    trunkG.translate(0, 1.2, 0);
    const crownG = track(new THREE.SphereGeometry(2.4, 8, 6));
    crownG.translate(0, 4, 0);
    const trunkM = mat(new THREE.MeshLambertMaterial({ color: 0x8a6a4f }));
    const crownM = mat(new THREE.MeshLambertMaterial({ color: 0xffffff }));
    const trunks = new THREE.InstancedMesh(trunkG, trunkM, treePts.length);
    const crowns = new THREE.InstancedMesh(crownG, crownM, treePts.length);
    trunks.castShadow = crowns.castShadow = true;
    const m4 = new THREE.Matrix4();
    const rng = mulberry32(777);
    const GREENS = [0x69a858, 0x7ab663, 0x8bc06e, 0x5f9e55];
    const col = new THREE.Color();
    treePts.forEach(([x, y, by], k) => {
      m4.makeTranslation(tx(x), by, tz(y));
      trunks.setMatrixAt(k, m4);
      const s = 0.75 + rng() * 0.55;
      m4.makeScale(s, s, s).setPosition(tx(x), by, tz(y));
      crowns.setMatrixAt(k, m4);
      crowns.setColorAt(k, col.setHex(GREENS[(rng() * GREENS.length) | 0]));
    });
    scene.add(trunks, crowns);
  }

  // ---- zones de couverture Fog ----------------------------------------------

  const zoneWest = new THREE.Mesh(
    track(new THREE.PlaneGeometry(200, 400)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0xd97706,
        transparent: true,
        opacity: 0.08,
        depthWrite: false,
      }),
    ),
  );
  zoneWest.rotation.x = -Math.PI / 2;
  zoneWest.position.set(-100, 0.03, 0);
  zoneWest.renderOrder = 1;
  scene.add(zoneWest);
  const zoneEast = zoneWest.clone();
  zoneEast.material = mat(
    new THREE.MeshBasicMaterial({
      color: 0x0284c7,
      transparent: true,
      opacity: 0.08,
      depthWrite: false,
    }),
  );
  zoneEast.position.set(100, 0.03, 0);
  zoneEast.renderOrder = 1;
  scene.add(zoneEast);
  {
    // frontière centrale interrompue au rond-point
    const boundaryGeos: THREE.BufferGeometry[] = [];
    for (const [y0, y1] of [[8, 160], [240, 392]] as [number, number][]) {
      for (let y = y0; y < y1; y += 6) {
        const b = new THREE.BoxGeometry(0.5, 0.06, 3);
        b.translate(0, 0.11, tz(y));
        boundaryGeos.push(b);
      }
    }
    const bm = mat(new THREE.MeshBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.55 }));
    addMesh(boundaryGeos, bm);
    const lW = makeLabel("ZONE FOG OUEST", "#b45309", 12);
    lW.position.set(-100, 16, 178);
    scene.add(lW);
    const lE = makeLabel("ZONE FOG EST", "#0369a1", 12);
    lE.position.set(100, 16, 178);
    scene.add(lE);
  }

  // ---- infrastructure : RSU, Fog, Cloud ---------------------------------------

  const rsuMap = new Map(geo.rsu.map((r) => [r.node, r]));
  const fogMap = new Map(geo.fog.map((f) => [f.node, f]));

  // RSU : mât + tête + balise verte + anneau au sol
  const beaconMat = mat(
    new THREE.MeshBasicMaterial({ color: 0x16a34a, transparent: true, opacity: 0.95 }),
  );
  const poleRsuMat = mat(new THREE.MeshLambertMaterial({ color: 0x8d99a8 }));
  const rsuHitMeshes: THREE.Mesh[] = [];
  const rsuGroups = new Map<number, THREE.Group>();
  for (const r of geo.rsu) {
    const grp = new THREE.Group();
    const pole = new THREE.Mesh(track(new THREE.CylinderGeometry(0.22, 0.3, 7.5, 6)), poleRsuMat);
    pole.position.y = 3.75;
    pole.castShadow = true;
    const head = new THREE.Mesh(track(new THREE.BoxGeometry(1.1, 0.8, 1.1)), poleRsuMat);
    head.position.y = 6.4;
    const beacon = new THREE.Mesh(track(new THREE.SphereGeometry(0.85, 10, 8)), beaconMat);
    beacon.position.y = 7.6;
    const ring = new THREE.Mesh(
      track(new THREE.RingGeometry(3.4, 4.4, 26)),
      mat(
        new THREE.MeshBasicMaterial({
          color: 0x22c55e,
          transparent: true,
          opacity: 0.5,
          depthWrite: false,
        }),
      ),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.13;
    const hit = new THREE.Mesh(
      track(new THREE.SphereGeometry(4.4, 8, 6)),
      mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })),
    );
    hit.position.y = 4;
    hit.userData.rsuNode = r.node;
    grp.add(pole, head, beacon, ring, hit);
    grp.position.set(tx(r.x), 0.1, tz(r.y));
    scene.add(grp);
    rsuHitMeshes.push(hit);
    rsuGroups.set(r.node, grp);
  }

  // serveurs Fog : petit datacenter de quartier — dalle béton, hall clair à
  // liseré coloré, débord de toit avec bandeau LED, annexe technique,
  // climatiseurs et mât-balise de zone ; posé sur un lot dégagé du plan
  for (const f of geo.fog) {
    const grp = new THREE.Group();
    const col = f.node === 1 ? 0xd97706 : 0x0ea5e9;
    const edgeMat = mat(
      new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.9 }),
    );
    // dalle béton
    const pad = new THREE.Mesh(
      track(new THREE.BoxGeometry(16, 0.3, 16)),
      mat(new THREE.MeshLambertMaterial({ color: 0xd3d7dd })),
    );
    pad.position.y = 0.15;
    pad.receiveShadow = true;
    grp.add(pad);
    // socle coloré (repère de zone lisible à toute échelle)
    const skirt = new THREE.Mesh(
      track(new THREE.BoxGeometry(10.6, 0.55, 8.6)),
      mat(new THREE.MeshBasicMaterial({ color: col })),
    );
    skirt.position.y = 0.9;
    grp.add(skirt);
    // hall serveur
    const hall = new THREE.Mesh(
      track(new THREE.BoxGeometry(10, 6, 8)),
      mat(new THREE.MeshLambertMaterial({ color: 0xf0f3f7 })),
    );
    hall.position.y = 3.3;
    hall.castShadow = true;
    hall.receiveShadow = true;
    grp.add(hall);
    const hallEdges = new THREE.LineSegments(
      track(new THREE.EdgesGeometry(hall.geometry)),
      edgeMat,
    );
    hallEdges.position.y = 3.3;
    grp.add(hallEdges);
    // débord de toit + bandeau LED juste dessous
    const roofSlab = new THREE.Mesh(
      track(new THREE.BoxGeometry(11, 0.45, 9)),
      mat(new THREE.MeshLambertMaterial({ color: 0xb7bec7 })),
    );
    roofSlab.position.y = 6.55;
    roofSlab.castShadow = true;
    grp.add(roofSlab);
    const led = new THREE.Mesh(
      track(new THREE.BoxGeometry(10.35, 0.3, 8.35)),
      mat(new THREE.MeshBasicMaterial({ color: col })),
    );
    led.position.y = 6.3;
    grp.add(led);
    // annexe technique (onduleurs / groupe froid)
    const annex = new THREE.Mesh(
      track(new THREE.BoxGeometry(4.4, 2.9, 3.4)),
      mat(new THREE.MeshLambertMaterial({ color: 0xe6eaef })),
    );
    annex.position.set(5.1, 1.75, 2.4);
    annex.castShadow = true;
    grp.add(annex);
    const annexEdges = new THREE.LineSegments(
      track(new THREE.EdgesGeometry(annex.geometry)),
      edgeMat,
    );
    annexEdges.position.copy(annex.position);
    grp.add(annexEdges);
    // climatiseurs sur le toit du hall
    for (const [ax, az] of [[-2.4, 1.4], [1.5, -1.4]] as [number, number][]) {
      const acU = new THREE.Mesh(
        track(new THREE.BoxGeometry(1.7, 0.9, 1.5)),
        mat(new THREE.MeshLambertMaterial({ color: 0xaab2bb })),
      );
      acU.position.set(ax, 7.25, az);
      acU.castShadow = true;
      grp.add(acU);
    }
    // mât + balise (repère de zone)
    const mast = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.12, 0.16, 10, 6)),
      poleRsuMat,
    );
    mast.position.set(-6.9, 5.3, -6.9);
    mast.castShadow = true;
    grp.add(mast);
    const tip = new THREE.Mesh(
      track(new THREE.SphereGeometry(0.42, 10, 8)),
      mat(new THREE.MeshBasicMaterial({ color: col })),
    );
    tip.position.set(-6.9, 10.6, -6.9);
    grp.add(tip);
    // anneau au sol autour de la dalle
    const ring = new THREE.Mesh(
      track(new THREE.RingGeometry(8.75, 9.35, 44)),
      mat(
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.45, depthWrite: false }),
      ),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.34;
    grp.add(ring);
    const label = makeLabel(`FOG ${f.node}`, f.node === 1 ? "#b45309" : "#0369a1", 11);
    label.position.y = 14;
    grp.add(label);
    grp.position.set(tx(f.x), 0.32, tz(f.y));
    scene.add(grp);
  }

  // Cloud : datacenter clair au nord de la ville + fibres depuis les Fog
  const CLOUD = new THREE.Vector3(0, 0, 420);
  {
    const grp = new THREE.Group();
    const base = new THREE.Mesh(
      track(new THREE.BoxGeometry(52, 2.4, 34)),
      mat(new THREE.MeshLambertMaterial({ color: 0xdfe3e9 })),
    );
    base.position.y = 1.2;
    base.receiveShadow = true;
    grp.add(base);
    const hallMat = mat(new THREE.MeshLambertMaterial({ color: 0xe6eaef }));
    const edgeMat = mat(new THREE.LineBasicMaterial({ color: 0xdc2626, transparent: true, opacity: 0.85 }));
    for (const [hx, hz, hw, hd] of [
      [-14, -6, 20, 12],
      [12, -6, 16, 12],
      [0, 8, 40, 8],
    ] as [number, number, number, number][]) {
      const hall = new THREE.Mesh(track(new THREE.BoxGeometry(hw, 9, hd)), hallMat);
      hall.position.set(hx, 6.9, hz);
      hall.castShadow = true;
      hall.receiveShadow = true;
      grp.add(hall);
      const edges = new THREE.LineSegments(track(new THREE.EdgesGeometry(hall.geometry)), edgeMat);
      edges.position.copy(hall.position);
      grp.add(edges);
    }
    const beacon = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.6, 0.6, 22, 8)),
      mat(
        new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.2,
          depthWrite: false,
        }),
      ),
    );
    beacon.position.y = 11;
    grp.add(beacon);
    const label = makeLabel("CLOUD", "#dc2626", 13);
    label.position.y = 24;
    grp.add(label);
    grp.position.copy(CLOUD);
    scene.add(grp);
  }
  for (const f of geo.fog) {
    const a = new THREE.Vector3(tx(f.x), 5, tz(f.y));
    const b = CLOUD.clone().setY(4);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const fiber = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.35, 0.35, len, 5)),
      mat(
        new THREE.MeshBasicMaterial({
          color: 0x94a3b8,
          transparent: true,
          opacity: 0.5,
          depthWrite: false,
        }),
      ),
    );
    fiber.position.copy(a).addScaledVector(dir, 0.5);
    fiber.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    scene.add(fiber);
  }

  // nord
  {
    const arrow = new THREE.Mesh(
      track(new THREE.ConeGeometry(3.4, 9, 4)),
      mat(new THREE.MeshBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.8 })),
    );
    arrow.rotation.x = Math.PI / 2;
    arrow.position.set(0, 1.6, 236);
    scene.add(arrow);
    const n = makeLabel("N", "#334155", 6);
    n.position.set(0, 10, 236);
    scene.add(n);
  }

  // ---- état du trafic par segment (bandes colorées) ---------------------------

  const trafficMat = new Map<string, THREE.MeshBasicMaterial[]>();
  const trafficMeshes = new Map<string, THREE.Mesh[]>();
  for (const s of segs) {
    const mats: THREE.MeshBasicMaterial[] = [];
    const meshes: THREE.Mesh[] = [];
    const mk = (width: number, len: number, cx: number, cz: number, ry: number) => {
      const m = mat(
        new THREE.MeshBasicMaterial({
          color: 0x31c26f,
          transparent: true,
          opacity: 0.75,
          depthWrite: false,
        }),
      );
      m.visible = false;
      const g = track(new THREE.PlaneGeometry(width, len));
      g.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(g, m);
      mesh.position.set(cx, 0.115, cz);
      mesh.rotation.y = ry;
      mesh.visible = false;
      mesh.renderOrder = 4;
      scene.add(mesh);
      mats.push(m);
      meshes.push(mesh);
    };
    if (s.ring) {
      const a1 = Math.atan2(s.az, s.ax);
      const a2 = Math.atan2(s.bz, s.bx);
      let span = a2 - a1;
      while (span < 0) span += TAU;
      const n = 4;
      for (let k = 0; k < n; k++) {
        const ang = a1 + (span * (k + 0.5)) / n;
        mk(M_RING * 0.55, (span / n) * R_RING, Math.sin(ang) * R_RING, Math.cos(ang) * R_RING, Math.atan2(Math.cos(ang), -Math.sin(ang)));
      }
    } else {
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const len = Math.hypot(dx, dz);
      const width = (s.spoke ? M_SPOKE : M_STREET) * 0.55;
      mk(width, len * 0.92, (s.ax + s.bx) / 2, (s.az + s.bz) / 2, Math.atan2(dx, dz));
    }
    trafficMat.set(s.key, mats);
    trafficMeshes.set(s.key, meshes);
  }

  // ---- véhicules --------------------------------------------------------------

  // géométrie multi-parties teintée par sommet : carrosserie blanche (reçoit
  // la couleur d'instance = peinture), habitacle vitré plus sombre, roues
  // noires, phares chauds à l'avant (+z) et feux rouges à l'arrière (-z).
  // Échelle volontairement « lisibilité » : ~2,8 m × 7 m une fois instancié.
  const carBody = new THREE.BoxGeometry(2.3, 0.9, 5.6);
  carBody.translate(0, 0.8, 0);
  paintGeometry(carBody, 1, 1, 1);
  const carCabin = new THREE.BoxGeometry(2.02, 0.8, 2.7);
  carCabin.translate(0, 1.63, -0.25);
  paintGeometry(carCabin, 0.34, 0.38, 0.45);
  const wheelGeos: THREE.BufferGeometry[] = [];
  for (const [wx, wz] of [[-1.05, 1.75], [1.05, 1.75], [-1.05, -1.75], [1.05, -1.75]]) {
    const w = new THREE.CylinderGeometry(0.46, 0.46, 0.4, 12);
    w.rotateZ(Math.PI / 2);
    w.translate(wx, 0.46, wz);
    paintGeometry(w, 0.16, 0.16, 0.16);
    wheelGeos.push(w);
  }
  const lightGeos: THREE.BufferGeometry[] = [];
  for (const lx of [-0.78, 0.78]) {
    const hl = new THREE.BoxGeometry(0.52, 0.2, 0.14);
    hl.translate(lx, 0.82, 2.75);
    paintGeometry(hl, 2.2, 2.1, 1.8);
    lightGeos.push(hl);
    const tl = new THREE.BoxGeometry(0.52, 0.2, 0.14);
    tl.translate(lx, 0.82, -2.75);
    paintGeometry(tl, 2.0, 0.3, 0.22);
    lightGeos.push(tl);
  }
  const carGeo = track(mergeGeometries([carBody, carCabin, ...wheelGeos, ...lightGeos])!);
  carBody.dispose();
  carCabin.dispose();
  wheelGeos.forEach((g) => g.dispose());
  lightGeos.forEach((g) => g.dispose());
  const carMat3 = mat(new THREE.MeshLambertMaterial({ vertexColors: true }));
  const cars = new THREE.InstancedMesh(carGeo, carMat3, MAX_CARS);
  cars.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  cars.count = 0;
  cars.frustumCulled = false;
  cars.castShadow = true;
  cars.receiveShadow = true;
  // IMPORTANT : sans ceci, la sphère englobante serait calculée au PREMIER
  // raycast (souvent avant l'arrivée des véhicules, count = 0 → sphère vide)
  // puis mise en cache pour toujours — le survol des voitures ne marcherait
  // jamais. On fixe une sphère couvrant la ville entière (400 m + marge).
  cars.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 330);
  scene.add(cars);

  // peintures de jour (l'attribut d'instance multiplie la teinte des sommets)
  const PAINTS = [0xf3f6f9, 0xd5dbe2, 0x474d55, 0xd24545, 0x3f6fc4, 0x9ba4ae, 0x4f8a68, 0xccc0a8, 0xb4523f, 0x5a6ea8];
  const C_CRASH = new THREE.Color(0xef4444);
  const C_NOTIF = new THREE.Color(0xf59e0b);
  const C_STOP = new THREE.Color(0x8d99a9);
  const C_VAN = new THREE.Color(0xe9edf2);
  const C_VANSTOP = new THREE.Color(0xa9b2be);
  const C_WHITE = new THREE.Color(1, 1, 1);
  const cTmp = new THREE.Color();

  // anneau de sélection
  const selRing = new THREE.Mesh(
    track(new THREE.RingGeometry(3.4, 4.1, 30)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0x0284c7,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      }),
    ),
  );
  selRing.rotation.x = -Math.PI / 2;
  selRing.renderOrder = 5;
  selRing.visible = false;
  scene.add(selRing);

  // ---- couverture RSU (au survol) --------------------------------------------

  const coverage = new THREE.Group();
  const covRing = new THREE.Mesh(
    track(new THREE.RingGeometry(59, 60, 56)),
    mat(
      new THREE.MeshBasicMaterial({ color: 0x16a34a, transparent: true, opacity: 0.6, depthWrite: false }),
    ),
  );
  covRing.rotation.x = -Math.PI / 2;
  covRing.renderOrder = 5;
  const covFill = new THREE.Mesh(
    track(new THREE.CircleGeometry(60, 48)),
    mat(
      new THREE.MeshBasicMaterial({ color: 0x16a34a, transparent: true, opacity: 0.05, depthWrite: false }),
    ),
  );
  covFill.rotation.x = -Math.PI / 2;
  covFill.renderOrder = 5;
  const covLineGeo = new THREE.BufferGeometry();
  covLineGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(600 * 3), 3));
  const covLines = new THREE.LineSegments(
    covLineGeo,
    mat(new THREE.LineBasicMaterial({ color: 0x16a34a, transparent: true, opacity: 0.45 })),
  );
  covLines.frustumCulled = false;
  const covFogGeo = new THREE.BufferGeometry();
  covFogGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
  const covFogLine = new THREE.Line(
    covFogGeo,
    mat(new THREE.LineBasicMaterial({ color: 0xd97706, transparent: true, opacity: 0.8 })),
  );
  covFogLine.frustumCulled = false;
  coverage.add(covRing, covFill, covLines, covFogLine);
  coverage.visible = false;
  scene.add(coverage);

  // ---- ondes d'alerte (pool) ---------------------------------------------------

  interface Pulse {
    mesh: THREE.Mesh;
    m: THREE.MeshBasicMaterial;
    t0: number;
    dur: number;
    maxR: number;
  }
  const pulsePool: Pulse[] = [];
  for (let i = 0; i < 40; i++) {
    const m = mat(
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    const mesh = new THREE.Mesh(track(new THREE.RingGeometry(1, 1.32, 40)), m);
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = 6;
    mesh.visible = false;
    scene.add(mesh);
    pulsePool.push({ mesh, m, t0: 0, dur: 1, maxR: 1 });
  }
  const spawnPulse = (x: number, z: number, color: number, maxR: number, dur = 1.5) => {
    const p = pulsePool.find((q) => !q.mesh.visible);
    if (!p) return;
    p.mesh.visible = true;
    p.mesh.position.set(x, 0.14, z);
    p.m.color.set(color);
    p.t0 = performance.now();
    p.dur = dur * 1000;
    p.maxR = maxR;
  };

  // ---- accident ------------------------------------------------------------------

  interface AccidentState {
    x: number;
    z: number;
    source: string;
    gateway: number;
    radius: number;
    t0: number;
  }
  const accidentGroup = new THREE.Group();
  const accDisc = new THREE.Mesh(
    track(new THREE.CircleGeometry(5, 24)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.3,
        depthWrite: false,
      }),
    ),
  );
  accDisc.rotation.x = -Math.PI / 2;
  accDisc.position.y = 0.13;
  accDisc.renderOrder = 6;
  const accBeam = new THREE.Mesh(
    track(new THREE.CylinderGeometry(0.55, 0.55, 64, 10, 1, true)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.15,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    ),
  );
  accBeam.position.y = 32;
  const accZone = new THREE.Mesh(
    track(new THREE.RingGeometry(0.96, 1, 90)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    ),
  );
  accZone.rotation.x = -Math.PI / 2;
  accZone.position.y = 0.13;
  accZone.renderOrder = 6;
  const accFill = new THREE.Mesh(
    track(new THREE.CircleGeometry(1, 64)),
    mat(
      new THREE.MeshBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.06,
        depthWrite: false,
      }),
    ),
  );
  accFill.rotation.x = -Math.PI / 2;
  accFill.position.y = 0.125;
  accFill.renderOrder = 6;
  accidentGroup.add(accDisc, accBeam, accZone, accFill);
  // marqueur d'origine : sphère rouge pulsante + étiquette flottante
  const accPin = new THREE.Mesh(
    track(new THREE.SphereGeometry(1.6, 12, 10)),
    mat(new THREE.MeshBasicMaterial({ color: 0xef4444 })),
  );
  accPin.position.y = 2.2;
  const accLabel = makeLabel("ACCIDENT V2X", "#dc2626", 10);
  accLabel.position.y = 40;
  accidentGroup.add(accPin, accLabel);
  accidentGroup.visible = false;
  scene.add(accidentGroup);

  // ---- paquets (chemin de la requête selon l'architecture) ------------------------

  interface Packet {
    mesh: THREE.Mesh;
    path: THREE.Vector3[];
    offset: number;
    speed: number;
  }
  const packetGroup = new THREE.Group();
  const packets: Packet[] = [];
  const packetMat = mat(
    new THREE.MeshBasicMaterial({
      color: 0xd97706,
    }),
  );
  for (let i = 0; i < 3; i++) {
    const mesh = new THREE.Mesh(track(new THREE.SphereGeometry(1.15, 10, 8)), packetMat);
    mesh.visible = false;
    packetGroup.add(mesh);
    packets.push({ mesh, path: [], offset: i / 3, speed: 0.42 });
  }
  packetGroup.visible = false;
  scene.add(packetGroup);

  // ------------------------------------------------------------------ dynamique

  interface Interp {
    t0: number;
    interval: number;
    prev: Map<string, VehiclePoint>;
    next: Map<string, VehiclePoint>;
  }
  let interp: Interp | null = null;
  const heading = new Map<string, number>(); // cap mesuré (three, atan2(dx, dz))
  const smooth = new Map<string, number>();
  const notified = new Set<string>();
  const notifiedAt = new Map<string, number>();
  const crashed = new Set<string>();
  let accident: AccidentState | null = null;
  let rsuLoad = new Map<number, number>();
  let lastConfig = "E_ADAPTIVE";
  let processed = 0;
  let lastFrameVehicles: Map<string, VehiclePoint> = new Map();

  /** Affecte chaque véhicule à son segment (ratio vitesse/vitesse max). */
  function assignTraffic(vehicles: VehiclePoint[]): Map<string, number> {
    const acc = new Map<string, { sum: number; n: number }>();
    for (const v of vehicles) {
      let best: Seg | null = null;
      let bestD = Infinity;
      for (const s of segs) {
        const dx = s.bx - s.ax;
        const dz = s.bz - s.az;
        const len2 = dx * dx + dz * dz;
        let t = len2 > 0 ? ((tx(v.x) - s.ax) * dx + (tz(v.y) - s.az) * dz) / len2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = s.ax + t * dx - tx(v.x);
        const pz = s.az + t * dz - tz(v.y);
        const d = px * px + pz * pz;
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

  function ingest(frames: SimFrame[] | null) {
    if (!frames || !frames.length) return;
    if (frames.length < processed) {
      // nouvelle run : remise à zéro
      notified.clear();
      notifiedAt.clear();
      crashed.clear();
      accident = null;
      accidentGroup.visible = false;
      packetGroup.visible = false;
      interp = null;
      heading.clear();
      smooth.clear();
      processed = 0;
    }
    const now = performance.now();
    for (let i = processed; i < frames.length; i++) {
      const f = frames[i];
      if (f.config) lastConfig = f.config;
      if (f.accident) {
        accident = {
          x: tx(f.accident.x),
          z: tz(f.accident.y),
          source: f.accident.source,
          gateway: f.accident.gateway_rsu,
          radius: f.accident.radius_m,
          t0: now,
        };
        if (f.accident.source) crashed.add(f.accident.source);
        accidentGroup.position.set(accident.x, 0, accident.z);
        accidentGroup.visible = true;
        const r = Math.min(f.accident.radius_m, 380);
        accZone.scale.set(r, r, 1);
        accFill.scale.set(r, r, 1);
        spawnPulse(accident.x, accident.z, 0xef4444, 60, 1.6);
        // chemin de la requête selon l'architecture
        const rsu = rsuMap.get(f.accident.gateway_rsu);
        const vehPos = new THREE.Vector3(accident.x, 1.2, accident.z);
        const path: THREE.Vector3[] = [vehPos];
        if (rsu) path.push(new THREE.Vector3(tx(rsu.x), 8, tz(rsu.y)));
        const letter = lastConfig[0];
        if (rsu && (letter === "A" || letter === "B")) {
          path.push(CLOUD.clone().setY(8));
        } else if (rsu) {
          const fog = fogMap.get(rsu.fog);
          if (fog) path.push(new THREE.Vector3(tx(fog.x), 9, tz(fog.y)));
        }
        if (path.length >= 2) {
          packets.forEach((p, k) => {
            p.path = path;
            p.offset = k / packets.length;
            p.mesh.visible = true;
          });
          packetGroup.visible = true;
        }
      }
      if (f.notified?.length && f.vehicles) {
        const pos = new Map(f.vehicles.map((v) => [v.id, v]));
        for (const [id] of f.notified) {
          notified.add(id);
          notifiedAt.set(id, now);
          const v = pos.get(id);
          if (v) spawnPulse(tx(v.x), tz(v.y), 0xf59e0b, 30, 1.4);
        }
      }
    }
    processed = frames.length;
    const last = frames[frames.length - 1];
    if (last?.vehicles) {
      const prev = interp;
      const next = new Map(last.vehicles.map((v) => [v.id, v]));
      let interval = prev?.interval ?? 90;
      if (prev) {
        interval = Math.min(500, Math.max(16, interval * 0.7 + (now - prev.t0) * 0.3));
      }
      interp = { t0: now, interval, prev: prev?.next ?? new Map(), next };
      lastFrameVehicles = next;
      // orientations par delta
      for (const [id, v] of next) {
        const p = prev?.next.get(id);
        if (p) {
          const dx = v.x - p.x;
          const dz = v.y - p.y;
          if (dx * dx + dz * dz > 0.09) heading.set(id, Math.atan2(dx, dz));
        }
      }
      // trafic
      const traf = assignTraffic(last.vehicles);
      for (const [key, mats] of trafficMat) {
        const ratio = traf.get(key);
        const meshes = trafficMeshes.get(key)!;
        const has = ratio !== undefined;
        const col = ratio === undefined ? 0 : ratio >= 0.66 ? 0x31c26f : ratio >= 0.33 ? 0xf0a83c : 0xe5484d;
        for (let k = 0; k < mats.length; k++) {
          mats[k].visible = has;
          meshes[k].visible = has;
          if (has) mats[k].color.set(col);
        }
      }
      // charge RSU
      const load = new Map<number, number>();
      for (const v of next.values()) if (v.rsu != null) load.set(v.rsu, (load.get(v.rsu) ?? 0) + 1);
      rsuLoad = load;
    }
  }

  // ---- interaction ---------------------------------------------------------------

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const mouse = { x: 0, y: 0, in: false, moved: false };
  let hover: { kind: HoverKind; id?: string; node?: number } | null = null;
  let selected: string | null = null;
  let followId: string | null = null;
  let downX = 0;
  let downY = 0;

  const dom = renderer.domElement;

  const onPointerMove = (ev: PointerEvent) => {
    const r = dom.getBoundingClientRect();
    mouse.x = ev.clientX - r.left;
    mouse.y = ev.clientY - r.top;
    ndc.x = (mouse.x / r.width) * 2 - 1;
    ndc.y = -(mouse.y / r.height) * 2 + 1;
    mouse.in = true;
    mouse.moved = true;
  };
  const onPointerDown = (ev: PointerEvent) => {
    downX = ev.clientX;
    downY = ev.clientY;
    cancelTween();
  };
  const onPointerUp = (ev: PointerEvent) => {
    if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 6) return;
    if (hover?.kind === "vehicle" && hover.id) {
      selected = hover.id;
      hooks.onSelect(selected);
      selRing.visible = true;
      coverage.visible = false;
      coverageNode = null;
    } else if (hover?.kind === "rsu" && hover.node != null) {
      selected = null;
      selRing.visible = false;
      hooks.onSelect(null);
      showCoverage(hover.node);
    } else if (!hover) {
      selected = null;
      selRing.visible = false;
      coverage.visible = false;
      if (followId) {
        followId = null;
        hooks.onFollow(null);
      }
      hooks.onSelect(null);
    }
  };
  const onLeave = () => {
    mouse.in = false;
    hover = null;
    hooks.onTooltip(null);
    dom.style.cursor = "default";
  };
  dom.addEventListener("pointermove", onPointerMove);
  dom.addEventListener("pointerdown", onPointerDown);
  dom.addEventListener("pointerup", onPointerUp);
  dom.addEventListener("pointerleave", onLeave);

  let coverageNode: number | null = null;
  function showCoverage(node: number) {
    const r = rsuMap.get(node);
    if (!r) return;
    coverageNode = node;
    coverage.visible = true;
    coverage.position.set(tx(r.x), 0.12, tz(r.y));
    const fog = fogMap.get(r.fog);
    if (fog) {
      const pos = covFogGeo.attributes.position as THREE.BufferAttribute;
      pos.setXYZ(0, 0, 8, 0);
      pos.setXYZ(1, tx(fog.x) - tx(r.x), 9, tz(fog.y) - tz(r.y));
      pos.needsUpdate = true;
    }
  }

  /** Info-bulle selon la cible survolée. */
  function tooltipFor(h: { kind: HoverKind; id?: string; node?: number }): TooltipData | null {
    if (h.kind === "vehicle" && h.id) {
      const v = lastFrameVehicles.get(h.id);
      if (!v) return null;
      const state = crashed.has(h.id)
        ? "accidentée"
        : notified.has(h.id)
          ? "alertée (V2X)"
          : v.speed < 0.5
            ? "à l'arrêt"
            : v.speed < 4
              ? "ralentie"
              : "en circulation";
      return {
        title: h.id,
        rows: [
          ["Vitesse", `${(v.speed * 3.6).toFixed(0)} km/h`],
          ["RSU", v.rsu != null ? `n°${v.rsu}` : "—"],
          ["État", state],
        ],
      };
    }
    if (h.kind === "rsu" && h.node != null) {
      const r = rsuMap.get(h.node);
      if (!r) return null;
      return {
        title: `RSU n°${r.node}`,
        rows: [
          ["Rattaché au", `Fog ${r.fog}`],
          ["Charge", `${rsuLoad.get(r.node) ?? 0} véhicule(s)`],
        ],
      };
    }
    if (h.kind === "fog" && h.node != null) {
      const nRsu = geo.rsu.filter((r) => r.fog === h.node).length;
      const nVeh = [...rsuLoad.entries()]
        .filter(([node]) => rsuMap.get(node)?.fog === h.node)
        .reduce((a, [, c]) => a + c, 0);
      return {
        title: `Serveur Fog ${h.node}`,
        rows: [
          ["Zone", h.node === 1 ? "Ouest" : "Est"],
          ["RSU", String(nRsu)],
          ["Véhicules", String(nVeh)],
        ],
      };
    }
    if (h.kind === "cloud") {
      return {
        title: "Datacenter Cloud",
        rows: [
          ["Cœur", "10 000 MIPS"],
          ["Latence RSU→Cloud", "≈ 35 ms aller"],
        ],
      };
    }
    if (h.kind === "accident" && accident) {
      return {
        title: "Accident V2X",
        rows: [
          ["Véhicule", accident.source],
          ["RSU passerelle", `n°${accident.gateway}`],
          ["Rayon d'alerte", `${accident.radius} m`],
        ],
      };
    }
    return null;
  }

  // cibles de survol Fog / Cloud (boîtes englobantes)
  const fogHit: THREE.Mesh[] = [];
  for (const f of geo.fog) {
    const hit = new THREE.Mesh(
      track(new THREE.BoxGeometry(17, 13, 17)),
      mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })),
    );
    hit.position.set(tx(f.x), 6.5, tz(f.y));
    hit.userData.fogNode = f.node;
    scene.add(hit);
    fogHit.push(hit);
  }
  const cloudHit = new THREE.Mesh(
    track(new THREE.BoxGeometry(56, 18, 40)),
    mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })),
  );
  cloudHit.position.copy(CLOUD).setY(8);
  scene.add(cloudHit);

  function updateHover() {
    if (!mouse.in || !mouse.moved) return;
    mouse.moved = false;
    raycaster.setFromCamera(ndc, camera);
    let next: { kind: HoverKind; id?: string; node?: number } | null = null;
    if (interp && cars.count > 0) {
      const hits = raycaster.intersectObject(cars);
      if (hits.length && hits[0].instanceId != null) {
        const id = [...interp.next.keys()][hits[0].instanceId];
        if (id) next = { kind: "vehicle", id };
      }
    }
    if (!next && accidentGroup.visible) {
      const hits = raycaster.intersectObject(accBeam, false);
      if (hits.length) next = { kind: "accident" };
    }
    if (!next) {
      const hits = raycaster.intersectObjects(rsuHitMeshes, false);
      if (hits.length) {
        const node = hits[0].object.userData.rsuNode as number | undefined;
        next = node != null ? { kind: "rsu", node } : null;
      }
    }
    if (!next) {
      const hits = raycaster.intersectObjects(fogHit, false);
      if (hits.length) next = { kind: "fog", node: hits[0].object.userData.fogNode as number };
    }
    if (!next && raycaster.intersectObject(cloudHit, false).length) {
      next = { kind: "cloud" };
    }
    const changed = JSON.stringify(next) !== JSON.stringify(hover);
    hover = next;
    dom.style.cursor = next ? "pointer" : "default";
    if (changed) hooks.onTooltip(next ? tooltipFor(next) : null);
  }

  // ---- vues caméra -----------------------------------------------------------------

  // sonde de diagnostic : lance un raycast depuis des coordonnées écran
  // (exposée sur window, utilisée par les tests navigateur)
  (window as unknown as { __city3dProbe?: (x: number, y: number) => string }).__city3dProbe = (x, y) => {
    const r = dom.getBoundingClientRect();
    ndc.x = ((x - r.left) / r.width) * 2 - 1;
    ndc.y = -((y - r.top) / r.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    // position écran projetée du véhicule n°0 (cible de test garantie)
    let car0: [number, number] | null = null;
    if (cars.count > 0) {
      const mtx = new THREE.Matrix4();
      cars.getMatrixAt(0, mtx);
      const v = new THREE.Vector3().setFromMatrixPosition(mtx);
      v.project(camera);
      car0 = [Math.round((v.x + 1) / 2 * r.width + r.left), Math.round((-v.y + 1) / 2 * r.height + r.top)];
    }
    return JSON.stringify({
      canvas: [Math.round(r.width), Math.round(r.height)],
      ndc: [ndc.x.toFixed(3), ndc.y.toFixed(3)],
      cars: interp ? raycaster.intersectObject(cars).length : -1,
      carsCount: cars.count,
      car0,
      rsu: raycaster.intersectObjects(rsuHitMeshes, false).length,
      fog: raycaster.intersectObjects(fogHit, false).length,
      cloud: raycaster.intersectObject(cloudHit, false).length,
      acc: accidentGroup.visible ? raycaster.intersectObject(accBeam, false).length : -1,
    });
  };

  const VIEWS: Record<string, { pos: THREE.Vector3; tgt: THREE.Vector3 }> = {
    orbit: { pos: new THREE.Vector3(150, 185, -330), tgt: new THREE.Vector3(0, 0, 35) },
    top: { pos: new THREE.Vector3(0, 520, 2), tgt: new THREE.Vector3(0, 0, 0) },
    iso: { pos: new THREE.Vector3(300, 225, 300), tgt: new THREE.Vector3(0, 0, 0) },
  };
  let tween: { t0: number; fromP: THREE.Vector3; toP: THREE.Vector3; fromT: THREE.Vector3; toT: THREE.Vector3 } | null = null;
  function cancelTween() {
    tween = null;
  }
  function setView(v: "orbit" | "top" | "iso") {
    const to = VIEWS[v];
    tween = {
      t0: performance.now(),
      fromP: camera.position.clone(),
      toP: to.pos.clone(),
      fromT: controls.target.clone(),
      toT: to.tgt.clone(),
    };
  }

  // ---- redimensionnement -------------------------------------------------------------

  const resize = () => {
    const w = host.clientWidth || 640;
    const h = host.clientHeight || 640;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  // ---- boucle de rendu -----------------------------------------------------------------

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3(1, 1, 1);
  let lastTime = performance.now();
  let raf = 0;
  let disposed = false;

  const render = () => {
    if (disposed) return;
    raf = requestAnimationFrame(render);
    const now = performance.now();
    const dt = Math.min(64, now - lastTime);
    lastTime = now;

    // véhicules interpolés
    if (interp) {
      const a = Math.min((now - interp.t0) / Math.max(interp.interval, 30), 1.25);
      let n = 0;
      for (const [id, v] of interp.next) {
        const p = interp.prev.get(id);
        const x = p ? p.x + (v.x - p.x) * a : v.x;
        const y = p ? p.y + (v.y - p.y) * a : v.y;
        const target = heading.get(id);
        let cur = smooth.get(id) ?? target ?? 0;
        if (target !== undefined) {
          let d = target - cur;
          while (d > Math.PI) d -= TAU;
          while (d < -Math.PI) d += TAU;
          cur += d * Math.min(1, dt / 110);
          smooth.set(id, cur);
        }
        const hash = hashId(id);
        const van = hash % 8 === 0;
        let color: THREE.Color;
        if (crashed.has(id)) color = C_CRASH;
        else if (notified.has(id))
          // véhicule alerté : clignotement ambré doux (bien visible)
          color = cTmp.copy(C_NOTIF).lerp(C_WHITE, 0.2 + 0.2 * Math.sin(now / 150));
        else if (van) color = v.speed < 0.5 ? C_VANSTOP : C_VAN;
        else if (v.speed < 0.5) color = C_STOP;
        else color = cTmp.setHex(PAINTS[hash % PAINTS.length]);
        cars.setColorAt(n, color);
        q.setFromAxisAngle(up, cur);
        // surreprésentation assumée (~×1,32) : lisibilité à l'échelle de la
        // ville ; les utilitaires gagnent en hauteur (silhouette de fourgon)
        if (van) scl.set(1.2, 1.48, 1.22);
        else scl.set(1.32, 1.32, 1.32);
        pos.set(tx(x), 0.105, tz(y));
        m4.compose(pos, q, scl);
        cars.setMatrixAt(n, m4);
        if (id === selected) {
          selRing.position.set(pos.x, 0.14, pos.z);
        }
        n++;
      }
      cars.count = n;
      cars.instanceMatrix.needsUpdate = true;
      if (cars.instanceColor) cars.instanceColor.needsUpdate = true;
      if (selected && !interp.next.has(selected)) selRing.visible = false;
    }

    // suivi d'un véhicule
    if (followId && interp?.next.has(followId)) {
      const v = interp.next.get(followId)!;
      pos.set(tx(v.x), 0, tz(v.y));
      controls.target.lerp(pos, 0.12);
    }

    // tween caméra
    if (tween) {
      const k = Math.min(1, (now - tween.t0) / 900);
      const e = k * k * (3 - 2 * k);
      camera.position.lerpVectors(tween.fromP, tween.toP, e);
      controls.target.lerpVectors(tween.fromT, tween.toT, e);
      if (k >= 1) tween = null;
    }

    // ondes d'alerte
    for (const p of pulsePool) {
      if (!p.mesh.visible) continue;
      const age = (now - p.t0) / p.dur;
      if (age >= 1) {
        p.mesh.visible = false;
        continue;
      }
      const r = 2 + age * p.maxR;
      p.mesh.scale.set(r, r, 1);
      p.m.opacity = (1 - age) * 0.85;
    }

    // accident : pulsations
    if (accidentGroup.visible) {
      const breathe = 0.5 + 0.5 * Math.sin(now / 380);
      (accDisc.material as THREE.MeshBasicMaterial).opacity = 0.22 + 0.18 * breathe;
      (accBeam.material as THREE.MeshBasicMaterial).opacity = 0.16 + 0.12 * breathe;
      accPin.scale.setScalar(1 + 0.35 * breathe);
      (accZone.material as THREE.MeshBasicMaterial).opacity = 0.35 + 0.25 * Math.sin(now / 640);
    }

    // paquets le long du chemin (requête V2X selon l'architecture)
    if (packetGroup.visible) {
      const ageS = (now - (accident?.t0 ?? now)) / 1000;
      packetGroup.visible = ageS < 30;
      for (const p of packets) {
        if (!p.path.length) continue;
        const total = p.path.length - 1;
        let prog = ((now / 1000) * p.speed + p.offset * total) % total;
        const segIdx = Math.min(total - 1, Math.floor(prog));
        const local = prog - segIdx;
        p.mesh.position.lerpVectors(p.path[segIdx], p.path[segIdx + 1], local);
        const s = 1 + 0.25 * Math.sin(now / 120 + p.offset * 9);
        p.mesh.scale.setScalar(s);
      }
    }

    // balises RSU (respiration commune)
    beaconMat.opacity = 0.7 + 0.3 * Math.sin(now / 500);

    // couverture RSU affichée : liens vers les véhicules rattachés
    if (coverage.visible && coverageNode != null && interp) {
      const r = rsuMap.get(coverageNode);
      if (r) {
        const attr = covLineGeo.attributes.position as THREE.BufferAttribute;
        let k = 0;
        // coordonnées RELATIVES : le groupe « coverage » est déjà placé sur le RSU
        for (const v of interp.next.values()) {
          if (v.rsu !== coverageNode || k >= 590) continue;
          attr.setXYZ(k++, 0, 6, 0);
          attr.setXYZ(k++, tx(v.x) - tx(r.x), 0.8, tz(v.y) - tz(r.y));
        }
        covLineGeo.setDrawRange(0, k);
        attr.needsUpdate = true;
      }
    }

    updateHover();
    controls.update();
    renderer.render(scene, camera);
  };
  raf = requestAnimationFrame(render);

  // ---- API du moteur -----------------------------------------------------------------

  return {
    ingest,
    setView,
    setFollow(id: string | null) {
      followId = id;
      if (!id) return;
      // rapproche la caméra si nécessaire pour bien voir le véhicule suivi
      const d = camera.position.distanceTo(controls.target);
      if (d > 260) {
        const dir = camera.position.clone().sub(controls.target).normalize();
        tween = {
          t0: performance.now(),
          fromP: camera.position.clone(),
          toP: controls.target.clone().addScaledVector(dir, 170).setY(Math.max(60, controls.target.y + 110)),
          fromT: controls.target.clone(),
          toT: controls.target.clone(),
        };
      }
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      dom.removeEventListener("pointermove", onPointerMove);
      dom.removeEventListener("pointerdown", onPointerDown);
      dom.removeEventListener("pointerup", onPointerUp);
      dom.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      scene.traverse((o) => {
        const obj = o as { geometry?: { dispose(): void } };
        if (obj.geometry) obj.geometry.dispose();
      });
      allMats.forEach((m) => m.dispose());
      disposables.forEach((d) => d.dispose());
      renderer.dispose();
      if (dom.parentElement === host) host.removeChild(dom);
    },
  };
}

// ------------------------------------------------------------------ composant

const VIEW_BTNS: { id: "orbit" | "top" | "iso"; label: string; icon: LucideIcon }[] = [
  { id: "orbit", label: "Orbite", icon: Orbit },
  { id: "top", label: "Haut", icon: ArrowDown },
  { id: "iso", label: "Isométrique", icon: Box },
];

export function CityMap3D({
  geometry,
  frames,
}: {
  geometry: NetworkGeometry | null;
  frames: SimFrame[] | null;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const [error, setError] = useState(false);
  const [tooltip, setTooltip] = useState<TooltipData | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [view, setView] = useState<"orbit" | "top" | "iso">("orbit");

  useEffect(() => {
    if (!geometry || !hostRef.current) return;
    let engine: Engine;
    try {
      engine = createEngine(hostRef.current, geometry, {
        onTooltip: setTooltip,
        onSelect: setSelected,
        onFollow: setFollow,
      });
    } catch {
      setError(true);
      return;
    }
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
      setTooltip(null);
      setSelected(null);
      setFollow(null);
    };
  }, [geometry]);

  useEffect(() => {
    engineRef.current?.ingest(frames);
  }, [frames]);

  useEffect(() => {
    engineRef.current?.setView(view);
  }, [view]);

  const toggleFollow = () => {
    const next = follow ? null : selected;
    setFollow(next);
    engineRef.current?.setFollow(next);
  };

  return (
    <div
      ref={hostRef}
      className="relative h-full w-full overflow-hidden rounded-lg bg-[#d7e8f7]"
      style={{ minHeight: 320 }}
    >
      {error && (
        <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-slate-500">
          WebGL est indisponible sur ce navigateur — basculez sur la vue 2D.
        </div>
      )}
      {!geometry && !error && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-500">
          Chargement de la ville…
        </div>
      )}
      {/* superposition : vues + suivi (verre clair, alignée sur le thème du tableau) */}
      <div className="pointer-events-none absolute inset-0">
        <div className="pointer-events-auto absolute left-3 top-3 flex gap-1 rounded-lg bg-white/85 p-1 shadow-lg ring-1 ring-slate-900/10 backdrop-blur">
          {VIEW_BTNS.map((b) => {
            const Icon = b.icon;
            return (
              <button
                key={b.id}
                onClick={() => setView(b.id)}
                title={b.label}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  view === b.id
                    ? "bg-sky-600 text-white shadow-sm"
                    : "text-slate-500 hover:bg-slate-900/5 hover:text-slate-800"
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden />
                {b.label}
              </button>
            );
          })}
        </div>
        {selected && (
          <button
            onClick={toggleFollow}
            className={`pointer-events-auto absolute bottom-3 left-1/2 -translate-x-1/2 rounded-lg px-3.5 py-1.5 text-[11px] font-bold shadow-lg ring-1 backdrop-blur transition-colors ${
              follow
                ? "bg-sky-600 text-white ring-sky-500/40"
                : "bg-white/85 text-slate-700 ring-slate-900/10 hover:bg-white"
            }`}
          >
            {follow ? `Suivi de ${follow} — arrêter` : `Suivre le véhicule ${selected}`}
          </button>
        )}
        <div className="absolute bottom-2.5 left-3 rounded-md bg-white/80 px-2 py-0.5 text-[10px] font-semibold text-slate-600 shadow-sm backdrop-blur">
          glisser : orbiter · molette : zoom · clic droit : déplacer · clic : sélection
        </div>
        <div className="absolute bottom-2.5 right-3 rounded-md bg-white/80 px-2 py-0.5 text-[10px] font-semibold text-slate-600 shadow-sm backdrop-blur">
          Ville SUMO · 400 m × 400 m · 25 carrefours
        </div>
        {tooltip && (
          <div className="absolute left-1/2 top-3 -translate-x-1/2 rounded-lg bg-white/92 px-3 py-2 text-[11px] shadow-xl ring-1 ring-slate-900/10 backdrop-blur">
            <div className="font-bold text-slate-900">{tooltip.title}</div>
            {tooltip.rows.map(([k, v]) => (
              <div key={k} className="mt-0.5 flex gap-2">
                <span className="text-slate-500">{k}</span>
                <span className="text-slate-700">{v}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
