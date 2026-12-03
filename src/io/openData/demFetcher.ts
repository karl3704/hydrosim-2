import {
  computeDemSummary,
  type LidarImportOptions,
  type RawDemGrid,
  type RawDemSummary,
} from '../lidarDem';
import { buildScenarioFromDem, type LidarImportResult } from '../lidarScenario';
import {
  buildCopernicusTileUrl,
  COPERNICUS_GLO30_BASE_URL,
  fetchCopernicusCogDem,
} from './copernicusCogFetcher';
import {
  chooseTerrariumZoom,
  computeBboxMetrics,
  listCopernicusTiles,
  listTerrariumTiles,
  mercatorMetersPerPixel,
  OPEN_DATA_REGION_PRESETS,
  OpenDataDemError,
  type BboxMetrics,
  type GeoBbox,
  type OpenDataDemSource,
  type OpenDataErrorCode,
  type OpenDataRegionPreset,
  validateGeoBbox,
} from './geoBbox';
import { decodePngToRgba, decodeTerrariumPixel, type PngDecoderFn } from './pngDecode';
import {
  AWS_TERRARIUM_BASE_URL,
  buildTerrariumTileUrl,
  fetchTerrariumDem,
  type FetchLike,
  type OpenDataFetchProgress,
} from './terrariumFetcher';

export {
  AWS_TERRARIUM_BASE_URL,
  buildCopernicusTileUrl,
  buildTerrariumTileUrl,
  chooseTerrariumZoom,
  computeBboxMetrics,
  COPERNICUS_GLO30_BASE_URL,
  decodePngToRgba,
  decodeTerrariumPixel,
  fetchCopernicusCogDem,
  fetchTerrariumDem,
  listCopernicusTiles,
  listTerrariumTiles,
  mercatorMetersPerPixel,
  OPEN_DATA_REGION_PRESETS,
  OpenDataDemError,
  validateGeoBbox,
  type BboxMetrics,
  type FetchLike,
  type GeoBbox,
  type OpenDataDemSource,
  type OpenDataErrorCode,
  type OpenDataFetchProgress,
  type OpenDataRegionPreset,
  type PngDecoderFn,
};

export interface OpenDataDemFetchOptions {
  readonly source: OpenDataDemSource;
  readonly bbox: GeoBbox;
  readonly label?: string;
  readonly fetchFn?: FetchLike;
  readonly baseUrl?: string;
  readonly zoom?: number;
  readonly maxTiles?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: OpenDataFetchProgress) => void;
  readonly decodePng?: PngDecoderFn;
}

export interface OpenDataDemFetchResult {
  readonly dem: RawDemGrid;
  readonly summary: RawDemSummary;
  readonly source: OpenDataDemSource;
  readonly bbox: GeoBbox;
  readonly metrics: BboxMetrics;
  readonly tileCount: number;
  readonly zoom?: number;
  readonly label: string;
}

function formatDefaultLabel(bbox: GeoBbox, source: OpenDataDemSource): string {
  const lat = 0.5 * (bbox.south + bbox.north);
  const lon = 0.5 * (bbox.west + bbox.east);
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  const tag = source === 'copernicus-glo30' ? 'GLO-30' : 'Terrarium';
  return `${Math.abs(lat).toFixed(3)}°${ns} ${Math.abs(lon).toFixed(3)}°${ew} (${tag})`;
}

/**
 * Fetches an online DEM directly via browser CORS (AWS Terrarium PNG or Copernicus GLO-30 COG)
 * without API keys, returning a RawDemGrid + summary ready for the offline LiDAR pipeline.
 */
export async function fetchOnlineDem(options: OpenDataDemFetchOptions): Promise<OpenDataDemFetchResult> {
  const metrics = validateGeoBbox(options.bbox);
  const label = options.label?.trim() || formatDefaultLabel(options.bbox, options.source);

  if (options.source === 'copernicus-glo30') {
    const res = await fetchCopernicusCogDem(options.bbox, {
      fetchFn: options.fetchFn,
      baseUrl: options.baseUrl,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    const summary = computeDemSummary(res.dem);
    return {
      dem: res.dem,
      summary,
      source: options.source,
      bbox: options.bbox,
      metrics,
      tileCount: res.tileCount,
      label,
    };
  }

  const res = await fetchTerrariumDem(options.bbox, {
    fetchFn: options.fetchFn,
    baseUrl: options.baseUrl,
    zoom: options.zoom,
    maxTiles: options.maxTiles,
    signal: options.signal,
    onProgress: options.onProgress,
    decodePng: options.decodePng,
  });
  const summary = computeDemSummary(res.dem);
  return {
    dem: res.dem,
    summary,
    source: options.source,
    bbox: options.bbox,
    metrics,
    tileCount: res.tileCount,
    zoom: res.zoom,
    label,
  };
}

/** Feeds a fetched online RawDemGrid into the shared LiDAR resampling/scenario pipeline (provenance: 'open-data'). */
export function buildOpenDataScenarioFromDem(
  dem: RawDemGrid,
  options: Omit<LidarImportOptions, 'provenanceSource' | 'idPrefix'> = {},
): LidarImportResult {
  return buildScenarioFromDem(dem, {
    ...options,
    provenanceSource: 'open-data',
    idPrefix: 'opendata',
  });
}

/** Convenience 1-shot pipeline: fetch online DEM tiles -> build validated ScenarioFileV1. */
export async function fetchOnlineDemScenario(
  fetchOptions: OpenDataDemFetchOptions,
  importOptions: Omit<LidarImportOptions, 'provenanceSource' | 'idPrefix'> = {},
): Promise<LidarImportResult & { readonly fetchMeta: OpenDataDemFetchResult }> {
  const fetchMeta = await fetchOnlineDem(fetchOptions);
  const built = buildOpenDataScenarioFromDem(fetchMeta.dem, {
    ...importOptions,
    name: importOptions.name ?? fetchMeta.label,
  });
  return { ...built, fetchMeta };
}
