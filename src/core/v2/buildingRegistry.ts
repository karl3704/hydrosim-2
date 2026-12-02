import { NO_BARRIER, NO_BUILDING, barrierXIndex, barrierYIndex, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import {
  BUILDING_OCCUPANCY_DEFAULTS,
  getTotalCellarVolumeM3,
  validateBuildingSpecs,
  type BuildingOccupancy,
  type BuildingOccupancyDefaults,
  type BuildingPerimeterFace,
  type BuildingSpec,
  type BuildingState,
  type BuildingStructuralState,
  type BuildingSystem,
  type ValidatedBuildingInput,
} from './buildingValidation';
import {
  getBaseElevation,
  getOrCreateArenaV2Composer,
  recomposeBarrierFace,
  recomposeCellElevation,
  recordBaseBarrierFace,
  recordBaseElevation,
  type ArenaV2Composer,
} from './faceComposer';

export {
  BUILDING_OCCUPANCY_DEFAULTS,
  getTotalCellarVolumeM3,
  validateBuildingSpecs,
  type BuildingOccupancy,
  type BuildingOccupancyDefaults,
  type BuildingPerimeterFace,
  type BuildingSpec,
  type BuildingState,
  type BuildingStructuralState,
  type BuildingSystem,
};

function attachComposerSources(composer: ArenaV2Composer, system: BuildingSystem): void {
  composer.buildingFaces = {
    getFaceCrest(axis, faceIndex) {
      const refs = axis === 'x' ? system.faceRefsX.get(faceIndex) : system.faceRefsY.get(faceIndex);
      if (!refs || refs.length === 0) return NO_BARRIER;
      let crest = NO_BARRIER;
      for (let i = 0; i < refs.length; i++) {
        const { building, face } = refs[i]!;
        const val = building.structuralState === 'collapsed' ? face.rubbleCrestM : face.wallCrestM;
        if (val > crest) crest = val;
      }
      return crest;
    },
  };
  composer.buildingElevation = {
    getCellExcavationDepthM(cellIdx) {
      return system.collapsedPitDepthByCell.get(cellIdx) ?? 0;
    },
  };
}

function makePerimeterFace(
  arena: SimStateArena, composer: ArenaV2Composer, axis: 'x' | 'y', faceIndex: number,
  insideCellIndex: number, outsideCellIndex: number, floorElevationM: number,
  wallHeightM: number, rubbleCrestOffsetM: number,
): BuildingPerimeterFace {
  recordBaseBarrierFace(composer, arena, axis, faceIndex);
  const zEdgeMax = Math.max(getBaseElevation(composer, arena, insideCellIndex), getBaseElevation(composer, arena, outsideCellIndex));
  const wallCrestM = Math.fround(Math.max(zEdgeMax, floorElevationM) + wallHeightM);
  const rubbleCrestM = rubbleCrestOffsetM > 0 ? Math.fround(zEdgeMax + rubbleCrestOffsetM) : NO_BARRIER;
  return { axis, faceIndex, insideCellIndex, outsideCellIndex, wallCrestM, rubbleCrestM };
}

function collectPerimeterFaces(
  arena: SimStateArena, composer: ArenaV2Composer, v: ValidatedBuildingInput,
): BuildingPerimeterFace[] {
  const { nx, ny } = arena.config;
  const faces: BuildingPerimeterFace[] = [];
  for (let i = 0; i < v.footprintIndices.length; i++) {
    const idx = v.footprintIndices[i]!;
    const x = idx % nx;
    const y = (idx - x) / nx;
    if (x > 0 && !v.footprintSet.has(idx - 1)) {
      faces.push(makePerimeterFace(arena, composer, 'x', barrierXIndex(nx, x, y), idx, idx - 1, v.floorElevationM, v.wallHeightM, v.rubbleCrestOffsetM));
    }
    if (x + 1 < nx && !v.footprintSet.has(idx + 1)) {
      faces.push(makePerimeterFace(arena, composer, 'x', barrierXIndex(nx, x + 1, y), idx, idx + 1, v.floorElevationM, v.wallHeightM, v.rubbleCrestOffsetM));
    }
    if (y > 0 && !v.footprintSet.has(idx - nx)) {
      faces.push(makePerimeterFace(arena, composer, 'y', barrierYIndex(nx, x, y), idx, idx - nx, v.floorElevationM, v.wallHeightM, v.rubbleCrestOffsetM));
    }
    if (y + 1 < ny && !v.footprintSet.has(idx + nx)) {
      faces.push(makePerimeterFace(arena, composer, 'y', barrierYIndex(nx, x, y + 1), idx, idx + nx, v.floorElevationM, v.wallHeightM, v.rubbleCrestOffsetM));
    }
  }
  return faces;
}

function registerValidatedBuilding(
  arena: SimStateArena, composer: ArenaV2Composer, system: BuildingSystem, v: ValidatedBuildingInput,
): BuildingState {
  for (let i = 0; i < v.footprintIndices.length; i++) arena.buildingId[v.footprintIndices[i]!] = v.id;
  const perimeterFaces = collectPerimeterFaces(arena, composer, v);
  const state: BuildingState = {
    id: v.id, occupancy: v.occupancy, stories: v.stories, floorElevationM: v.floorElevationM,
    footprintIndices: v.footprintIndices, perimeterFaces, cellarDepthM: v.cellarDepthM,
    cellarCapacityM3: v.cellarCapacityM3, initialCellarVolumeM3: v.initialCellarVolumeM3,
    sillHeightM: v.sillHeightM, seepageCoeff: v.seepageCoeff, resilienceThreshold: v.resilienceThreshold,
    velocitySquaredCoeff: v.velocitySquaredCoeff, damageRatioThreshold: v.damageRatioThreshold,
    cellarVolumeM3: v.initialCellarVolumeM3, structuralState: 'intact', collapsedAtSec: null,
    lastFloodLoad: 0, maxFloodLoad: 0, maxAdjacentDepthM: 0, maxAdjacentSpeedMs: 0,
  };
  system.buildings.push(state);
  system.byId.set(v.id, state);
  for (const f of perimeterFaces) {
    const map = f.axis === 'x' ? system.faceRefsX : system.faceRefsY;
    const list = map.get(f.faceIndex);
    if (list) list.push({ building: state, face: f });
    else map.set(f.faceIndex, [{ building: state, face: f }]);
    recomposeBarrierFace(composer, arena, f.axis, f.faceIndex);
  }
  return state;
}

/** Transactionally validates and registers buildings onto arena.buildingId & shared face composer. */
export function createBuildingSystem(arena: SimStateArena, specs: readonly BuildingSpec[] = []): BuildingSystem {
  const validated = validateBuildingSpecs(arena, specs);
  const system: BuildingSystem = {
    nx: arena.config.nx, ny: arena.config.ny, buildings: [], byId: new Map(),
    faceRefsX: new Map(), faceRefsY: new Map(), collapsedPitDepthByCell: new Map(),
  };
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  for (const v of validated) registerValidatedBuilding(arena, composer, system, v);
  return system;
}

/** Incrementally validates and adds a single building without disturbing existing buildings or cellars. */
export function addBuildingToSystem(arena: SimStateArena, system: BuildingSystem, spec: BuildingSpec): BuildingState {
  if (system.nx !== arena.config.nx || system.ny !== arena.config.ny) {
    throw new RangeError('BuildingSystem dimensions do not match SimStateArena.');
  }
  const [validated] = validateBuildingSpecs(arena, [spec], { existingSystem: system });
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  const state = registerValidatedBuilding(arena, composer, system, validated!);
  const nx = arena.config.nx;
  for (let i = 0; i < state.footprintIndices.length; i++) {
    const idx = state.footprintIndices[i]!;
    markCellActive(arena, idx % nx, (idx - (idx % nx)) / nx, 'cardinal');
  }
  return state;
}

/** Releases a building's virtual cellar water conservatively into its footprint cells (P2-9). */
export function releaseCellarWaterToFootprint(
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
        arena.h[idx] = hNext; hPrev[idx] = hNext; hCarry[idx] = hNewExact - hNext;
      }
    } else {
      let remM3 = vol;
      for (let i = 0; i < n; i++) {
        const idx = b.footprintIndices[i]!;
        const shareM3 = i === n - 1 ? remM3 : remM3 / (n - i);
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
    markCellActive(arena, idx % nx, (idx - (idx % nx)) / nx, 'cardinal');
  }
  return vol;
}

