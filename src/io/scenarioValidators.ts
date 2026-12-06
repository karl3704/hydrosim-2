import { type GridConfig } from '../core/state/arena';
import { MAX_DRAINAGE_CAPACITY_MM_PER_HR } from '../core/hydro/urbanDrainage';
import { getSoilMaterial, type SoilLayerTemplate } from '../core/state/soilProfiles';
import { validateBoundaryEstimate } from './boundaryEstimate';
import { validateBuildingVisuals } from './scenarioBuildingVisuals';

export const SCENARIO_LIMITS = {
  maxStringLen: 200,
  maxSpinUpSteps: 500,
  maxHyetographSegments: 2_000,
  maxHyetographDurationSec: 30 * 86_400,
  maxLayerThicknessM: 50,
  maxVegAgeYears: 500,
  maxWaterTableDepthM: 500,
  maxSeedRiverDepthM: 100,
  maxSmoothingLengthM: 10_000,
  maxGridDxM: 1_000,
  maxBoundarySeriesPoints: 2_000,
  maxBuildingStories: 200,
  maxSnowInitMm: 50_000,
} as const;

const VALID_BOUNDARY_TYPES = new Set<string>(['wall', 'open', 'inflow', 'fixed_stage', 'free_outfall']);
const VALID_BOUNDARY_SIDES = new Set<string>(['N', 'S', 'E', 'W']);
const VALID_DEFENCE_KINDS = new Set<string>([
  'floodwall', 'levee', 'mobile_barrier', 'retention_basin', 'afforestation', 'pump',
]);
const VALID_BUILDING_OCCUPANCIES = new Set<string>(['residential', 'commercial', 'industrial', 'infrastructure']);
const VALID_PROVENANCE_SOURCES = new Set<string>(['procedural', 'open-data', 'local-lidar']);
const VALID_LAYER_SOURCES = new Set<string>([
  'terrarium', 'copernicus-glo30', 'local-lidar', 'osm', 'slope-default',
  'soilgrids', 'regional', 'manual', 'open-meteo', 'default-storm',
]);
const LAYER_SOURCE_KEYS = new Set<string>(['elevation', 'landuse', 'soil', 'rainfall']);

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function assertBoundedString(v: unknown, field: string, maxLen = SCENARIO_LIMITS.maxStringLen): string {
  if (typeof v !== 'string' || v.trim().length === 0) throw new TypeError(`${field} must be a non-empty string.`);
  if (v.length > maxLen) throw new RangeError(`${field} exceeds maximum length of ${maxLen} characters.`);
  return v;
}

function assertFiniteRange(v: unknown, min: number, max: number, field: string, exclusiveMin = false): void {
  const below = exclusiveMin ? (v as number) <= min : (v as number) < min;
  if (typeof v !== 'number' || !Number.isFinite(v) || below || v > max) {
    throw new RangeError(`${field} must be finite in ${exclusiveMin ? '(' : '['}${min}, ${max}].`);
  }
}

function assertIntRange(v: unknown, min: number, max: number, field: string): void {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new RangeError(`${field} must be integer in [${min}, ${max}].`);
  }
}

export function validateLocalizedText(v: unknown, field: string): void {
  if (!isRecord(v)) throw new TypeError(`${field} must be an object with { en, de }.`);
  assertBoundedString(v.en, `${field}.en`);
  assertBoundedString(v.de, `${field}.de`);
}

export function validateSoilColumn(raw: unknown, nLayers: number, field: string): void {
  if (!Array.isArray(raw) || raw.length !== nLayers) {
    throw new RangeError(`${field} must be an array of ${nLayers} soil layers.`);
  }
  for (let i = 0; i < raw.length; i++) {
    const layer = raw[i] as Partial<SoilLayerTemplate>;
    if (!isRecord(layer)) throw new TypeError(`${field}[${i}] must be an object.`);
    getSoilMaterial(Number(layer.materialId));
    assertFiniteRange(layer.thicknessM, 0, SCENARIO_LIMITS.maxLayerThicknessM, `${field}[${i}].thicknessM`, true);
    if (layer.porosity !== undefined) assertFiniteRange(layer.porosity, 0, 1, `${field}[${i}].porosity`, true);
    if (layer.ks !== undefined) assertFiniteRange(layer.ks, 0, Number.POSITIVE_INFINITY, `${field}[${i}].ks`);
    if (layer.initialSaturation !== undefined) assertFiniteRange(layer.initialSaturation, 0, 1, `${field}[${i}].initialSaturation`);
  }
}

