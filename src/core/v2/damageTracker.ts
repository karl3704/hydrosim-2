import { TILE_SIZE, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE } from '../state/tileMask';
import { type VegTypeCode, type VegTypeId } from '../state/vegetationSpecs';
import { H_EPS, desingularizeVelocity } from '../swe/hllFlux';
import { type BuildingOccupancy, type BuildingState, type BuildingSystem } from './buildingRegistry';
import { computeDepthAboveFloorM } from './buildingHazard';
import {
  ALL_BUILDING_OCCUPANCIES,
  ALL_LANDUSE_CODES,
  EU_JRC_LANDUSE_CURVES,
  FLOOD_HAZARD_THRESHOLD_M,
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
  readonly buildingMaxDepthAboveFloorM: Map<number, number>;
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
    buildingMaxDepthAboveFloorM: new Map(),
  };
}

/** Resets all accumulated peak flood hazards and durations back to zero. */
export function resetDamageHazardTracker(tracker: DamageHazardTracker): void {
  tracker.maxDepthM.fill(0);
  tracker.maxSpeedMs.fill(0);
  tracker.inundationSec.fill(0);
  tracker.buildingInundationSec.clear();
  tracker.buildingMaxDepthAboveFloorM.clear();
}

export type BuildingListInput = BuildingSystem | readonly BuildingState[] | null | undefined;

export function unwrapBuildings(input: BuildingListInput): readonly BuildingState[] {
  if (!input) return [];
  return Array.isArray(input) ? input : (input as BuildingSystem).buildings;
}

const H_EPS_4 = H_EPS * H_EPS * H_EPS * H_EPS;
const SQRT2 = Math.SQRT2;

function fastCellSpeed(d: number, qxVal: number, qyVal: number): number {
  if (qxVal === 0 && qyVal === 0) return 0;
  if (d >= H_EPS) return Math.sqrt(qxVal * qxVal + qyVal * qyVal) / d;
  const d2 = d * d;
  const factor = (SQRT2 * d) / Math.sqrt(d2 * d2 + H_EPS_4);
  return Math.sqrt(qxVal * qxVal + qyVal * qyVal) * factor;
}

/** Accumulates peak depth, peak speed, and flood duration (>= FLOOD_HAZARD_THRESHOLD_M) without heap allocs. */
export function recordDamageHazardStep(
  arena: SimStateArena,
  tracker: DamageHazardTracker,
  dtSec: number,
  buildings?: BuildingListInput,
  activeTilesOnly = false,
): void {
  assertTrackerMatch(arena, tracker);
  assertNonNegativeFinite(dtSec, 'dtSec');
  const { z, h, qx, qy, cellCount, activeTiles } = arena;
  const { maxDepthM, maxSpeedMs, inundationSec } = tracker;

  if (activeTilesOnly) {
    const { nx, ny } = arena.config;
    const tilesX = nx >> 4;
    const tilesY = ny >> 4;
    for (let ty = 0; ty < tilesY; ty++) {
      const tileRow = ty * tilesX;
      const y0 = ty << 4;
      for (let tx = 0; tx < tilesX; tx++) {
        if (activeTiles[tileRow + tx] === TILE_INACTIVE) continue;
        const x0 = tx << 4;
        for (let ly = 0; ly < TILE_SIZE; ly++) {
          const row = (y0 + ly) * nx + x0;
          for (let lx = 0; lx < TILE_SIZE; lx++) {
            const i = row + lx;
            const d = h[i]!;
            if (d <= WET_DAMAGE_THRESHOLD_M) continue;
            if (d > maxDepthM[i]!) maxDepthM[i] = d;
            const speed = fastCellSpeed(d, qx[i]!, qy[i]!);
            if (speed > maxSpeedMs[i]!) maxSpeedMs[i] = speed;
            if (dtSec > 0 && d >= FLOOD_HAZARD_THRESHOLD_M) inundationSec[i] = inundationSec[i]! + dtSec;
          }
        }
      }
    }
  } else {
    for (let i = 0; i < cellCount; i++) {
      const d = h[i]!;
      if (d <= WET_DAMAGE_THRESHOLD_M) continue;
      if (d > maxDepthM[i]!) maxDepthM[i] = d;
      const speed = fastCellSpeed(d, qx[i]!, qy[i]!);
      if (speed > maxSpeedMs[i]!) maxSpeedMs[i] = speed;
      if (dtSec > 0 && d >= FLOOD_HAZARD_THRESHOLD_M) inundationSec[i] = inundationSec[i]! + dtSec;
    }
  }

  const list = unwrapBuildings(buildings);
  if (list.length > 0) {
    for (const b of list) {
      let stepDepthAboveFloor = 0;
      if (b.structuralState === 'collapsed') {
        for (let i = 0; i < b.footprintIndices.length; i++) {
          const idx = b.footprintIndices[i]!;
          const d = h[idx] ?? 0;
          if (d <= WET_DAMAGE_THRESHOLD_M) continue;
          const above = computeDepthAboveFloorM(z[idx] ?? 0, d, b.floorElevationM);
          if (above > stepDepthAboveFloor) stepDepthAboveFloor = above;
        }
      } else {
        for (let i = 0; i < b.perimeterFaces.length; i++) {
          const outIdx = b.perimeterFaces[i]!.outsideCellIndex;
          const d = h[outIdx] ?? 0;
          if (d <= WET_DAMAGE_THRESHOLD_M) continue;
          const above = computeDepthAboveFloorM(z[outIdx] ?? 0, d, b.floorElevationM);
          if (above > stepDepthAboveFloor) stepDepthAboveFloor = above;
        }
      }
      if (stepDepthAboveFloor > (tracker.buildingMaxDepthAboveFloorM.get(b.id) ?? 0)) {
        tracker.buildingMaxDepthAboveFloorM.set(b.id, stepDepthAboveFloor);
      }
      if (dtSec > 0 && stepDepthAboveFloor >= FLOOD_HAZARD_THRESHOLD_M) {
        tracker.buildingInundationSec.set(b.id, (tracker.buildingInundationSec.get(b.id) ?? 0) + dtSec);
      }
    }
  }
}

/** Resolves peak flood depth above floor elevation (P1-5) & peak velocity experienced by a building. */
export function resolveBuildingPeakHazard(
  arena: SimStateArena,
  b: BuildingState,
  tracker: DamageHazardTracker | null,
): { depthM: number; speedMs: number } {
  let depthM = b.maxAdjacentDepthM;
  let speedMs = b.maxAdjacentSpeedMs;

  if (tracker) {
    const trackedAbove = tracker.buildingMaxDepthAboveFloorM.get(b.id) ?? 0;
    if (trackedAbove > depthM) depthM = trackedAbove;
  }

  const inspectCell = (idx: number): void => {
    if (tracker) {
      const s = tracker.maxSpeedMs[idx] ?? 0;
      if (s > speedMs) speedMs = s;
    } else {
      const d = arena.h[idx] ?? 0;
      if (d > WET_DAMAGE_THRESHOLD_M) {
        const above = computeDepthAboveFloorM(arena.z[idx] ?? 0, d, b.floorElevationM);
        if (above > depthM) depthM = above;
        const s = Math.hypot(desingularizeVelocity(d, arena.qx[idx] ?? 0), desingularizeVelocity(d, arena.qy[idx] ?? 0));
        if (s > speedMs) speedMs = s;
      }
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
