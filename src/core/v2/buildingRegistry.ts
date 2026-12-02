import { NO_BARRIER, NO_BUILDING, barrierXIndex, barrierYIndex, cellIndex, type SimStateArena } from '../state/arena';

export type BuildingOccupancy = 'residential' | 'commercial' | 'industrial' | 'infrastructure';
export type BuildingStructuralState = 'intact' | 'damaged' | 'collapsed';

export interface BuildingOccupancyDefaults {
  readonly storyHeightM: number;
  readonly cellarDepthM: number;
  readonly sillHeightM: number;
  readonly seepageCoeff: number;
  readonly resilienceThreshold: number;
  readonly velocitySquaredCoeff: number;
  readonly damageRatioThreshold: number;
}

export const BUILDING_OCCUPANCY_DEFAULTS: Readonly<Record<BuildingOccupancy, BuildingOccupancyDefaults>> =
  Object.freeze({
    residential: { storyHeightM: 3.0, cellarDepthM: 2.2, sillHeightM: 0.15, seepageCoeff: 0.01, resilienceThreshold: 4.0, velocitySquaredCoeff: 0.5, damageRatioThreshold: 0.5 },
    commercial: { storyHeightM: 3.5, cellarDepthM: 2.5, sillHeightM: 0.2, seepageCoeff: 0.008, resilienceThreshold: 6.0, velocitySquaredCoeff: 0.5, damageRatioThreshold: 0.5 },
    industrial: { storyHeightM: 4.0, cellarDepthM: 0.0, sillHeightM: 0.25, seepageCoeff: 0.006, resilienceThreshold: 7.5, velocitySquaredCoeff: 0.5, damageRatioThreshold: 0.5 },
    infrastructure: { storyHeightM: 4.0, cellarDepthM: 2.5, sillHeightM: 0.3, seepageCoeff: 0.005, resilienceThreshold: 10.0, velocitySquaredCoeff: 0.5, damageRatioThreshold: 0.5 },
  });

export interface BuildingSpec {
  readonly id: number;
  readonly footprintCells: readonly (readonly [number, number])[];
  readonly floorElevationM?: number;
  readonly stories?: number;
  readonly occupancy?: BuildingOccupancy;
  readonly wallHeightM?: number;
  readonly rubbleCrestOffsetM?: number;
  readonly hasCellar?: boolean;
  readonly cellarDepthM?: number;
  readonly cellarCapacityM3?: number;
  readonly initialCellarVolumeM3?: number;
  readonly sillHeightM?: number;
  readonly seepageCoeff?: number;
  readonly resilienceThreshold?: number;
  readonly velocitySquaredCoeff?: number;
  readonly damageRatioThreshold?: number;
}

export interface BuildingPerimeterFace {
  readonly axis: 'x' | 'y';
  readonly faceIndex: number;
  readonly insideCellIndex: number;
  readonly outsideCellIndex: number;
  readonly wallCrestM: number;
  readonly rubbleCrestM: number;
}

export interface BuildingState {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly stories: number;
  readonly floorElevationM: number;
  readonly footprintIndices: Uint32Array;
  readonly perimeterFaces: readonly BuildingPerimeterFace[];
  readonly cellarCapacityM3: number;
  readonly initialCellarVolumeM3: number;
  readonly sillHeightM: number;
  readonly seepageCoeff: number;
  readonly resilienceThreshold: number;
  readonly velocitySquaredCoeff: number;
  readonly damageRatioThreshold: number;
  cellarVolumeM3: number;
  structuralState: BuildingStructuralState;
  collapsedAtSec: number | null;
  lastFloodLoad: number;
  maxFloodLoad: number;
  maxAdjacentDepthM: number;
  maxAdjacentSpeedMs: number;
}

export interface BuildingSystem {
  readonly nx: number;
  readonly ny: number;
  readonly buildings: BuildingState[];
  readonly byId: Map<number, BuildingState>;
  readonly baseBarriersX: Map<number, number>;
  readonly baseBarriersY: Map<number, number>;
}

function assertFiniteMin(val: number, min: number, label: string): void {
  if (!Number.isFinite(val) || val < min) throw new RangeError(`${label} must be finite and >= ${min}, got ${val}.`);
}

function assertPositiveFinite(val: number, label: string): void {
  if (!Number.isFinite(val) || val <= 0) throw new RangeError(`${label} must be finite and > 0, got ${val}.`);
}

/** Exact Float64 total water volume [m^3] stored across all virtual building cellars. */
export function getTotalCellarVolumeM3(system: BuildingSystem | null | undefined): number {
  if (!system || system.buildings.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < system.buildings.length; i++) total += system.buildings[i]!.cellarVolumeM3;
  return total;
}