/** Incrementally removes one building, conservatively releasing cellar water & restoring faces/pits. */
export function removeBuildingFromSystem(
  arena: SimStateArena, system: BuildingSystem, buildingId: number,
  options: { readonly hCarry?: Float32Array | null; readonly hPrev?: Float32Array | null } = {},
): { readonly removed: boolean; readonly releasedCellarM3: number; readonly terrainChanged: boolean } {
  const idxInList = system.buildings.findIndex((b) => b.id === buildingId);
  if (idxInList < 0) return { removed: false, releasedCellarM3: 0, terrainChanged: false };
  const b = system.buildings[idxInList]!;
  const releasedCellarM3 = releaseCellarWaterToFootprint(arena, b, options.hCarry ?? null, options.hPrev ?? null);

  system.buildings.splice(idxInList, 1);
  system.byId.delete(buildingId);
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);

  let hadPit = false;
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const cellIdx = b.footprintIndices[i]!;
    arena.buildingId[cellIdx] = NO_BUILDING;
    if (system.collapsedPitDepthByCell.delete(cellIdx)) { hadPit = true; recomposeCellElevation(composer, arena, cellIdx); }
  }
  for (const f of b.perimeterFaces) {
    const map = f.axis === 'x' ? system.faceRefsX : system.faceRefsY;
    const list = map.get(f.faceIndex);
    if (list) {
      const next = list.filter((entry) => entry.building.id !== buildingId);
      if (next.length > 0) map.set(f.faceIndex, next);
      else map.delete(f.faceIndex);
    }
    recomposeBarrierFace(composer, arena, f.axis, f.faceIndex);
  }
  return { removed: true, releasedCellarM3, terrainChanged: hadPit || b.perimeterFaces.length > 0 };
}

