import * as THREE from 'three';
import { type BuildingOccupancy, type BuildingStructuralState } from '../core/v2/buildingRegistry';
import { sampleElevationBilinear, type TerrainGridMetrics } from './terrainMath';
import { computeBuildingColorHex, type BuildingVisualSpec } from './v2Placements';

/**
 * One building → flat-shaded, vertex-coloured triangles in world space (Session 28.2): the real outline
 * (or the cell footprint when there is none) is extruded from just below the lowest ground point to the
 * eaves; small, near-rectangular intact houses get a hipped roof on their oriented bounding box, everything
 * else a flat roof. Output arrays are concatenated per structural state by `BuildingFootprintLayer`.
 */

type P2 = readonly [number, number];
export type RoofKind = 'flat' | 'hipped';

export interface BuildingGeometryArrays {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  /** World-space centroid of the footprint at eave height (used to scale the highlight shell). */
  readonly centroid: readonly [number, number, number];
  readonly roof: RoofKind;
}

/** Footprint area [m²] at or below which a near-rectangular house gets a hipped roof. */
export const HIPPED_ROOF_MAX_AREA_M2 = 400;
/** Minimum footprint/oriented-box area ratio for a hipped roof (L-shapes and courtyards stay flat). */
export const HIPPED_ROOF_MIN_RECTANGULARITY = 0.75;

const STORY_HEIGHT_M: Readonly<Record<BuildingOccupancy, number>> = {
  residential: 3.0, commercial: 3.5, industrial: 4.0, infrastructure: 4.0,
};
const ROOF_HEX = { hipped: 0xb84c39, flat: 0x9a948c, damaged: 0xe8a317, collapsed: 0x625a52 } as const;
const PLINTH_SHADE = 0.55;
const ROOF_OVERHANG_M = 0.35;

function signedArea(ring: readonly P2[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1];
  return a / 2;
}

/** World XZ ring: the stored outline (grid metres) or the cell-footprint rectangle, clamped to the map. */
export function buildingRingWorld(b: BuildingVisualSpec, m: TerrainGridMetrics): P2[] {
  const clampX = (x: number): number => Math.max(-m.halfW, Math.min(m.halfW, x));
  const clampZ = (z: number): number => Math.max(-m.halfD, Math.min(m.halfD, z));
  if (b.outlineM && b.outlineM.length >= 3) {
    const ring = b.outlineM.map(([x, y]) => [clampX(x - m.halfW), clampZ(y - m.halfD)] as const);
    if (Math.abs(signedArea(ring)) > 0.5) return ring;
  }
  let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
  for (const [x, y] of b.footprintCells) {
    if (x < 0 || x >= m.nx || y < 0 || y >= m.ny) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0)) return [];
  const inset = b.structuralState === 'collapsed' ? 0.98 : 0.9;
  const cx = ((x0 + x1 + 1) / 2) * m.dx - m.halfW;
  const cz = ((y0 + y1 + 1) / 2) * m.dx - m.halfD;
  const hx = Math.max(0.4 * m.dx, 0.5 * (x1 - x0 + 1) * m.dx * inset);
  const hz = Math.max(0.4 * m.dx, 0.5 * (y1 - y0 + 1) * m.dx * inset);
  return [[cx - hx, cz - hz], [cx + hx, cz - hz], [cx + hx, cz + hz], [cx - hx, cz + hz]];
}

/** Minimum-area oriented rectangle of a ring (edge directions of the convex shape, n ≤ a few dozen). */
export function orientedBox(ring: readonly P2[]): { c: P2; u: P2; v: P2; halfL: number; halfW: number; area: number } {
  let best = { c: [0, 0] as P2, u: [1, 0] as P2, v: [0, 1] as P2, halfL: 0, halfW: 0, area: Infinity };
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!; const b = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-6) continue;
    const u: P2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    const v: P2 = [-u[1], u[0]];
    let minU = Infinity; let maxU = -Infinity; let minV = Infinity; let maxV = -Infinity;
    for (const p of ring) {
      const pu = p[0] * u[0] + p[1] * u[1]; const pv = p[0] * v[0] + p[1] * v[1];
      minU = Math.min(minU, pu); maxU = Math.max(maxU, pu); minV = Math.min(minV, pv); maxV = Math.max(maxV, pv);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < best.area) {
      const mu = (minU + maxU) / 2; const mv = (minV + maxV) / 2;
      const c: P2 = [mu * u[0] + mv * v[0], mu * u[1] + mv * v[1]];
      const lu = (maxU - minU) / 2; const lv = (maxV - minV) / 2;
      best = lu >= lv ? { c, u, v, halfL: lu, halfW: lv, area } : { c, u: v, v: u, halfL: lv, halfW: lu, area };
    }
  }
  return best;
}

