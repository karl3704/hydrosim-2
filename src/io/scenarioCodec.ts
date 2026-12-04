import { compileBoundaries } from '../core/hydro/boundaries';
import { compileGauges } from '../core/hydro/gauges';
import { validateHyetograph } from '../core/hydro/hyetograph';
import { validateGridConfig, type GridConfig } from '../core/state/arena';
import { VEGETATION_SPECS, type Season } from '../core/state/vegetationSpecs';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from './rasterEncoding';
import { decodeScenarioDomainMask, validateScenarioDomain } from './scenarioDomain';
import { extractScenarioFromArena, type ScenarioExtractMetadata } from './scenarioExtract';
import { hydrateScenarioToArena, type HydratedScenario } from './scenarioHydrate';
import {
  SCENARIO_SCHEMA_VERSION,
  type BuildingRecordV1,
  type DefenceFaceRecordV1,
  type DefenceRecordV1,
  type LocalizedText,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
  type ScenarioProvenance,
  type ScenarioRastersV1,
  type ScenarioV2Data,
  type ScenarioWaterTableInit,
} from './scenarioTypes';
import {
  SCENARIO_LIMITS,
  assertBoundedString,
  isRecord,
  validateBoundariesStructure,
  validateGaugesStructure,
  validateHyetographBounds,
  validateLocalizedText,
  validateProvenance,
  validateSoilColumn,
  validateV2Data,
  validateWaterTableInit,
} from './scenarioValidators';

export {
  SCENARIO_LIMITS,
  SCENARIO_SCHEMA_VERSION,
  extractScenarioFromArena,
  hydrateScenarioToArena,
  type BuildingRecordV1,
  type DefenceFaceRecordV1,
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
    decodeFloat32Rle(
      rasters.vegAgeRle as readonly number[],
      cellCount,
      'rasters.vegAgeRle',
      0,
      SCENARIO_LIMITS.maxVegAgeYears,
    );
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

/** Validates an untrusted JSON object against the full ScenarioFileV1 trust-boundary contract. */
export function validateScenarioFileV1(raw: unknown): ScenarioFileV1 {
  if (!isRecord(raw)) throw new TypeError('ScenarioFileV1 root must be a JSON object.');
  if (raw.schemaVersion !== SCENARIO_SCHEMA_VERSION) {
    throw new RangeError(`Unsupported ScenarioFile schemaVersion: ${String(raw.schemaVersion)} (expected 1).`);
  }
  assertBoundedString(raw.id, 'id');
  validateLocalizedText(raw.name, 'name');
  validateLocalizedText(raw.description, 'description');

  if (!isRecord(raw.grid)) throw new TypeError('grid must be an object.');
  const grid = raw.grid as unknown as GridConfig;
  validateGridConfig(grid);
  if (grid.dx > SCENARIO_LIMITS.maxGridDxM) {
    throw new RangeError(`grid.dx (${grid.dx}) exceeds maximum of ${SCENARIO_LIMITS.maxGridDxM} m.`);
  }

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
  validateBoundariesStructure(raw.boundaries);
  // The map shape first: inflows through its wall (Session 25.3) are checked against the mask.
  validateScenarioDomain(raw.domain, grid);
  const domainMask = raw.domain === undefined ? null
    : decodeScenarioDomainMask(raw.domain as ScenarioFileV1['domain'] & object, grid.nx * grid.ny);
  compileBoundaries(grid, raw.boundaries as ScenarioFileV1['boundaries'], domainMask);
  validateGaugesStructure(raw.gauges);
  compileGauges(grid, raw.gauges as ScenarioFileV1['gauges']);
  validateHyetographBounds(raw.hyetograph);
  validateHyetograph(raw.hyetograph as ScenarioFileV1['hyetograph']);
  validateWaterTableInit(raw.waterTableInit);
  validateV2Data(raw.v2Data, grid);
  validateProvenance(raw.provenance);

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
