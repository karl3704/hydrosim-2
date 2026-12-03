import { type BuildingRecordV1 } from '../../io/scenarioTypes';
import { clampCoord, gaussian, smoothstep } from '../proceduralHelpers';

/**
 * Terrain shaping & hamlet placement for the Alpine Rain-on-Snow preset.
 * Pure functions in normalized valley coordinates (u along the valley 0..1, v across it 0..1).
 */

const HAMLET_BUILDING_SIZE_M = 8;

interface HamletTemplate {
  readonly u: number;
  readonly v: number;
  readonly stories: number;
  readonly occupancy: BuildingRecordV1['occupancy'];
}

// Hamlet on the flat alluvial-fan floor directly flanking the torrent (P1-7c, Review #6):
// v = valley centre -/+ 0.12 on the widest part of the fan floor: a few metres above the torrent
// bed (still flood-exposed) and >= 15 m clear of the rising valley flanks.
const HAMLET_LAYOUT: readonly HamletTemplate[] = [
  { u: 0.845, v: 0.347, stories: 2, occupancy: 'residential' },
  { u: 0.895, v: 0.3555, stories: 2, occupancy: 'residential' },
  { u: 0.845, v: 0.587, stories: 2, occupancy: 'residential' },
  { u: 0.895, v: 0.5955, stories: 2, occupancy: 'infrastructure' },
];

/** Fully level pad half-size around each house and its blend width (normalized, ~7 m / ~10 m). */
const PAD_CORE_HALF = 0.014;
const PAD_BLEND = 0.02;

export function valleyCenterV(u: number): number {
  return 0.5 + 0.04 * Math.sin(u * Math.PI * 2.0);
}

/**
 * Smooth (micro-relief free) valley elevation. Towards the outlet the V-shaped valley opens into a
 * flat alluvial floor (`floorHalf`), so the hamlet sits on gently graded house pads instead of the
 * former 20-100 m vertical cuts that rendered as deep rectangular pits.
 */
export function smoothValleyElevation(u: number, dist: number): number {
  const outletFan = smoothstep(0.65, 1.0, u);
  const longitudinal = 1320.0 - 96.0 * u + 6.0 * outletFan * outletFan;
  const wallWidth = 0.06 + 0.055 * outletFan;
  const floorHalf = 0.26 * outletFan;
  const slopeDist = Math.max(0, dist - floorHalf) / (0.44 - floorHalf);
  const ridgeHeight = (195.0 - 70.0 * outletFan) * Math.pow(Math.min(1, slopeDist), 1.35);
  const headwall = 42.0 * Math.pow(Math.max(0, 1 - u / 0.28), 1.6);
  const thalwegCut = 4.5 * gaussian(dist, wallWidth);
  return longitudinal + ridgeHeight + headwall - thalwegCut;
}

export interface HamletPadGrade {
  /** 1 inside a level house pad, fading to 0 across its blend margin. */
  readonly weight: number;
  /** Level pad elevation (smooth local terrain at the house centre) [m]. */
  readonly targetM: number;
}

/** Strongest house-pad grading influence at normalized position (u, v). */
export function hamletPadGrade(u: number, v: number): HamletPadGrade {
  let best: HamletPadGrade = { weight: 0, targetM: 0 };
  for (const tpl of HAMLET_LAYOUT) {
    const r = Math.max(Math.abs(u - tpl.u), Math.abs(v - tpl.v));
    const w = 1 - smoothstep(PAD_CORE_HALF, PAD_CORE_HALF + PAD_BLEND, r);
    if (w > best.weight) {
      best = { weight: w, targetM: smoothValleyElevation(tpl.u, Math.abs(tpl.v - valleyCenterV(tpl.u))) };
    }
  }
  return best;
}

export function buildAlpineHamlet(nx: number, ny: number, dx: number, z: Float32Array): BuildingRecordV1[] {
  const occupied = new Set<number>();
  const buildings: BuildingRecordV1[] = [];
  // Resolution-independent physical footprint in meters (P2-15).
  const size = Math.max(1, Math.min(Math.floor(nx / 8), Math.round(HAMLET_BUILDING_SIZE_M / dx)));
  let nextId = 1;

  for (const tpl of HAMLET_LAYOUT) {
    const cx = clampCoord(tpl.u * (nx - 1), 2, nx - 3);
    const cy = clampCoord(tpl.v * (ny - 1), 2, ny - 3);
    const x0 = Math.max(2, Math.min(nx - 2 - size, cx - (size >> 1)));
    const y0 = Math.max(2, Math.min(ny - 2 - size, cy - (size >> 1)));

    const cells: Array<readonly [number, number]> = [];
    let overlap = false;
    let zSum = 0;
    for (let dy = 0; dy < size && !overlap; dy++) {
      for (let bxOff = 0; bxOff < size; bxOff++) {
        const bx = x0 + bxOff;
        const by = y0 + dy;
        const flat = by * nx + bx;
        if (occupied.has(flat)) { overlap = true; break; }
        cells.push([bx, by]);
        zSum += z[flat] ?? 0;
      }
    }
    if (overlap || cells.length === 0) continue;
    for (const [bx, by] of cells) occupied.add(by * nx + bx);
    buildings.push({
      id: nextId++,
      footprintCells: cells,
      floorElevationM: Math.fround(zSum / cells.length + 0.2),
      stories: tpl.stories,
      occupancy: tpl.occupancy,
    });
  }
  return buildings;
}
