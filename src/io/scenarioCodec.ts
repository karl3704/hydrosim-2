import { compileBoundaries } from '../core/hydro/boundaries';
import { compileGauges } from '../core/hydro/gauges';
import { validateHyetograph } from '../core/hydro/hyetograph';
import { validateGridConfig, type GridConfig } from '../core/state/arena';
import { getSoilMaterial, type SoilLayerTemplate } from '../core/state/soilProfiles';
import { VEGETATION_SPECS, type Season } from '../core/state/vegetationSpecs';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from './rasterEncoding';
import { extractScenarioFromArena, type ScenarioExtractMetadata } from './scenarioExtract';
import { hydrateScenarioToArena, type HydratedScenario } from './scenarioHydrate';
import {
  SCENARIO_SCHEMA_VERSION,
  type BuildingRecordV1,
  type DefenceRecordV1,
  type LocalizedText,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
  type ScenarioProvenance,
  type ScenarioRastersV1,
  type ScenarioV2Data,
  type ScenarioWaterTableInit,
} from './scenarioTypes';

export {
  SCENARIO_SCHEMA_VERSION,
  extractScenarioFromArena,
  hydrateScenarioToArena,
  type BuildingRecordV1,
  type DefenceRecordV1,
  type HydratedScenario,
  type LocalizedText,
  type ScenarioBarrierEntry,
  type ScenarioExtractMetadata,
  type ScenarioFileV1,
  type ScenarioProvenance,
  type ScenarioRastersV1,
  type ScenarioV2Data,
  type ScenarioWaterTableInit,
};

const VALID_SEASONS = new Set<string>(['spring', 'summer', 'autumn', 'winter']);
const VALID_PROVENANCE_SOURCES = new Set<string>(['procedural', 'open-data', 'local-lidar']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
  return v;
}

function validateLocalizedText(v: unknown, field: string): void {
  if (!isRecord(v)) throw new TypeError(`${field} must be an object with { en, de }.`);
  assertNonEmptyString(v.en, `${field}.en`);
  assertNonEmptyString(v.de, `${field}.de`);
}

function validateSoilColumn(raw: unknown, nLayers: number, field: string): void {
  if (!Array.isArray(raw) || raw.length !== nLayers) {
    throw new RangeError(`${field} must be an array of ${nLayers} soil layers.`);
  }
  for (let i = 0; i < raw.length; i++) {
    const layer = raw[i] as Partial<SoilLayerTemplate>;
    if (!isRecord(layer)) throw new TypeError(`${field}[${i}] must be an object.`);
    getSoilMaterial(Number(layer.materialId));
    if (typeof layer.thicknessM !== 'number' || !Number.isFinite(layer.thicknessM) || layer.thicknessM <= 0) {
      throw new RangeError(`${field}[${i}].thicknessM must be finite > 0.`);
    }
    if (
      layer.porosity !== undefined &&
      (typeof layer.porosity !== 'number' || !Number.isFinite(layer.porosity) || layer.porosity <= 0 || layer.porosity > 1)
    ) {
      throw new RangeError(`${field}[${i}].porosity must be in (0, 1].`);
    }
    if (layer.ks !== undefined && (typeof layer.ks !== 'number' || !Number.isFinite(layer.ks) || layer.ks < 0)) {
      throw new RangeError(`${field}[${i}].ks must be finite >= 0.`);
    }
    if (
      layer.initialSaturation !== undefined &&
      (typeof layer.initialSaturation !== 'number' ||
        !Number.isFinite(layer.initialSaturation) ||
        layer.initialSaturation < 0 ||
        layer.initialSaturation > 1)
    ) {
      throw new RangeError(`${field}[${i}].initialSaturation must be in [0, 1].`);
    }
  }
}

function validateBarriers(raw: unknown, maxX: number, maxY: number, field: string): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) throw new TypeError(`${field} must be an array.`);
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if (!isRecord(b)) throw new TypeError(`${field}[${i}] must be an object.`);
    if (typeof b.x !== 'number' || !Number.isInteger(b.x) || b.x < 0 || b.x > maxX) {
      throw new RangeError(`${field}[${i}].x must be integer in [0, ${maxX}].`);
    }
    if (typeof b.y !== 'number' || !Number.isInteger(b.y) || b.y < 0 || b.y > maxY) {
      throw new RangeError(`${field}[${i}].y must be integer in [0, ${maxY}].`);
    }
    if (typeof b.crestM !== 'number' || !Number.isFinite(b.crestM)) {
      throw new RangeError(`${field}[${i}].crestM must be finite.`);
    }
  }
}

function validateWaterTableInit(raw: unknown): void {
  if (!isRecord(raw)) throw new TypeError('waterTableInit must be an object.');
  if (typeof raw.enabled !== 'boolean') throw new TypeError('waterTableInit.enabled must be boolean.');
  if (typeof raw.depthBelowSurfaceM !== 'number' || !Number.isFinite(raw.depthBelowSurfaceM) || raw.depthBelowSurfaceM < 0) {
    throw new RangeError('waterTableInit.depthBelowSurfaceM must be finite >= 0.');
  }
  if (
    raw.seedRiverDepthM !== undefined &&
    (typeof raw.seedRiverDepthM !== 'number' || !Number.isFinite(raw.seedRiverDepthM) || raw.seedRiverDepthM < 0)
  ) {
    throw new RangeError('waterTableInit.seedRiverDepthM must be finite >= 0.');
  }
  if (
    raw.smoothingLengthM !== undefined &&
    (typeof raw.smoothingLengthM !== 'number' || !Number.isFinite(raw.smoothingLengthM) || raw.smoothingLengthM < 0)
  ) {
    throw new RangeError('waterTableInit.smoothingLengthM must be finite >= 0.');
  }
  if (
    raw.spinUpSteps !== undefined &&
    (typeof raw.spinUpSteps !== 'number' || !Number.isInteger(raw.spinUpSteps) || raw.spinUpSteps < 0)
  ) {
    throw new RangeError('waterTableInit.spinUpSteps must be integer >= 0.');
  }
}

