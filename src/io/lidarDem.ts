import { TILE_SIZE } from '../core/state/arena';
import { type Season } from '../core/state/vegetationSpecs';
import { type ScenarioFileV1 } from './scenarioTypes';
import { SCENARIO_LIMITS } from './scenarioValidators';

export type LidarErrorCode = 'lidar_unsupported' | 'lidar_empty' | 'lidar_parse_error';

export class LidarImportError extends Error {
  readonly code: LidarErrorCode;

  constructor(code: LidarErrorCode, message: string) {
    super(message);
    this.name = 'LidarImportError';
    this.code = code;
  }
}

export type LidarSourceFormat = 'geotiff' | 'esri-ascii' | 'aws-terrarium' | 'copernicus-glo30';
export type LidarResampleMode = 'average' | 'bilinear';

export interface RawDemGrid {
  readonly width: number;
  readonly height: number;
  /** Physical spacing along X (West -> East) in meters. */
  readonly cellSizeX: number;
  /** Physical spacing along Y (North -> South) in meters. */
  readonly cellSizeY: number;
  /** North-up row-major elevation [m] of length width * height. */
  readonly data: Float32Array;
  readonly noDataValue: number | null;
  readonly crs?: string;
  readonly sourceFormat: LidarSourceFormat;
  readonly originX?: number;
  readonly originY?: number;
}

export interface LidarCropRect {
  /** Normalized horizontal bounds [0, 1] (0 = west, 1 = east). */
  readonly xMin: number;
  readonly xMax: number;
  /** Normalized vertical bounds [0, 1] (0 = north, 1 = south). */
  readonly yMin: number;
  readonly yMax: number;
}

export interface LidarImportOptions {
  readonly filename?: string;
  readonly name?: string;
  /** Target cell count along the longer axis (snapped to multiple of 16, default 256). */
  readonly targetSize?: number;
  readonly targetNx?: number;
  readonly targetNy?: number;
  readonly crop?: LidarCropRect;
  readonly resampleMode?: LidarResampleMode;
  /** Optional physical cell size override [m] when source lacks georeferencing. */
  readonly overrideDxM?: number;
  readonly nLayers?: number;
  readonly season?: Season;
  /** Provenance tag for ScenarioFileV1 (defaults to 'local-lidar'). */
  readonly provenanceSource?: 'local-lidar' | 'open-data';
  /** Optional scenario ID prefix (defaults to 'lidar'). */
  readonly idPrefix?: string;
  /** Optional post-processing hook (e.g. v3 OSM/Open-Meteo enrichment) run before final validation. */
  readonly postProcessScenario?: (scenario: ScenarioFileV1, plan: ResampleGridPlan) => ScenarioFileV1;
  /** Slope-aware soil catena after post-processing (default true; see `src/io/slopeSoil.ts`). */
  readonly slopeAwareSoil?: boolean;
}

export interface ResampleGridPlan {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  /** Effective source pixel crop [x0, y0, x1, y1] (float coordinates in [0, width] x [0, height]). */
  readonly sourceCropPx: readonly [number, number, number, number];
}

export interface ResampledDemResult extends ResampleGridPlan {
  readonly elevation: Float32Array;
  readonly minElevationM: number;
  readonly maxElevationM: number;
  readonly nodataFilledCells: number;
}

export interface RawDemSummary {
  readonly width: number;
  readonly height: number;
  readonly cellSizeX: number;
  readonly cellSizeY: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly minElevationM: number;
  readonly maxElevationM: number;
  readonly validCells: number;
  readonly totalCells: number;
  readonly crs?: string;
  readonly sourceFormat: LidarSourceFormat;
}

export const DEFAULT_LIDAR_TARGET_SIZE = 256;
export const MIN_LIDAR_GRID_DIM = TILE_SIZE;
export const MAX_LIDAR_GRID_DIM = 1024;
export const MAX_RAW_DEM_PIXELS = 64_000_000;
const EXTREME_SENTINEL = 1e20;
const FULL_CROP: LidarCropRect = Object.freeze({ xMin: 0, yMin: 0, xMax: 1, yMax: 1 });

export function isDemNoData(value: number, noDataValue: number | null): boolean {
  if (!Number.isFinite(value) || Math.abs(value) > EXTREME_SENTINEL) return true;
  if (noDataValue === null || !Number.isFinite(noDataValue)) return false;
  const tol = Math.max(1e-5, Math.abs(noDataValue) * 1e-6);
  return Math.abs(value - noDataValue) <= tol;
}

export function snapMultiple16(value: number, min = MIN_LIDAR_GRID_DIM, max = MAX_LIDAR_GRID_DIM): number {
  const clamped = Math.max(min, Math.min(max, Number.isFinite(value) ? value : DEFAULT_LIDAR_TARGET_SIZE));
  const snapped = Math.round(clamped / TILE_SIZE) * TILE_SIZE;
  return Math.max(min, Math.min(max, snapped));
}

