import { type BoundarySpec } from '../core/engine/computeBackend';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import {
  createGridConfig,
  DEFAULT_SUBSURFACE_LAYERS,
  MAX_SUBSURFACE_LAYERS,
  MIN_SUBSURFACE_LAYERS,
} from '../core/state/arena';
import { DEFAULT_SOIL_PROFILES, type SoilLayerTemplate } from '../core/state/soilProfiles';
import { VEG_TYPES, type Season } from '../core/state/vegetationSpecs';
import {
  type LidarImportOptions,
  type LidarSourceFormat,
  type RawDemGrid,
} from './lidarDem';
import { resampleAndCropDem } from './lidarResample';
import { encodeFloat32Base64, encodeFloat32Rle, encodeUint8Rle } from './rasterEncoding';
import { validateScenarioFileV1 } from './scenarioCodec';
import { SCENARIO_SCHEMA_VERSION, type ScenarioFileV1 } from './scenarioTypes';
import { SCENARIO_LIMITS } from './scenarioValidators';
import { applySlopeAwareSoil } from './slopeSoil';

export interface LidarImportSummary {
  readonly sourceFormat: LidarSourceFormat;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly minElevationM: number;
  readonly maxElevationM: number;
  readonly nodataFilledCells: number;
  readonly crs?: string;
}

export interface LidarImportResult {
  readonly scenario: ScenarioFileV1;
  readonly summary: LidarImportSummary;
}

export const DEFAULT_LIDAR_STORM: StormHyetograph = Object.freeze({
  segments: [
    { durationSec: 1800, intensityMmPerHr: 45, tempC: 15 },
    { durationSec: 5400, intensityMmPerHr: 0, tempC: 15 },
  ],
});