export function validateBoundariesStructure(raw: unknown): void {
  if (!Array.isArray(raw)) throw new TypeError('boundaries must be an array.');
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if (!isRecord(b)) throw new TypeError(`boundaries[${i}] must be an object.`);
    if (typeof b.side !== 'string' || !VALID_BOUNDARY_SIDES.has(b.side)) {
      throw new RangeError(`boundaries[${i}].side "${String(b.side)}" is invalid.`);
    }
    if (typeof b.type !== 'string' || !VALID_BOUNDARY_TYPES.has(b.type)) {
      throw new RangeError(`boundaries[${i}].type "${String(b.type)}" is invalid.`);
    }
    if (b.series !== undefined) {
      if (!Array.isArray(b.series)) throw new TypeError(`boundaries[${i}].series must be an array.`);
      if (b.series.length > SCENARIO_LIMITS.maxBoundarySeriesPoints) {
        throw new RangeError(`boundaries[${i}].series exceeds max ${SCENARIO_LIMITS.maxBoundarySeriesPoints} points.`);
      }
      for (let j = 0; j < b.series.length; j++) {
        if (!isRecord(b.series[j])) throw new TypeError(`boundaries[${i}].series[${j}] must be an object.`);
      }
    }
    if (b.wallCells !== undefined && (!Array.isArray(b.wallCells) || b.wallCells.length > 64)) {
      throw new RangeError(`boundaries[${i}].wallCells must be an array of at most 64 cells.`);
    }
    validateBoundaryEstimate(b.estimate, `boundaries[${i}].estimate`);
  }
}

export function validateGaugesStructure(raw: unknown): void {
  if (!Array.isArray(raw)) throw new TypeError('gauges must be an array.');
  for (let i = 0; i < raw.length; i++) {
    const g = raw[i];
    if (!isRecord(g)) throw new TypeError(`gauges[${i}] must be an object.`);
    assertBoundedString(g.id, `gauges[${i}].id`);
    assertBoundedString(g.labelKey, `gauges[${i}].labelKey`);
    if (!Array.isArray(g.cellsA) || g.cellsA.length !== 2) throw new TypeError(`gauges[${i}].cellsA must be [x, y].`);
    if (!Array.isArray(g.cellsB) || g.cellsB.length !== 2) throw new TypeError(`gauges[${i}].cellsB must be [x, y].`);
  }
}

export function validateHyetographBounds(raw: unknown): void {
  if (!isRecord(raw) || !Array.isArray(raw.segments)) throw new TypeError('hyetograph.segments must be an array.');
  if (raw.segments.length > SCENARIO_LIMITS.maxHyetographSegments) {
    throw new RangeError(`hyetograph.segments exceeds maximum of ${SCENARIO_LIMITS.maxHyetographSegments}.`);
  }
  let totalDurationSec = 0;
  for (let i = 0; i < raw.segments.length; i++) {
    const seg = raw.segments[i];
    if (!isRecord(seg)) throw new TypeError(`hyetograph.segments[${i}] must be an object.`);
    if (typeof seg.durationSec === 'number' && Number.isFinite(seg.durationSec) && seg.durationSec > 0) {
      totalDurationSec += seg.durationSec;
    }
  }
  if (totalDurationSec > SCENARIO_LIMITS.maxHyetographDurationSec) {
    throw new RangeError(`hyetograph total duration (${totalDurationSec}s) exceeds maximum of 30 days.`);
  }
}

export function validateWaterTableInit(raw: unknown): void {
  if (!isRecord(raw)) throw new TypeError('waterTableInit must be an object.');
  if (typeof raw.enabled !== 'boolean') throw new TypeError('waterTableInit.enabled must be boolean.');
  assertFiniteRange(raw.depthBelowSurfaceM, 0, SCENARIO_LIMITS.maxWaterTableDepthM, 'waterTableInit.depthBelowSurfaceM');
  if (raw.seedRiverDepthM !== undefined) {
    assertFiniteRange(raw.seedRiverDepthM, 0, SCENARIO_LIMITS.maxSeedRiverDepthM, 'waterTableInit.seedRiverDepthM');
  }
  if (raw.smoothingLengthM !== undefined) {
    assertFiniteRange(raw.smoothingLengthM, 0, SCENARIO_LIMITS.maxSmoothingLengthM, 'waterTableInit.smoothingLengthM');
  }
  if (raw.spinUpSteps !== undefined) {
    assertIntRange(raw.spinUpSteps, 0, SCENARIO_LIMITS.maxSpinUpSteps, 'waterTableInit.spinUpSteps');
  }
}

