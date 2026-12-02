import { NO_BARRIER, NO_BUILDING, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import { GRAVITY, desingularizeVelocity } from '../swe/hllFlux';
import {
  BUILDING_OCCUPANCY_DEFAULTS, clearBuildingSystem, createBuildingSystem, getTotalCellarVolumeM3, resetBuildingSystem,
  type BuildingOccupancy, type BuildingOccupancyDefaults, type BuildingPerimeterFace, type BuildingSpec,
  type BuildingState, type BuildingStructuralState, type BuildingSystem,
} from './buildingRegistry';

export {
  BUILDING_OCCUPANCY_DEFAULTS, clearBuildingSystem, createBuildingSystem, getTotalCellarVolumeM3, resetBuildingSystem,
  type BuildingOccupancy, type BuildingOccupancyDefaults, type BuildingPerimeterFace, type BuildingSpec,
  type BuildingState, type BuildingStructuralState, type BuildingSystem,
};

export interface StepBuildingsOptions {
  readonly simTimeSec?: number;
  readonly hCarry?: Float32Array | null;
  readonly hPrev?: Float32Array | null;
}

export interface StepBuildingsResult {
  readonly seepedVolumeM3: number;
  readonly releasedVolumeM3: number;
  readonly newlyCollapsedIds: readonly number[];
  readonly collapsedCount: number;
  readonly totalCellarVolumeM3: number;
}

const EMPTY_STEP_RESULT: StepBuildingsResult = Object.freeze({
  seepedVolumeM3: 0, releasedVolumeM3: 0, newlyCollapsedIds: [], collapsedCount: 0, totalCellarVolumeM3: 0,
});

/** Evaluates Kurganov-Petrova velocity magnitude and structural flood load max(h*v, c_v*h*v^2). */
export function computeBuildingFloodLoad(
  depthM: number,
  qx: number,
  qy: number,
  velocitySquaredCoeff = 0.5,
): { speedMs: number; load: number } {
  if (depthM <= 0) return { speedMs: 0, load: 0 };
  const u = desingularizeVelocity(depthM, qx);
  const v = desingularizeVelocity(depthM, qy);
  const speedMs = Math.hypot(u, v);
  const hv = depthM * speedMs;
  return { speedMs, load: Math.max(hv, velocitySquaredCoeff * hv * speedMs) };
}

function releaseBuildingBarriers(arena: SimStateArena, system: BuildingSystem, b: BuildingState): void {
  for (const f of b.perimeterFaces) {
    const barriers = f.axis === 'x' ? arena.barrierX : arena.barrierY;
    const baseMap = f.axis === 'x' ? system.baseBarriersX : system.baseBarriersY;
    let targetCrest = Math.max(baseMap.get(f.faceIndex) ?? NO_BARRIER, f.rubbleCrestM);
    const neighborId = arena.buildingId[f.outsideCellIndex] ?? NO_BUILDING;
    const neighbor = neighborId >= 0 ? system.byId.get(neighborId) : undefined;
    if (neighbor && neighbor.structuralState !== 'collapsed') {
      const shared = neighbor.perimeterFaces.find((nf) => nf.axis === f.axis && nf.faceIndex === f.faceIndex);
      if (shared) targetCrest = Math.max(targetCrest, shared.wallCrestM);
    }
    barriers[f.faceIndex] = targetCrest;
  }
}

function releaseCellarConservatively(
  arena: SimStateArena, b: BuildingState, hCarry: Float32Array | null, hPrev: Float32Array | null,
): number {
  const vol = b.cellarVolumeM3;
  const n = b.footprintIndices.length;
  const { nx, dx } = arena.config;
  const cellArea = dx * dx;
  if (vol > 0 && n > 0) {
    if (hCarry && hPrev) {
      const dh = vol / (n * cellArea);
      for (let i = 0; i < n; i++) {
        const idx = b.footprintIndices[i]!;
        const hCur = arena.h[idx] ?? 0;
        const hC = hCur === (hPrev[idx] ?? 0) ? (hCarry[idx] ?? 0) : 0;
        const hNewExact = hCur + hC + dh;
        const hNext = Math.fround(hNewExact);
        arena.h[idx] = hNext;
        hPrev[idx] = hNext;
        hCarry[idx] = hNewExact - hNext;
      }
    } else {
      let remM3 = vol;
      for (let i = 0; i < n; i++) {
        const idx = b.footprintIndices[i]!;
        const shareM3 = remM3 / (n - i);
        const hCur = arena.h[idx] ?? 0;
        const hNext = Math.fround(hCur + shareM3 / cellArea);
        arena.h[idx] = hNext;
        remM3 = Math.max(0, remM3 - (hNext - hCur) * cellArea);
      }
    }
    b.cellarVolumeM3 = 0;
  }
  for (let i = 0; i < n; i++) {
    const idx = b.footprintIndices[i]!;
    const x = idx % nx;
    markCellActive(arena, x, (idx - x) / nx, 'cardinal');
  }
  return vol;
}

function stepBuildingCellarSeepage(
  arena: SimStateArena, b: BuildingState, dtSec: number, hCarry: Float32Array | null, hPrev: Float32Array | null,
): number {
  if (dtSec <= 0 || b.cellarCapacityM3 <= 0 || b.cellarVolumeM3 >= b.cellarCapacityM3 || b.seepageCoeff <= 0) {
    return 0;
  }
  const { h, qx, qy } = arena;
  const dx = arena.config.dx;
  const cellArea = dx * dx;
  const useCarry = hCarry !== null && hPrev !== null;
  let seepedM3 = 0;

  for (const f of b.perimeterFaces) {
    const capRemM3 = b.cellarCapacityM3 - b.cellarVolumeM3;
    if (capRemM3 <= 0) break;
    const outIdx = f.outsideCellIndex;
    const hCur = h[outIdx] ?? 0;
    const hC = useCarry && hCur === (hPrev[outIdx] ?? 0) ? (hCarry[outIdx] ?? 0) : 0;
    const hExact = hCur + hC;
    const hAbove = hExact - b.sillHeightM;
    if (hAbove <= 0) continue;

    const reqM3 = b.seepageCoeff * dx * Math.sqrt(2 * GRAVITY * hAbove) * dtSec;
    const wantM3 = Math.min(reqM3, hAbove * cellArea, capRemM3);
    if (wantM3 <= 0) continue;

    const wantDh = wantM3 / cellArea;
    let actualDh: number;
    if (useCarry) {
      const hNewExact = Math.max(0, hExact - wantDh);
      actualDh = hExact - hNewExact;
      const hNext = hNewExact <= 0 ? 0 : Math.fround(hNewExact);
      h[outIdx] = hNext;
      hPrev[outIdx] = hNext;
      hCarry[outIdx] = hNewExact - hNext;
    } else {
      const hNext = Math.fround(Math.max(0, hCur - wantDh));
      actualDh = hCur - hNext;
      h[outIdx] = hNext;
    }
    if (actualDh <= 0) continue;

    const hNew = h[outIdx] ?? 0;
    const qxi = qx[outIdx] ?? 0;
    const qyi = qy[outIdx] ?? 0;
    if (hNew <= 0) {
      qx[outIdx] = 0;
      qy[outIdx] = 0;
    } else if ((qxi !== 0 || qyi !== 0) && hCur > 0 && hNew < hCur) {
      const ratio = hNew / hCur;
      qx[outIdx] = qxi * ratio;
      qy[outIdx] = qyi * ratio;
    }

    const actualM3 = actualDh * cellArea;
    b.cellarVolumeM3 += actualM3;
    seepedM3 += actualM3;
  }
  return seepedM3;
}

/** Evaluates structural h*v collapse, releases barriers & cellar mass conservatively, and steps cellar seepage. */
export function stepBuildings(
  arena: SimStateArena,
  system: BuildingSystem,
  dtSec: number,
  options: StepBuildingsOptions = {},
): StepBuildingsResult {
  if (!Number.isFinite(dtSec) || dtSec < 0) throw new RangeError(`dtSec must be finite and >= 0, got ${dtSec}.`);
  if (system.nx !== arena.config.nx || system.ny !== arena.config.ny) {
    throw new RangeError('BuildingSystem dimensions do not match SimStateArena.');
  }
  const hCarry = options.hCarry ?? null;
  const hPrev = options.hPrev ?? null;
  if ((hCarry !== null) !== (hPrev !== null)) {
    throw new RangeError('hCarry and hPrev must both be provided or both omitted.');
  }
  if (hCarry && hPrev && (hCarry.length !== arena.cellCount || hPrev.length !== arena.cellCount)) {
    throw new RangeError('hCarry/hPrev lengths do not match SimStateArena.cellCount.');
  }
  if (system.buildings.length === 0) return EMPTY_STEP_RESULT;

  const { h, qx, qy } = arena;
  const simTimeSec = options.simTimeSec ?? 0;
  let seepedVolumeM3 = 0;
  let releasedVolumeM3 = 0;
  let collapsedCount = 0;
  const newlyCollapsedIds: number[] = [];

  for (const b of system.buildings) {
    if (b.structuralState === 'collapsed') {
      collapsedCount++;
      for (let i = 0; i < b.footprintIndices.length; i++) {
        const idx = b.footprintIndices[i]!;
        const d = h[idx] ?? 0;
        if (d > b.maxAdjacentDepthM) b.maxAdjacentDepthM = d;
        const { speedMs } = computeBuildingFloodLoad(d, qx[idx] ?? 0, qy[idx] ?? 0, b.velocitySquaredCoeff);
        if (speedMs > b.maxAdjacentSpeedMs) b.maxAdjacentSpeedMs = speedMs;
      }
      continue;
    }

    let stepMaxLoad = 0;
    for (const f of b.perimeterFaces) {
      const outIdx = f.outsideCellIndex;
      const d = h[outIdx] ?? 0;
      if (d <= 0) continue;
      if (d > b.maxAdjacentDepthM) b.maxAdjacentDepthM = d;
      const { speedMs, load } = computeBuildingFloodLoad(d, qx[outIdx] ?? 0, qy[outIdx] ?? 0, b.velocitySquaredCoeff);
      if (speedMs > b.maxAdjacentSpeedMs) b.maxAdjacentSpeedMs = speedMs;
      if (load > stepMaxLoad) stepMaxLoad = load;
    }
    b.lastFloodLoad = stepMaxLoad;
    if (stepMaxLoad > b.maxFloodLoad) b.maxFloodLoad = stepMaxLoad;

    if (stepMaxLoad > b.resilienceThreshold) {
      b.structuralState = 'collapsed';
      b.collapsedAtSec = simTimeSec;
      releaseBuildingBarriers(arena, system, b);
      releasedVolumeM3 += releaseCellarConservatively(arena, b, hCarry, hPrev);
      newlyCollapsedIds.push(b.id);
      collapsedCount++;
      continue;
    }
    if (b.structuralState === 'intact' && stepMaxLoad >= b.resilienceThreshold * b.damageRatioThreshold) {
      b.structuralState = 'damaged';
    }
    seepedVolumeM3 += stepBuildingCellarSeepage(arena, b, dtSec, hCarry, hPrev);
  }

  return {
    seepedVolumeM3, releasedVolumeM3, newlyCollapsedIds, collapsedCount,
    totalCellarVolumeM3: getTotalCellarVolumeM3(system),
  };
}