/** Roof choice by size and shape: hipped only for small, near-rectangular intact buildings. */
export function chooseRoofKind(areaM2: number, boxAreaM2: number, state: BuildingStructuralState): RoofKind {
  if (state !== 'intact' || boxAreaM2 <= 0) return 'flat';
  return areaM2 <= HIPPED_ROOF_MAX_AREA_M2 && areaM2 / boxAreaM2 >= HIPPED_ROOF_MIN_RECTANGULARITY ? 'hipped' : 'flat';
}

class TriWriter {
  readonly pos: number[] = [];
  readonly nrm: number[] = [];
  readonly col: number[] = [];
  private readonly ab = new THREE.Vector3();
  private readonly ac = new THREE.Vector3();

  /** Adds triangle (p, q, r); flips it when its normal points against `outward`. */
  tri(p: readonly number[], q: readonly number[], r: readonly number[], cp: THREE.Color, cq: THREE.Color, cr: THREE.Color, outward: readonly number[]): void {
    this.ab.set(q[0]! - p[0]!, q[1]! - p[1]!, q[2]! - p[2]!);
    this.ac.set(r[0]! - p[0]!, r[1]! - p[1]!, r[2]! - p[2]!);
    this.ab.cross(this.ac);
    if (this.ab.lengthSq() < 1e-12) return;
    const flip = this.ab.x * outward[0]! + this.ab.y * outward[1]! + this.ab.z * outward[2]! < 0;
    if (flip) this.ab.negate();
    this.ab.normalize();
    this.vert(p, cp);
    if (flip) { this.vert(r, cr); this.vert(q, cq); } else { this.vert(q, cq); this.vert(r, cr); }
  }

  private vert(v: readonly number[], col: THREE.Color): void {
    this.pos.push(v[0]!, v[1]!, v[2]!);
    this.nrm.push(this.ab.x, this.ab.y, this.ab.z);
    this.col.push(col.r, col.g, col.b);
  }
}