function registerFace(
  arena: SimStateArena, system: BuildingSystem, axis: 'x' | 'y', faceIndex: number,
  insideCellIndex: number, outsideCellIndex: number, floorElevationM: number, wallHeightM: number, rubbleCrestOffsetM: number,
): BuildingPerimeterFace {
  const barriers = axis === 'x' ? arena.barrierX : arena.barrierY;
  const baseMap = axis === 'x' ? system.baseBarriersX : system.baseBarriersY;
  if (!baseMap.has(faceIndex)) baseMap.set(faceIndex, barriers[faceIndex] ?? NO_BARRIER);
  const baseCrest = baseMap.get(faceIndex)!;
  const zEdgeMax = Math.max(arena.z[insideCellIndex] ?? 0, arena.z[outsideCellIndex] ?? 0);
  const wallCrestM = Math.max(baseCrest, Math.max(zEdgeMax, floorElevationM) + wallHeightM);
  const rubbleCrestM = rubbleCrestOffsetM > 0 ? zEdgeMax + rubbleCrestOffsetM : NO_BARRIER;
  barriers[faceIndex] = Math.max(barriers[faceIndex] ?? NO_BARRIER, wallCrestM);
  return { axis, faceIndex, insideCellIndex, outsideCellIndex, wallCrestM, rubbleCrestM };
}

function collectPerimeterFaces(
  arena: SimStateArena, system: BuildingSystem, footprintIndices: Uint32Array, footprintSet: Set<number>,
  floorElevationM: number, wallHeightM: number, rubbleCrestOffsetM: number,
): BuildingPerimeterFace[] {
  const { nx, ny } = arena.config;
  const faces: BuildingPerimeterFace[] = [];
  for (let i = 0; i < footprintIndices.length; i++) {
    const idx = footprintIndices[i]!;
    const x = idx % nx;
    const y = (idx - x) / nx;
    if (x > 0 && !footprintSet.has(idx - 1)) {
      faces.push(registerFace(arena, system, 'x', barrierXIndex(nx, x, y), idx, idx - 1, floorElevationM, wallHeightM, rubbleCrestOffsetM));
    }
    if (x + 1 < nx && !footprintSet.has(idx + 1)) {
      faces.push(registerFace(arena, system, 'x', barrierXIndex(nx, x + 1, y), idx, idx + 1, floorElevationM, wallHeightM, rubbleCrestOffsetM));
    }
    if (y > 0 && !footprintSet.has(idx - nx)) {
      faces.push(registerFace(arena, system, 'y', barrierYIndex(nx, x, y), idx, idx - nx, floorElevationM, wallHeightM, rubbleCrestOffsetM));
    }
    if (y + 1 < ny && !footprintSet.has(idx + nx)) {
      faces.push(registerFace(arena, system, 'y', barrierYIndex(nx, x, y + 1), idx, idx + nx, floorElevationM, wallHeightM, rubbleCrestOffsetM));
    }
  }
  return faces;
}

