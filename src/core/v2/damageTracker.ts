import { type SimStateArena } from '../state/arena';
import { type VegTypeCode, type VegTypeId } from '../state/vegetationSpecs';
import { desingularizeVelocity } from '../swe/hllFlux';
import { type BuildingOccupancy, type BuildingState, type BuildingSystem } from './buildingRegistry';
import {
  ALL_BUILDING_OCCUPANCIES,
  ALL_LANDUSE_CODES,
  EU_JRC_LANDUSE_CURVES,
  WET_DAMAGE_THRESHOLD_M,
  ZERO_BAND,
  assertNonNegativeFinite,
  type LanduseDamageCurveSpec,
} from './damageCurves';
import { type UncertaintyBandEur } from './defences';

export interface DamageHazardTracker {
  readonly nx: number;
  readonly ny: number;
  readonly cellCount: number;
  readonly maxDepthM: Float32Array;
  readonly maxSpeedMs: Float32Array;
  readonly inundationSec: Float32Array;
  readonly buildingInundationSec: Map<number, number>;
}

export interface MutableOccupancyDamageSummary {
  readonly occupancy: BuildingOccupancy;
  totalCount: number;
  affectedCount: number;
  damagedCount: number;
  collapsedCount: number;
  damageEur: UncertaintyBandEur;
}

export type OccupancyDamageSummary = Readonly<MutableOccupancyDamageSummary>;

export interface MutableLanduseDamageSummary {
  readonly code: VegTypeCode;
  floodedAreaM2: number;
  damageEur: UncertaintyBandEur;
}

export type LanduseDamageSummary = Readonly<MutableLanduseDamageSummary>;

export function assertTrackerMatch(arena: SimStateArena, tracker: DamageHazardTracker): void {
  if (arena.config.nx !== tracker.nx || arena.config.ny !== tracker.ny || arena.cellCount !== tracker.cellCount) {
    throw new RangeError('DamageHazardTracker dimensions do not match SimStateArena.');
  }
}

/** Creates a reusable SoA hazard accumulator for peak depth, peak velocity, and flood duration. */
export function createDamageHazardTracker(arena: SimStateArena): DamageHazardTracker {
  return {
    nx: arena.config.nx,
    ny: arena.config.ny,
    cellCount: arena.cellCount,
    maxDepthM: new Float32Array(arena.cellCount),
    maxSpeedMs: new Float32Array(arena.cellCount),
    inundationSec: new Float32Array(arena.cellCount),
    buildingInundationSec: new Map(),
  };
}

/** Resets all accumulated peak flood hazards and durations back to zero. */
export function resetDamageHazardTracker(tracker: DamageHazardTracker): void {
  tracker.maxDepthM.fill(0);
  tracker.maxSpeedMs.fill(0);
  tracker.inundationSec.fill(0);
  tracker.buildingInundationSec.clear();
}

export type BuildingListInput = BuildingSystem | readonly BuildingState[] | null | undefined;

export function unwrapBuildings(input: BuildingListInput): readonly BuildingState[] {
  if (!input) return [];
  return Array.isArray(input) ? input : (input as BuildingSystem).buildings;
}