/** Builds the triangles of one building; returns `null` for an empty or degenerate footprint. */
export function buildBuildingGeometry(
  b: BuildingVisualSpec, elevation: Float32Array, m: TerrainGridMetrics, colorOverrideHex: number | null = null,
): BuildingGeometryArrays | null {
  let ring = buildingRingWorld(b, m);
  if (ring.length < 3) return null;
  const area = signedArea(ring);
  if (Math.abs(area) < 0.25) return null;
  if (area > 0) ring = [...ring].reverse(); // negative shoelace area in (x, z) → left-hand normals face outward
  const ve = m.verticalExaggeration;

  let minG = Infinity; let maxG = -Infinity; let sx = 0; let sz = 0;
  for (const [x, z] of ring) {
    const g = sampleElevationBilinear(elevation, m, x, z);
    minG = Math.min(minG, g); maxG = Math.max(maxG, g); sx += x; sz += z;
  }
  const cx = sx / ring.length; const cz = sz / ring.length;
  const gc = sampleElevationBilinear(elevation, m, cx, cz);
  minG = Math.min(minG, gc); maxG = Math.max(maxG, gc);
  if (!Number.isFinite(minG)) return null;

  const box = orientedBox(ring);
  const roof = chooseRoofKind(Math.abs(area), box.area, b.structuralState);
  const ridgeRealM = roof === 'hipped' ? Math.min(4.5, 0.58 * (box.halfW + ROOF_OVERHANG_M)) : 0;
  const storyH = STORY_HEIGHT_M[b.occupancy] ?? 3.0;
  const intactWallM = b.heightM !== undefined
    ? Math.max(2.5, b.heightM - ridgeRealM)
    : Math.max(1, b.stories) * storyH;
  const wallM = b.structuralState === 'collapsed' ? Math.max(1.1, Math.min(2.6, intactWallM * 0.35))
    : b.structuralState === 'damaged' ? intactWallM * 0.92 : intactWallM;

  const baseY = minG - 0.25 * ve;
  const floorY = b.structuralState === 'collapsed' ? minG : Math.max(minG, b.floorElevationM * ve);
  const eaveY = Math.max(floorY + wallM * ve, maxG + Math.min(2, wallM) * ve);

  const wallHex = colorOverrideHex ?? computeBuildingColorHex(b.occupancy, b.structuralState);
  const roofHex = colorOverrideHex ?? (b.structuralState === 'intact' ? ROOF_HEX[roof] : ROOF_HEX[b.structuralState]);
  const wallTop = new THREE.Color().setHex(wallHex);
  const wallBottom = wallTop.clone().multiplyScalar(PLINTH_SHADE);
  const roofCol = new THREE.Color().setHex(roofHex);
  const w = new TriWriter();

  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!; const c = ring[(i + 1) % ring.length]!;
    const out = [-(c[1] - a[1]), 0, c[0] - a[0]];
    const a0 = [a[0], baseY, a[1]]; const c0 = [c[0], baseY, c[1]];
    const a1 = [a[0], eaveY, a[1]]; const c1 = [c[0], eaveY, c[1]];
    w.tri(a0, c0, c1, wallBottom, wallBottom, wallTop, out);
    w.tri(a0, c1, a1, wallBottom, wallTop, wallTop, out);
  }

  const up = [0, 1, 0];
  if (roof === 'flat') {
    const contour = ring.map(([x, z]) => new THREE.Vector2(x, z));
    for (const [i, j, k] of THREE.ShapeUtils.triangulateShape(contour, [])) {
      const p = ring[i!]!; const q = ring[j!]!; const r = ring[k!]!;
      w.tri([p[0], eaveY, p[1]], [q[0], eaveY, q[1]], [r[0], eaveY, r[1]], roofCol, roofCol, roofCol, up);
    }
  } else {
    const { c, u, v } = box;
    const L = box.halfL + ROOF_OVERHANG_M; const W = box.halfW + ROOF_OVERHANG_M;
    const at = (su: number, sv: number, y: number): number[] => [c[0] + su * u[0] + sv * v[0], y, c[1] + su * u[1] + sv * v[1]];
    const ridgeY = eaveY + ridgeRealM * ve;
    const k1 = at(L, W, eaveY); const k2 = at(-L, W, eaveY); const k3 = at(-L, -W, eaveY); const k4 = at(L, -W, eaveY);
    const r1 = at(Math.max(0, L - W), 0, ridgeY); const r2 = at(-Math.max(0, L - W), 0, ridgeY);
    const centre = [c[0], eaveY - 1, c[1]];
    const away = (p: readonly number[], q: readonly number[], r: readonly number[]): number[] =>
      [(p[0]! + q[0]! + r[0]!) / 3 - centre[0]!, (p[1]! + q[1]! + r[1]!) / 3 - centre[1]!, (p[2]! + q[2]! + r[2]!) / 3 - centre[2]!];
    for (const [p, q, r] of [[k1, k2, r2], [k1, r2, r1], [k3, k4, r1], [k3, r1, r2], [k4, k1, r1], [k2, k3, r2]] as const) {
      w.tri(p, q, r, roofCol, roofCol, roofCol, away(p, q, r));
    }
    const down = [0, -1, 0];
    w.tri(k1, k2, k3, wallBottom, wallBottom, wallBottom, down);
    w.tri(k1, k3, k4, wallBottom, wallBottom, wallBottom, down);
  }

  return {
    positions: new Float32Array(w.pos), normals: new Float32Array(w.nrm), colors: new Float32Array(w.col),
    centroid: [cx, eaveY, cz], roof,
  };
}