/** Registers buildings onto arena.buildingId and perimeter barrierX/barrierY arrays. */
export function createBuildingSystem(arena: SimStateArena, specs: readonly BuildingSpec[] = []): BuildingSystem {
  const { nx, ny, dx } = arena.config;
  const cellArea = dx * dx;
  const system: BuildingSystem = {
    nx, ny, buildings: [], byId: new Map(), baseBarriersX: new Map(), baseBarriersY: new Map(),
  };

  for (const spec of specs) {
    if (!Number.isInteger(spec.id) || spec.id < 0) throw new RangeError(`Building id must be integer >= 0, got ${spec.id}.`);
    if (system.byId.has(spec.id)) throw new RangeError(`Duplicate building id ${spec.id}.`);
    if (spec.footprintCells.length === 0) throw new RangeError(`Building ${spec.id} footprintCells cannot be empty.`);

    const occupancy: BuildingOccupancy = spec.occupancy ?? 'residential';
    const def = BUILDING_OCCUPANCY_DEFAULTS[occupancy];
    const stories = spec.stories ?? 2;
    if (!Number.isInteger(stories) || stories < 1) throw new RangeError(`Building ${spec.id} stories must be >= 1.`);

    const wallHeightM = spec.wallHeightM ?? stories * def.storyHeightM;
    const rubbleCrestOffsetM = spec.rubbleCrestOffsetM ?? 0;
    const sillHeightM = spec.sillHeightM ?? def.sillHeightM;
    const seepageCoeff = spec.seepageCoeff ?? def.seepageCoeff;
    const resilienceThreshold = spec.resilienceThreshold ?? def.resilienceThreshold;
    const velocitySquaredCoeff = spec.velocitySquaredCoeff ?? def.velocitySquaredCoeff;
    const damageRatioThreshold = spec.damageRatioThreshold ?? def.damageRatioThreshold;
    assertPositiveFinite(wallHeightM, 'wallHeightM');
    assertFiniteMin(rubbleCrestOffsetM, 0, 'rubbleCrestOffsetM');
    assertFiniteMin(sillHeightM, 0, 'sillHeightM');
    assertFiniteMin(seepageCoeff, 0, 'seepageCoeff');
    assertPositiveFinite(resilienceThreshold, 'resilienceThreshold');
    assertFiniteMin(velocitySquaredCoeff, 0, 'velocitySquaredCoeff');
    if (!Number.isFinite(damageRatioThreshold) || damageRatioThreshold <= 0 || damageRatioThreshold > 1) {
      throw new RangeError(`damageRatioThreshold must be in (0, 1], got ${damageRatioThreshold}.`);
    }

    const footprintSet = new Set<number>();
    let zSum = 0;
    for (const [x, y] of spec.footprintCells) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= nx || y < 0 || y >= ny) {
        throw new RangeError(`Building ${spec.id} cell (${x}, ${y}) outside [0..${nx - 1}] x [0..${ny - 1}].`);
      }
      const idx = cellIndex(nx, x, y);
      if (footprintSet.has(idx)) continue;
      if ((arena.buildingId[idx] ?? NO_BUILDING) !== NO_BUILDING) {
        throw new RangeError(`Cell (${x}, ${y}) is already occupied by building ${arena.buildingId[idx]}.`);
      }
      footprintSet.add(idx);
      zSum += arena.z[idx] ?? 0;
    }

    const footprintIndices = Uint32Array.from(footprintSet);
    const floorElevationM = spec.floorElevationM ?? zSum / footprintIndices.length;
    if (!Number.isFinite(floorElevationM)) throw new RangeError(`Invalid floorElevationM for building ${spec.id}.`);

    const cellarDepthM = spec.cellarDepthM ?? (spec.hasCellar === false ? 0 : def.cellarDepthM);
    assertFiniteMin(cellarDepthM, 0, 'cellarDepthM');
    const cellarCapacityM3 =
      spec.cellarCapacityM3 ?? (spec.hasCellar === false ? 0 : footprintIndices.length * cellArea * cellarDepthM);
    assertFiniteMin(cellarCapacityM3, 0, 'cellarCapacityM3');
    const initialCellarVolumeM3 = spec.initialCellarVolumeM3 ?? 0;
    assertFiniteMin(initialCellarVolumeM3, 0, 'initialCellarVolumeM3');
    if (initialCellarVolumeM3 > cellarCapacityM3) {
      throw new RangeError(`initialCellarVolumeM3 (${initialCellarVolumeM3}) exceeds cellarCapacityM3 (${cellarCapacityM3}).`);
    }

    for (let i = 0; i < footprintIndices.length; i++) arena.buildingId[footprintIndices[i]!] = spec.id;
    const perimeterFaces = collectPerimeterFaces(
      arena, system, footprintIndices, footprintSet, floorElevationM, wallHeightM, rubbleCrestOffsetM,
    );

    const state: BuildingState = {
      id: spec.id, occupancy, stories, floorElevationM, footprintIndices, perimeterFaces,
      cellarCapacityM3, initialCellarVolumeM3, sillHeightM, seepageCoeff, resilienceThreshold,
      velocitySquaredCoeff, damageRatioThreshold, cellarVolumeM3: initialCellarVolumeM3,
      structuralState: 'intact', collapsedAtSec: null, lastFloodLoad: 0, maxFloodLoad: 0,
      maxAdjacentDepthM: 0, maxAdjacentSpeedMs: 0,
    };
    system.buildings.push(state);
    system.byId.set(spec.id, state);
  }
  return system;
}

/** Restores pre-building barrierX/barrierY and clears arena.buildingId for all registered buildings. */
export function clearBuildingSystem(arena: SimStateArena, system: BuildingSystem): void {
  for (const b of system.buildings) {
    for (let i = 0; i < b.footprintIndices.length; i++) arena.buildingId[b.footprintIndices[i]!] = NO_BUILDING;
  }
  for (const [fIdx, crest] of system.baseBarriersX) arena.barrierX[fIdx] = crest;
  for (const [fIdx, crest] of system.baseBarriersY) arena.barrierY[fIdx] = crest;
  system.buildings.length = 0;
  system.byId.clear();
  system.baseBarriersX.clear();
  system.baseBarriersY.clear();
}

/** Restores all buildings to intact state, re-raising perimeter walls and resetting virtual cellars. */
export function resetBuildingSystem(arena: SimStateArena, system: BuildingSystem): void {
  for (const [fIdx, crest] of system.baseBarriersX) arena.barrierX[fIdx] = crest;
  for (const [fIdx, crest] of system.baseBarriersY) arena.barrierY[fIdx] = crest;
  for (const b of system.buildings) {
    b.structuralState = 'intact'; b.collapsedAtSec = null; b.cellarVolumeM3 = b.initialCellarVolumeM3;
    b.lastFloodLoad = 0; b.maxFloodLoad = 0; b.maxAdjacentDepthM = 0; b.maxAdjacentSpeedMs = 0;
    for (const f of b.perimeterFaces) {
      const barriers = f.axis === 'x' ? arena.barrierX : arena.barrierY;
      barriers[f.faceIndex] = Math.max(barriers[f.faceIndex] ?? NO_BARRIER, f.wallCrestM);
    }
  }
}