function sanitizeDisplayName(filename?: string, explicitName?: string): string {
  const raw = (explicitName ?? filename ?? 'LiDAR Terrain').trim();
  const base = raw
    .replace(/^.*[/\\]/, '')
    .replace(/\.(?:geotiff|tiff|tif|asc|grd)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = base.length > 0 ? base : 'LiDAR Terrain';
  return safe.slice(0, 80);
}

function buildScenarioId(displayName: string, idPrefix = 'lidar'): string {
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const safePrefix = idPrefix.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'lidar';
  return `${safePrefix}-${slug || 'dem'}`;
}

function buildDefaultSoilColumn(nLayers: number): SoilLayerTemplate[] {
  const base = DEFAULT_SOIL_PROFILES.alluvialValley!.layers;
  const clamped = Math.max(MIN_SUBSURFACE_LAYERS, Math.min(MAX_SUBSURFACE_LAYERS, Math.round(nLayers)));
  const out: SoilLayerTemplate[] = [];
  for (let i = 0; i < clamped; i++) {
    const tpl = base[Math.min(i, base.length - 1)]!;
    out.push({ ...tpl, initialSaturation: 0.55 });
  }
  return out;
}

/** Classifies steep slopes (> ~30 deg) as bare rock/scree and gentler terrain as meadow/grassland. */
function buildSlopeLanduseRasters(elevation: Float32Array, nx: number, ny: number, dx: number) {
  const cellCount = nx * ny;
  const landuse = new Uint8Array(cellCount);
  const vegAge = new Float32Array(cellCount);
  const inv2Dx = 1 / (2 * dx);
  const steepSlopeThreshold = 0.58;

  for (let y = 0; y < ny; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < ny - 1 ? y + 1 : ny - 1;
    const rowOff = y * nx;
    for (let x = 0; x < nx; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < nx - 1 ? x + 1 : nx - 1;
      const dzdx = (elevation[rowOff + xp]! - elevation[rowOff + xm]!) * inv2Dx;
      const dzdy = (elevation[yp * nx + x]! - elevation[ym * nx + x]!) * inv2Dx;
      const slope = Math.hypot(dzdx, dzdy);
      const isSteep = slope > steepSlopeThreshold;
      landuse[rowOff + x] = isSteep ? VEG_TYPES.BARE : VEG_TYPES.GRASS;
      vegAge[rowOff + x] = isSteep ? 0 : 3;
    }
  }
  return { landuse, vegAge };
}

/** Places one automatic outlet gauge near the lowest border cell so the hydrograph works immediately. */
function buildAutoOutletGauge(elevation: Float32Array, nx: number, ny: number): GaugeStationSpec {
  let bestZ = Number.POSITIVE_INFINITY;
  let bestSide: 'N' | 'S' | 'E' | 'W' = 'E';
  let bestPos = Math.floor(ny / 2);

  for (let x = 1; x < nx - 1; x++) {
    const zN = elevation[x]!;
    if (zN < bestZ) { bestZ = zN; bestSide = 'N'; bestPos = x; }
    const zS = elevation[(ny - 1) * nx + x]!;
    if (zS < bestZ) { bestZ = zS; bestSide = 'S'; bestPos = x; }
  }
  for (let y = 1; y < ny - 1; y++) {
    const zW = elevation[y * nx]!;
    if (zW < bestZ) { bestZ = zW; bestSide = 'W'; bestPos = y; }
    const zE = elevation[y * nx + (nx - 1)]!;
    if (zE < bestZ) { bestZ = zE; bestSide = 'E'; bestPos = y; }
  }

  const inset = Math.min(3, Math.max(1, Math.floor(Math.min(nx, ny) / 8)));
  const halfSpan = Math.max(2, Math.min(6, Math.floor(Math.min(nx, ny) / 16)));
  if (bestSide === 'W' || bestSide === 'E') {
    const gx = bestSide === 'W' ? inset : nx - 1 - inset;
    const y0 = Math.max(1, bestPos - halfSpan);
    const y1 = Math.min(ny - 2, bestPos + halfSpan);
    return {
      id: 'lidar-outlet',
      labelKey: 'gauge.lidarOutlet',
      cellsA: bestSide === 'E' ? [gx, y0] : [gx, y1],
      cellsB: bestSide === 'E' ? [gx, y1] : [gx, y0],
    };
  }
  const gy = bestSide === 'N' ? inset : ny - 1 - inset;
  const x0 = Math.max(1, bestPos - halfSpan);
  const x1 = Math.min(nx - 2, bestPos + halfSpan);
  return {
    id: 'lidar-outlet',
    labelKey: 'gauge.lidarOutlet',
    cellsA: bestSide === 'S' ? [x1, gy] : [x0, gy],
    cellsB: bestSide === 'S' ? [x0, gy] : [x1, gy],
  };
}

function buildOpenDrainageBoundaries(nx: number, ny: number): BoundarySpec[] {
  return [
    { side: 'N', rangeStart: 0, rangeEnd: nx - 1, type: 'free_outfall' },
    { side: 'S', rangeStart: 0, rangeEnd: nx - 1, type: 'free_outfall' },
    { side: 'W', rangeStart: 0, rangeEnd: ny - 1, type: 'free_outfall' },
    { side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'free_outfall' },
  ];
}

function buildBoundedDescription(
  widthM: number,
  heightM: number,
  dx: number,
  minZ: number,
  maxZ: number,
  crs: string | undefined,
  lang: 'en' | 'de',
  source: 'local-lidar' | 'open-data',
): string {
  const crsPart = crs ? ` · ${crs}` : '';
  const lead =
    source === 'open-data'
      ? (lang === 'de' ? 'Importiertes Online-DGM' : 'Imported online DEM')
      : (lang === 'de' ? 'Importiertes LiDAR-Gelände' : 'Imported LiDAR terrain');
  const unitCell = lang === 'de' ? 'm/Zelle' : 'm/cell';
  const text = `${lead} (${Math.round(widthM)}×${Math.round(heightM)} m, ${dx.toFixed(1)} ${unitCell}, ${minZ.toFixed(0)}–${maxZ.toFixed(0)} m${crsPart}).`;
  return text.slice(0, SCENARIO_LIMITS.maxStringLen);
}

/** Converts a parsed RawDemGrid into a fully validated, playable ScenarioFileV1. */
export function buildScenarioFromDem(
  dem: RawDemGrid,
  options: LidarImportOptions = {},
): LidarImportResult {
  const resampled = resampleAndCropDem(dem, options);
  const { nx, ny, dx, elevation, minElevationM, maxElevationM, nodataFilledCells } = resampled;
  const nLayers = options.nLayers ?? DEFAULT_SUBSURFACE_LAYERS;
  const season: Season = options.season ?? 'summer';
  const grid = createGridConfig({ nx, ny, dx, nLayers });
  const displayName = sanitizeDisplayName(options.filename, options.name);
  const provenanceSource = options.provenanceSource ?? 'local-lidar';
  const idPrefix = options.idPrefix ?? (provenanceSource === 'open-data' ? 'opendata' : 'lidar');
  const crsClean = dem.crs?.trim().slice(0, 80) || undefined;
  const { landuse, vegAge } = buildSlopeLanduseRasters(elevation, nx, ny, dx);

  const scenario: ScenarioFileV1 = {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: buildScenarioId(displayName, idPrefix),
    name: { en: displayName, de: displayName },
    description: {
      en: buildBoundedDescription(nx * dx, ny * dx, dx, minElevationM, maxElevationM, crsClean, 'en', provenanceSource),
      de: buildBoundedDescription(nx * dx, ny * dx, dx, minElevationM, maxElevationM, crsClean, 'de', provenanceSource),
    },
    grid,
    season,
    soilTemplates: buildDefaultSoilColumn(grid.nLayers),
    rasters: {
      elevationB64: encodeFloat32Base64(elevation),
      landuseRle: encodeUint8Rle(landuse),
      vegTypeRle: encodeUint8Rle(landuse),
      vegAgeRle: encodeFloat32Rle(vegAge),
    },
    boundaries: buildOpenDrainageBoundaries(nx, ny),
    gauges: [buildAutoOutletGauge(elevation, nx, ny)],
    hyetograph: DEFAULT_LIDAR_STORM,
    waterTableInit: {
      enabled: true,
      depthBelowSurfaceM: 2.0,
      seedRiverDepthM: 0,
      smoothingLengthM: Math.min(200, Math.max(20, dx * 20)),
      spinUpSteps: 0,
    },
    provenance: {
      source: provenanceSource,
      ...(crsClean ? { crs: crsClean } : {}),
      manualEditsApplied: false,
    },
  };

  const processed = options.postProcessScenario ? options.postProcessScenario(scenario, resampled) : scenario;
  // Last: slope columns follow the final base column and never override existing profiles (OSM urban sealing).
  const finalScenario = options.slopeAwareSoil === false ? processed : applySlopeAwareSoil(processed).scenario;
  validateScenarioFileV1(finalScenario);
  return {
    scenario: finalScenario,
    summary: {
      sourceFormat: dem.sourceFormat,
      sourceWidth: dem.width,
      sourceHeight: dem.height,
      nx,
      ny,
      dx,
      minElevationM,
      maxElevationM,
      nodataFilledCells,
      crs: crsClean,
    },
  };
}