function validateCoordPair(pair: unknown, maxX: number, maxY: number, field: string, rejectCorner = false): void {
  if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError(`${field} must be a [x, y] pair.`);
  const [x, y] = pair as [unknown, unknown];
  assertIntRange(x, 0, maxX, `${field}[0]`);
  assertIntRange(y, 0, maxY, `${field}[1]`);
  if (rejectCorner && x === maxX && y === maxY) {
    throw new RangeError(`${field} [${x as number}, ${y as number}] is not a valid cell or face index.`);
  }
}

function validateDefenceFaceList(faces: unknown, field: string, grid: GridConfig): void {
  if (!Array.isArray(faces)) throw new TypeError(`${field} must be an array.`);
  for (let j = 0; j < faces.length; j++) {
    const f = faces[j];
    if (!isRecord(f)) throw new TypeError(`${field}[${j}] must be an object.`);
    if (f.axis !== 'x' && f.axis !== 'y') throw new RangeError(`${field}[${j}].axis must be "x" or "y".`);
    assertIntRange(f.x, 0, f.axis === 'x' ? grid.nx : grid.nx - 1, `${field}[${j}].x`);
    assertIntRange(f.y, 0, f.axis === 'x' ? grid.ny - 1 : grid.ny, `${field}[${j}].y`);
    if (f.crestM !== undefined && (typeof f.crestM !== 'number' || !Number.isFinite(f.crestM))) {
      throw new RangeError(`${field}[${j}].crestM must be finite.`);
    }
  }
}

function validateDefenceRecord(raw: unknown, i: number, grid: GridConfig): void {
  if (!isRecord(raw)) throw new TypeError(`v2Data.defences[${i}] must be an object.`);
  assertBoundedString(raw.id, `v2Data.defences[${i}].id`);
  if (typeof raw.kind !== 'string' || !VALID_DEFENCE_KINDS.has(raw.kind)) {
    throw new RangeError(`v2Data.defences[${i}].kind "${String(raw.kind)}" is invalid.`);
  }
  if (raw.crestM !== undefined && (typeof raw.crestM !== 'number' || !Number.isFinite(raw.crestM))) {
    throw new RangeError(`v2Data.defences[${i}].crestM must be finite.`);
  }
  if (raw.heightAboveBedM !== undefined) {
    assertFiniteRange(raw.heightAboveBedM, 0, 500, `v2Data.defences[${i}].heightAboveBedM`, true);
  }
  if (raw.deployed !== undefined && typeof raw.deployed !== 'boolean') {
    throw new TypeError(`v2Data.defences[${i}].deployed must be boolean.`);
  }
  if (raw.deploymentCount !== undefined) {
    assertIntRange(raw.deploymentCount, 0, 10_000, `v2Data.defences[${i}].deploymentCount`);
  }
  if (raw.capexOverrideEur !== undefined) {
    assertFiniteRange(raw.capexOverrideEur, 0, Number.POSITIVE_INFINITY, `v2Data.defences[${i}].capexOverrideEur`);
  }
  if (raw.annualOpexOverrideEur !== undefined) {
    assertFiniteRange(raw.annualOpexOverrideEur, 0, Number.POSITIVE_INFINITY, `v2Data.defences[${i}].annualOpexOverrideEur`);
  }
  const isAreaKind = raw.kind === 'retention_basin' || raw.kind === 'afforestation';
  if (raw.cells !== undefined) {
    if (!Array.isArray(raw.cells)) throw new TypeError(`v2Data.defences[${i}].cells must be an array.`);
    const maxX = isAreaKind ? grid.nx - 1 : grid.nx;
    const maxY = isAreaKind ? grid.ny - 1 : grid.ny;
    for (let j = 0; j < raw.cells.length; j++) {
      validateCoordPair(raw.cells[j], maxX, maxY, `v2Data.defences[${i}].cells[${j}]`, !isAreaKind);
    }
  } else if (isAreaKind) {
    throw new TypeError(`v2Data.defences[${i}].cells is required for "${raw.kind}".`);
  }
  if (isAreaKind && Array.isArray(raw.cells) && raw.cells.length === 0) {
    throw new RangeError(`v2Data.defences[${i}].cells cannot be empty for "${raw.kind}".`);
  }
  if (raw.faces !== undefined) validateDefenceFaceList(raw.faces, `v2Data.defences[${i}].faces`, grid);
  if (raw.weirFaces !== undefined) validateDefenceFaceList(raw.weirFaces, `v2Data.defences[${i}].weirFaces`, grid);
  if (raw.kind === 'retention_basin') {
    assertFiniteRange(raw.excavationDepthM, 0, 500, `v2Data.defences[${i}].excavationDepthM`, true);
  } else if (raw.excavationDepthM !== undefined) {
    assertFiniteRange(raw.excavationDepthM, 0, 500, `v2Data.defences[${i}].excavationDepthM`);
  }
  if (raw.vegType !== undefined) assertIntRange(raw.vegType, 0, 7, `v2Data.defences[${i}].vegType`);
  if (raw.vegAgeYears !== undefined) {
    assertFiniteRange(raw.vegAgeYears, 0, SCENARIO_LIMITS.maxVegAgeYears, `v2Data.defences[${i}].vegAgeYears`);
  }
}