export function sanitizeCropRect(crop?: LidarCropRect): LidarCropRect {
  if (!crop) return FULL_CROP;
  const { xMin, yMin, xMax, yMax } = crop;
  if (!Number.isFinite(xMin) || !Number.isFinite(yMin) || !Number.isFinite(xMax) || !Number.isFinite(yMax)) {
    throw new LidarImportError('lidar_parse_error', 'Crop bounds must be finite numbers.');
  }
  const cX0 = Math.max(0, Math.min(1, xMin));
  const cY0 = Math.max(0, Math.min(1, yMin));
  const cX1 = Math.max(0, Math.min(1, xMax));
  const cY1 = Math.max(0, Math.min(1, yMax));
  if (cX1 - cX0 < 1e-4 || cY1 - cY0 < 1e-4) {
    throw new LidarImportError('lidar_parse_error', 'Crop window must have positive width and height.');
  }
  return { xMin: cX0, yMin: cY0, xMax: cX1, yMax: cY1 };
}

/** Plans square-pixel (dx === dy) multiple-of-16 simulation grid dimensions & effective source crop. */
export function planResampleGrid(dem: RawDemGrid, options: LidarImportOptions = {}): ResampleGridPlan {
  if (dem.width < 1 || dem.height < 1 || dem.data.length !== dem.width * dem.height) {
    throw new LidarImportError('lidar_parse_error', 'DEM dimensions do not match raster length.');
  }
  const crop = sanitizeCropRect(options.crop);
  const scaleX = options.overrideDxM && options.overrideDxM > 0 ? options.overrideDxM : dem.cellSizeX;
  const scaleY = options.overrideDxM && options.overrideDxM > 0 ? options.overrideDxM : dem.cellSizeY;
  if (!Number.isFinite(scaleX) || scaleX <= 0 || !Number.isFinite(scaleY) || scaleY <= 0) {
    throw new LidarImportError('lidar_parse_error', 'DEM cell size must be finite and positive.');
  }

  let sx0 = crop.xMin * dem.width;
  let sx1 = crop.xMax * dem.width;
  let sy0 = crop.yMin * dem.height;
  let sy1 = crop.yMax * dem.height;
  const cropW = (sx1 - sx0) * scaleX;
  const cropH = (sy1 - sy0) * scaleY;

  let nx: number;
  let ny: number;
  if (options.targetNx !== undefined || options.targetNy !== undefined) {
    nx = snapMultiple16(options.targetNx ?? options.targetSize ?? DEFAULT_LIDAR_TARGET_SIZE);
    ny = snapMultiple16(options.targetNy ?? options.targetSize ?? DEFAULT_LIDAR_TARGET_SIZE);
  } else {
    const maxDim = snapMultiple16(options.targetSize ?? DEFAULT_LIDAR_TARGET_SIZE);
    if (cropW >= cropH) {
      nx = maxDim;
      ny = snapMultiple16(nx * (cropH / cropW), MIN_LIDAR_GRID_DIM, maxDim);
    } else {
      ny = maxDim;
      nx = snapMultiple16(ny * (cropW / cropH), MIN_LIDAR_GRID_DIM, maxDim);
    }
  }

  // Center-adjust the effective crop slightly so dx === dy in physical meters (zero distortion).
  const targetAspect = nx / ny;
  const cropAspect = cropW / cropH;
  if (cropAspect > targetAspect * 1.0001) {
    const effPxW = (cropH * targetAspect) / scaleX;
    const midX = 0.5 * (sx0 + sx1);
    sx0 = Math.max(0, midX - 0.5 * effPxW);
    sx1 = Math.min(dem.width, midX + 0.5 * effPxW);
  } else if (cropAspect < targetAspect / 1.0001) {
    const effPxH = (cropW / targetAspect) / scaleY;
    const midY = 0.5 * (sy0 + sy1);
    sy0 = Math.max(0, midY - 0.5 * effPxH);
    sy1 = Math.min(dem.height, midY + 0.5 * effPxH);
  }

  const dxRaw = ((sx1 - sx0) * scaleX) / nx;
  const dx = Math.round(dxRaw * 1000) / 1000;
  if (!Number.isFinite(dx) || dx <= 0) {
    throw new LidarImportError('lidar_parse_error', 'Computed grid spacing dx must be positive.');
  }
  if (dx > SCENARIO_LIMITS.maxGridDxM) {
    throw new LidarImportError(
      'lidar_parse_error',
      `Resampled cell size (${dx.toFixed(1)} m) exceeds maximum ${SCENARIO_LIMITS.maxGridDxM} m. Crop a smaller region or increase grid size.`,
    );
  }
  return { nx, ny, dx, sourceCropPx: [sx0, sy0, sx1, sy1] };
}

/** Computes summary metadata for a parsed RawDemGrid (for preview UI & diagnostics). */
export function computeDemSummary(dem: RawDemGrid): RawDemSummary {
  let minElevationM = Number.POSITIVE_INFINITY;
  let maxElevationM = Number.NEGATIVE_INFINITY;
  let validCells = 0;
  for (let i = 0; i < dem.data.length; i++) {
    const v = dem.data[i]!;
    if (isDemNoData(v, dem.noDataValue)) continue;
    validCells++;
    if (v < minElevationM) minElevationM = v;
    if (v > maxElevationM) maxElevationM = v;
  }
  if (validCells === 0) {
    throw new LidarImportError('lidar_empty', 'Elevation file contains no valid finite pixels.');
  }
  return {
    width: dem.width,
    height: dem.height,
    cellSizeX: dem.cellSizeX,
    cellSizeY: dem.cellSizeY,
    widthM: dem.width * dem.cellSizeX,
    heightM: dem.height * dem.cellSizeY,
    minElevationM,
    maxElevationM,
    validCells,
    totalCells: dem.data.length,
    crs: dem.crs,
    sourceFormat: dem.sourceFormat,
  };
}