/** Accumulates peak depth, peak speed, and wet duration from SimStateArena (zero-alloc hot path). */
export function recordDamageHazardStep(
  arena: SimStateArena,
  tracker: DamageHazardTracker,
  dtSec: number,
  buildings?: BuildingListInput,
): void {
  assertTrackerMatch(arena, tracker);
  assertNonNegativeFinite(dtSec, 'dtSec');
  const { h, qx, qy, cellCount } = arena;
  const { maxDepthM, maxSpeedMs, inundationSec } = tracker;

  for (let i = 0; i < cellCount; i++) {
    const d = h[i] ?? 0;
    if (d <= WET_DAMAGE_THRESHOLD_M) continue;
    if (d > maxDepthM[i]!) maxDepthM[i] = d;
    const speed = Math.hypot(desingularizeVelocity(d, qx[i] ?? 0), desingularizeVelocity(d, qy[i] ?? 0));
    if (speed > maxSpeedMs[i]!) maxSpeedMs[i] = speed;
    if (dtSec > 0) inundationSec[i] = inundationSec[i]! + dtSec;
  }

  const list = unwrapBuildings(buildings);
  if (list.length > 0 && dtSec > 0) {
    for (const b of list) {
      let wet = false;
      if (b.structuralState === 'collapsed') {
        for (let i = 0; i < b.footprintIndices.length; i++) {
          if ((h[b.footprintIndices[i]!] ?? 0) > WET_DAMAGE_THRESHOLD_M) { wet = true; break; }
        }
      } else {
        for (let i = 0; i < b.perimeterFaces.length; i++) {
          if ((h[b.perimeterFaces[i]!.outsideCellIndex] ?? 0) > WET_DAMAGE_THRESHOLD_M) { wet = true; break; }
        }
      }
      if (wet) {
        tracker.buildingInundationSec.set(b.id, (tracker.buildingInundationSec.get(b.id) ?? 0) + dtSec);
      }
    }
  }
}

/** Resolves peak flood depth & velocity experienced by a building without heap allocation. */
export function resolveBuildingPeakHazard(
  arena: SimStateArena,
  b: BuildingState,
  tracker: DamageHazardTracker | null,
): { depthM: number; speedMs: number } {
  let depthM = b.maxAdjacentDepthM;
  let speedMs = b.maxAdjacentSpeedMs;

  const inspectCell = (idx: number): void => {
    const d = tracker ? (tracker.maxDepthM[idx] ?? 0) : (arena.h[idx] ?? 0);
    if (d > depthM) depthM = d;
    if (tracker) {
      const s = tracker.maxSpeedMs[idx] ?? 0;
      if (s > speedMs) speedMs = s;
    } else if (d > WET_DAMAGE_THRESHOLD_M) {
      const s = Math.hypot(desingularizeVelocity(d, arena.qx[idx] ?? 0), desingularizeVelocity(d, arena.qy[idx] ?? 0));
      if (s > speedMs) speedMs = s;
    }
  };

  for (let i = 0; i < b.perimeterFaces.length; i++) inspectCell(b.perimeterFaces[i]!.outsideCellIndex);
  if (b.structuralState === 'collapsed') {
    for (let i = 0; i < b.footprintIndices.length; i++) inspectCell(b.footprintIndices[i]!);
  }
  return { depthM: depthM > WET_DAMAGE_THRESHOLD_M ? depthM : 0, speedMs };
}

/** Resolves the EU-JRC landuse damage curve for a cell from landuseId/vegType. */
export function resolveCellLanduseCurve(arena: SimStateArena, cellIdx: number): LanduseDamageCurveSpec {
  const rawLu = arena.landuseId[cellIdx] ?? 0;
  const rawVt = arena.vegType[cellIdx] ?? 0;
  const resolvedId = (rawLu !== 0 ? rawLu : rawVt) as VegTypeId;
  return EU_JRC_LANDUSE_CURVES[resolvedId] ?? EU_JRC_LANDUSE_CURVES[0]!;
}

export function createOccupancyBuckets(): Record<BuildingOccupancy, MutableOccupancyDamageSummary> {
  const out = {} as Record<BuildingOccupancy, MutableOccupancyDamageSummary>;
  for (const occ of ALL_BUILDING_OCCUPANCIES) {
    out[occ] = { occupancy: occ, totalCount: 0, affectedCount: 0, damagedCount: 0, collapsedCount: 0, damageEur: ZERO_BAND };
  }
  return out;
}

export function createLanduseBuckets(): Record<VegTypeCode, MutableLanduseDamageSummary> {
  const out = {} as Record<VegTypeCode, MutableLanduseDamageSummary>;
  for (const code of ALL_LANDUSE_CODES) out[code] = { code, floodedAreaM2: 0, damageEur: ZERO_BAND };
  return out;
}