export function validateV2Data(raw: unknown, grid: GridConfig): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) throw new TypeError('v2Data must be an object.');

  if (!Array.isArray(raw.buildings)) throw new TypeError('v2Data.buildings must be an array.');
  for (let i = 0; i < raw.buildings.length; i++) {
    const b = raw.buildings[i];
    if (!isRecord(b)) throw new TypeError(`v2Data.buildings[${i}] must be an object.`);
    assertIntRange(b.id, 0, Number.MAX_SAFE_INTEGER, `v2Data.buildings[${i}].id`);
    if (!Array.isArray(b.footprintCells) || b.footprintCells.length === 0) {
      throw new TypeError(`v2Data.buildings[${i}].footprintCells must be a non-empty array.`);
    }
    for (let j = 0; j < b.footprintCells.length; j++) {
      validateCoordPair(b.footprintCells[j], grid.nx - 1, grid.ny - 1, `v2Data.buildings[${i}].footprintCells[${j}]`);
    }
    if (typeof b.floorElevationM !== 'number' || !Number.isFinite(b.floorElevationM)) {
      throw new RangeError(`v2Data.buildings[${i}].floorElevationM must be finite.`);
    }
    assertIntRange(b.stories, 1, SCENARIO_LIMITS.maxBuildingStories, `v2Data.buildings[${i}].stories`);
    if (typeof b.occupancy !== 'string' || !VALID_BUILDING_OCCUPANCIES.has(b.occupancy)) {
      throw new RangeError(`v2Data.buildings[${i}].occupancy "${String(b.occupancy)}" is invalid.`);
    }
    validateBuildingVisuals(b, i, grid);
  }

  if (!Array.isArray(raw.defences)) throw new TypeError('v2Data.defences must be an array.');
  for (let i = 0; i < raw.defences.length; i++) validateDefenceRecord(raw.defences[i], i, grid);
  if (raw.snowInitMm !== undefined) assertFiniteRange(raw.snowInitMm, 0, SCENARIO_LIMITS.maxSnowInitMm, 'v2Data.snowInitMm');
  if (raw.snowRefElevationM !== undefined) assertFiniteRange(raw.snowRefElevationM, -500, 10_000, 'v2Data.snowRefElevationM');
  if (raw.drainage !== undefined) {
    if (!isRecord(raw.drainage)) throw new TypeError('v2Data.drainage must be an object.');
    assertFiniteRange(raw.drainage.capacityMmPerHr, 0, MAX_DRAINAGE_CAPACITY_MM_PER_HR, 'v2Data.drainage.capacityMmPerHr');
  }
}

export function validateProvenance(raw: unknown): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) throw new TypeError('provenance must be an object.');
  if (typeof raw.source !== 'string' || !VALID_PROVENANCE_SOURCES.has(raw.source)) {
    throw new RangeError(`Invalid provenance.source "${String(raw.source)}".`);
  }
  if (raw.crs !== undefined) assertBoundedString(raw.crs, 'provenance.crs');
  if (typeof raw.manualEditsApplied !== 'boolean') throw new TypeError('provenance.manualEditsApplied must be boolean.');
  if (raw.layerSources === undefined) return;
  if (!isRecord(raw.layerSources)) throw new TypeError('provenance.layerSources must be an object.');
  for (const [key, val] of Object.entries(raw.layerSources)) {
    if (!LAYER_SOURCE_KEYS.has(key) || typeof val !== 'string' || !VALID_LAYER_SOURCES.has(val)) {
      throw new RangeError(`Invalid provenance.layerSources.${key} "${String(val)}".`);
    }
  }
}