function validateRasters(rasters: unknown, grid: GridConfig, altSoilCount: number): void {
  if (!isRecord(rasters)) throw new TypeError('rasters must be an object.');
  const cellCount = grid.nx * grid.ny;
  if (typeof rasters.elevationB64 !== 'string') throw new TypeError('rasters.elevationB64 must be a Base64 string.');
  decodeFloat32Base64(rasters.elevationB64, cellCount, 'rasters.elevationB64');

  if (rasters.landuseRle !== undefined) {
    decodeUint8Rle(rasters.landuseRle as readonly number[], cellCount, 'rasters.landuseRle');
  }
  if (rasters.vegTypeRle !== undefined) {
    decodeUint8Rle(rasters.vegTypeRle as readonly number[], cellCount, 'rasters.vegTypeRle', VEGETATION_SPECS.length - 1);
  }
  if (rasters.vegAgeRle !== undefined) {
    decodeFloat32Rle(rasters.vegAgeRle as readonly number[], cellCount, 'rasters.vegAgeRle', 0);
  }
  if (rasters.soilProfileIndexRle !== undefined) {
    decodeUint8Rle(rasters.soilProfileIndexRle as readonly number[], cellCount, 'rasters.soilProfileIndexRle', altSoilCount);
  }
  if (rasters.initialDepthB64 !== undefined) {
    if (typeof rasters.initialDepthB64 !== 'string') throw new TypeError('rasters.initialDepthB64 must be a Base64 string.');
    const h = decodeFloat32Base64(rasters.initialDepthB64, cellCount, 'rasters.initialDepthB64');
    for (let i = 0; i < h.length; i++) {
      if (h[i]! < 0) throw new RangeError(`rasters.initialDepthB64 contains negative depth at index ${i}.`);
    }
  }
  validateBarriers(rasters.barriersX, grid.nx, grid.ny - 1, 'rasters.barriersX');
  validateBarriers(rasters.barriersY, grid.nx - 1, grid.ny, 'rasters.barriersY');
}

/** Validates an untrusted JSON object against the ScenarioFileV1 specification. */
export function validateScenarioFileV1(raw: unknown): ScenarioFileV1 {
  if (!isRecord(raw)) throw new TypeError('ScenarioFileV1 root must be a JSON object.');
  if (raw.schemaVersion !== SCENARIO_SCHEMA_VERSION) {
    throw new RangeError(`Unsupported ScenarioFile schemaVersion: ${String(raw.schemaVersion)} (expected 1).`);
  }
  assertNonEmptyString(raw.id, 'id');
  validateLocalizedText(raw.name, 'name');
  validateLocalizedText(raw.description, 'description');

  if (!isRecord(raw.grid)) throw new TypeError('grid must be an object.');
  const grid = raw.grid as unknown as GridConfig;
  validateGridConfig(grid);

  if (typeof raw.season !== 'string' || !VALID_SEASONS.has(raw.season)) {
    throw new RangeError(`Invalid season "${String(raw.season)}".`);
  }
  validateSoilColumn(raw.soilTemplates, grid.nLayers, 'soilTemplates');

  let altSoilCount = 0;
  if (raw.soilProfiles !== undefined) {
    if (!Array.isArray(raw.soilProfiles) || raw.soilProfiles.length > 255) {
      throw new RangeError('soilProfiles must be an array of at most 255 soil columns.');
    }
    altSoilCount = raw.soilProfiles.length;
    for (let i = 0; i < raw.soilProfiles.length; i++) {
      validateSoilColumn(raw.soilProfiles[i], grid.nLayers, `soilProfiles[${i}]`);
    }
  }

  validateRasters(raw.rasters, grid, altSoilCount);

  if (!Array.isArray(raw.boundaries)) throw new TypeError('boundaries must be an array.');
  compileBoundaries(grid, raw.boundaries as ScenarioFileV1['boundaries']);
  if (!Array.isArray(raw.gauges)) throw new TypeError('gauges must be an array.');
  compileGauges(grid, raw.gauges as ScenarioFileV1['gauges']);
  validateHyetograph(raw.hyetograph as ScenarioFileV1['hyetograph']);
  validateWaterTableInit(raw.waterTableInit);

  if (raw.provenance !== undefined) {
    if (!isRecord(raw.provenance)) throw new TypeError('provenance must be an object.');
    if (typeof raw.provenance.source !== 'string' || !VALID_PROVENANCE_SOURCES.has(raw.provenance.source)) {
      throw new RangeError(`Invalid provenance.source "${String(raw.provenance.source)}".`);
    }
    if (typeof raw.provenance.manualEditsApplied !== 'boolean') {
      throw new TypeError('provenance.manualEditsApplied must be boolean.');
    }
  }
  return raw as unknown as ScenarioFileV1;
}

/** Validates and serializes a ScenarioFileV1 to compact or pretty-printed JSON. */
export function serializeScenario(scenario: ScenarioFileV1, pretty = false): string {
  validateScenarioFileV1(scenario);
  return JSON.stringify(scenario, null, pretty ? 2 : undefined);
}

/** Parses and strictly validates a ScenarioFileV1 JSON string. */
export function deserializeScenario(json: string): ScenarioFileV1 {
  if (typeof json !== 'string') throw new TypeError('Scenario JSON input must be a string.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SyntaxError(`Invalid ScenarioFileV1 JSON: ${detail}`);
  }
  return validateScenarioFileV1(parsed);
}

export type ScenarioSeason = Season;