/** Records a collapsed building's open cellar pit on footprint cells via the shared elevation composer. */
export function excavateCollapsedCellarPit(arena: SimStateArena, system: BuildingSystem, b: BuildingState): boolean {
  if (b.cellarDepthM <= 0) return false;
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const cellIdx = b.footprintIndices[i]!;
    recordBaseElevation(composer, arena, cellIdx);
    system.collapsedPitDepthByCell.set(cellIdx, b.cellarDepthM);
    recomposeCellElevation(composer, arena, cellIdx);
  }
  return true;
}

/** Recomposes all perimeter faces of a building via the shared face composer (e.g. after collapse). */
export function recomposeBuildingPerimeterFaces(arena: SimStateArena, system: BuildingSystem, b: BuildingState): void {
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  for (const f of b.perimeterFaces) recomposeBarrierFace(composer, arena, f.axis, f.faceIndex);
}

/** Clears all registered buildings, recomposing affected faces and restoring any collapse cellar pits. */
export function clearBuildingSystem(arena: SimStateArena, system: BuildingSystem): void {
  const touchedX = Array.from(system.faceRefsX.keys());
  const touchedY = Array.from(system.faceRefsY.keys());
  const touchedPits = Array.from(system.collapsedPitDepthByCell.keys());
  for (const b of system.buildings) {
    for (let i = 0; i < b.footprintIndices.length; i++) arena.buildingId[b.footprintIndices[i]!] = NO_BUILDING;
  }
  system.buildings.length = 0; system.byId.clear();
  system.faceRefsX.clear(); system.faceRefsY.clear(); system.collapsedPitDepthByCell.clear();
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  for (const cellIdx of touchedPits) recomposeCellElevation(composer, arena, cellIdx);
  for (const fIdx of touchedX) recomposeBarrierFace(composer, arena, 'x', fIdx);
  for (const fIdx of touchedY) recomposeBarrierFace(composer, arena, 'y', fIdx);
}

/** Restores all buildings to intact state, re-raising perimeter walls, closing cellar pits & resetting cellars. */
export function resetBuildingSystem(arena: SimStateArena, system: BuildingSystem): void {
  const touchedPits = Array.from(system.collapsedPitDepthByCell.keys());
  system.collapsedPitDepthByCell.clear();
  for (const b of system.buildings) {
    b.structuralState = 'intact'; b.collapsedAtSec = null; b.cellarVolumeM3 = b.initialCellarVolumeM3;
    b.lastFloodLoad = 0; b.maxFloodLoad = 0; b.maxAdjacentDepthM = 0; b.maxAdjacentSpeedMs = 0;
  }
  const composer = getOrCreateArenaV2Composer(arena);
  attachComposerSources(composer, system);
  for (const cellIdx of touchedPits) recomposeCellElevation(composer, arena, cellIdx);
  for (const [fIdx] of system.faceRefsX) recomposeBarrierFace(composer, arena, 'x', fIdx);
  for (const [fIdx] of system.faceRefsY) recomposeBarrierFace(composer, arena, 'y', fIdx);
}
