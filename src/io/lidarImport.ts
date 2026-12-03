import { parseEsriAsciiGrid } from './ascImport';
import { parseGeoTiffDem } from './geotiffImport';
import {
  computeDemSummary,
  LidarImportError,
  planResampleGrid,
  type LidarCropRect,
  type LidarErrorCode,
  type LidarImportOptions,
  type LidarResampleMode,
  type LidarSourceFormat,
  type RawDemGrid,
  type RawDemSummary,
  type ResampleGridPlan,
} from './lidarDem';
import { resampleAndCropDem } from './lidarResample';
import {
  buildScenarioFromDem,
  type LidarImportResult,
  type LidarImportSummary,
} from './lidarScenario';

export {
  buildScenarioFromDem,
  computeDemSummary,
  LidarImportError,
  planResampleGrid,
  resampleAndCropDem,
  type LidarCropRect,
  type LidarErrorCode,
  type LidarImportOptions,
  type LidarImportResult,
  type LidarImportSummary,
  type LidarResampleMode,
  type LidarSourceFormat,
  type RawDemGrid,
  type RawDemSummary,
  type ResampleGridPlan,
};

export type ImportFileKind = 'scenario-json' | 'geotiff' | 'esri-ascii' | 'unsupported';

/** Detects supported local scenario or LiDAR DEM file kinds from filename extension. */
export function detectImportFileKind(filename: string): ImportFileKind {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.json')) return 'scenario-json';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff') || lower.endsWith('.geotiff')) return 'geotiff';
  if (lower.endsWith('.asc') || lower.endsWith('.grd')) return 'esri-ascii';
  return 'unsupported';
}

/** Parses raw bytes from a local .tif/.tiff or .asc file into a RawDemGrid. */
export async function parseLidarBytes(
  filename: string,
  bytes: ArrayBuffer,
  options: { readonly overrideDxM?: number } = {},
): Promise<RawDemGrid> {
  const kind = detectImportFileKind(filename);
  if (kind === 'geotiff') {
    return parseGeoTiffDem(bytes, options);
  }
  if (kind === 'esri-ascii') {
    const text = new TextDecoder('utf-8').decode(bytes);
    return parseEsriAsciiGrid(text, options);
  }
  throw new LidarImportError(
    'lidar_unsupported',
    `Unsupported file format for "${filename}". Supported formats: .json, .tif, .tiff, .asc.`,
  );
}

/** Parses raw bytes from a local LiDAR DEM file and builds a validated ScenarioFileV1. */
export async function importLidarBytesToScenario(
  filename: string,
  bytes: ArrayBuffer,
  options: LidarImportOptions = {},
): Promise<LidarImportResult> {
  const dem = await parseLidarBytes(filename, bytes, { overrideDxM: options.overrideDxM });
  return buildScenarioFromDem(dem, { ...options, filename: options.filename ?? filename });
}
