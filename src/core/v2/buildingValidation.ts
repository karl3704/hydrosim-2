import { NO_BUILDING, cellIndex, type SimStateArena } from '../state/arena';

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
  readonly cellarDepthM: number;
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
  readonly faceRefsX: Map<number, Array<{ readonly building: BuildingState; readonly face: BuildingPerimeterFace }>>;
  readonly faceRefsY: Map<number, Array<{ readonly building: BuildingState; readonly face: BuildingPerimeterFace }>>;
  readonly collapsedPitDepthByCell: Map<number, number>;
}

export interface ValidatedBuildingInput {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly stories: number;
  readonly footprintIndices: Uint32Array;
  readonly footprintSet: Set<number>;
  readonly floorElevationM: number;
  readonly wallHeightM: number;
  readonly rubbleCrestOffsetM: number;
  readonly cellarDepthM: number;
  readonly cellarCapacityM3: number;
  readonly initialCellarVolumeM3: number;
  readonly sillHeightM: number;
  readonly seepageCoeff: number;
  readonly resilienceThreshold: number;
  readonly velocitySquaredCoeff: number;
  readonly damageRatioThreshold: number;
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

/** Pure, side-effect-free validation for BuildingSpecs BEFORE mutating SimStateArena (P0-2). */
export function validateBuildingSpecs(
  arena: SimStateArena,
  specs: readonly BuildingSpec[],
  options: { readonly existingSystem?: BuildingSystem | null; readonly ignoreExistingArenaBuildings?: boolean } = {},
): ValidatedBuildingInput[] {
  const { nx, ny, dx } = arena.config;
  const cellArea = dx * dx;
  const existingSystem = options.existingSystem ?? null;
  const ignoreArenaIds = options.ignoreExistingArenaBuildings ?? false;
  const seenIds = new Set<number>(existingSystem ? existingSystem.byId.keys() : []);
  const claimedCells = new Map<number, number>();
  if (existingSystem) {
    for (const b of existingSystem.buildings) {
      for (let i = 0; i < b.footprintIndices.length; i++) claimedCells.set(b.footprintIndices[i]!, b.id);
    }
  }

  const validated: ValidatedBuildingInput[] = [];
  for (const spec of specs) {
    if (!Number.isInteger(spec.id) || spec.id < 0) throw new RangeError(`Building id must be integer >= 0, got ${spec.id}.`);
    if (seenIds.has(spec.id)) throw new RangeError(`Duplicate building id ${spec.id}.`);
    if (spec.footprintCells.length === 0) throw new RangeError(`Building ${spec.id} footprintCells cannot be empty.`);

    const occupancy: BuildingOccupancy = spec.occupancy ?? 'residential';
    const def = BUILDING_OCCUPANCY_DEFAULTS[occupancy];
    if (!def) throw new RangeError(`Invalid building occupancy "${String(occupancy)}".`);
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
      const claimedBy = claimedCells.get(idx);
      if (claimedBy !== undefined) throw new RangeError(`Cell (${x}, ${y}) is already occupied by building ${claimedBy}.`);
      if (!ignoreArenaIds && (arena.buildingId[idx] ?? NO_BUILDING) !== NO_BUILDING) {
        throw new RangeError(`Cell (${x}, ${y}) is already occupied by building ${arena.buildingId[idx]}.`);
      }
      footprintSet.add(idx);
      zSum += arena.z[idx] ?? 0;
    }

    const footprintIndices = Uint32Array.from(footprintSet);
    const floorElevationM = spec.floorElevationM ?? zSum / footprintIndices.length;
    if (!Number.isFinite(floorElevationM)) throw new RangeError(`Invalid floorElevationM for building ${spec.id}.`);

    const rawCellarDepth = spec.cellarDepthM ?? (spec.hasCellar === false ? 0 : def.cellarDepthM);
    assertFiniteMin(rawCellarDepth, 0, 'cellarDepthM');
    const footprintArea = footprintIndices.length * cellArea;
    const cellarCapacityM3 = spec.cellarCapacityM3 ?? (spec.hasCellar === false ? 0 : footprintArea * rawCellarDepth);
    assertFiniteMin(cellarCapacityM3, 0, 'cellarCapacityM3');
    const effectiveCellarDepthM = cellarCapacityM3 > 0 && footprintArea > 0 ? cellarCapacityM3 / footprintArea : 0;
    const initialCellarVolumeM3 = spec.initialCellarVolumeM3 ?? 0;
    assertFiniteMin(initialCellarVolumeM3, 0, 'initialCellarVolumeM3');
    if (initialCellarVolumeM3 > cellarCapacityM3) {
      throw new RangeError(`initialCellarVolumeM3 (${initialCellarVolumeM3}) exceeds cellarCapacityM3 (${cellarCapacityM3}).`);
    }

    seenIds.add(spec.id);
    for (let i = 0; i < footprintIndices.length; i++) claimedCells.set(footprintIndices[i]!, spec.id);
    validated.push({
      id: spec.id, occupancy, stories, footprintIndices, footprintSet, floorElevationM,
      wallHeightM, rubbleCrestOffsetM, cellarDepthM: effectiveCellarDepthM, cellarCapacityM3,
      initialCellarVolumeM3, sillHeightM, seepageCoeff, resilienceThreshold,
      velocitySquaredCoeff, damageRatioThreshold,
    });
  }
  return validated;
}
