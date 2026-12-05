import {
  computeDemSummary,
  type LidarImportOptions,
  type RawDemGrid,
  type RawDemSummary,
  type ResampleGridPlan,
} from '../lidarDem';
import { buildScenarioFromDem, type LidarImportResult } from '../lidarScenario';
import { validateScenarioFileV1 } from '../scenarioCodec';
import { type ScenarioFileV1, type ScenarioLayerSourcesV1 } from '../scenarioTypes';
import { fetchCopernicusCogDem } from './copernicusCogFetcher';
import {
  type BboxMetrics,
  type GeoBbox,
  type OpenDataDemSource,
  validateGeoBbox,
} from './geoBbox';
import { applyMeteoToScenario, type OpenMeteoResult } from './meteoFetcher';
import { type OsmFeatureCollection } from './osmFetcher';
import { applyOsmFeaturesToScenario, computeEffectiveBbox, type OsmApplyOptions } from './osmRasterizer';
import { type PngDecoderFn } from './pngDecode';
import { fitSoilColumnToLayers, type SoilEnrichment } from './soilGridsFetcher';
import {
  fetchTerrariumDem,
  type FetchLike,
  type OpenDataFetchProgress,
} from './terrariumFetcher';

export * from './copernicusCogFetcher';
export * from './geoBbox';
export * from './meteoFetcher';
export * from './osmFetcher';
export * from './osmRasterizer';
export * from './openMapFeatures';
export { estimateBuildingKeep } from './osmBuildingRaster';
export * from './pngDecode';
export * from './soilGridsFetcher';
export * from './terrariumFetcher';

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

export interface OpenDataScenarioEnrichment {
  readonly osm?: OsmFeatureCollection | null;
  readonly osmOptions?: OsmApplyOptions;
  readonly meteo?: OpenMeteoResult | null;
  /** SoilGrids or regional soil column (possibly manually overridden in the staging dialog). */
  readonly soil?: SoilEnrichment | null;
  /** True when the user changed any soil layer by hand before import. */
  readonly soilManuallyEdited?: boolean;
  /** DEM source recorded in `provenance.layerSources.elevation`. */
  readonly demSource?: OpenDataDemSource;
}

/** Replaces the default soil column with the enrichment column, resized to `grid.nLayers`. */
export function applySoilEnrichmentToScenario(scenario: ScenarioFileV1, soil: SoilEnrichment): ScenarioFileV1 {
  const next: ScenarioFileV1 = { ...scenario, soilTemplates: fitSoilColumnToLayers(soil.column, scenario.grid.nLayers) };
  validateScenarioFileV1(next);
  return next;
}

function buildLayerSources(enrichment: OpenDataScenarioEnrichment): ScenarioLayerSourcesV1 {
  return {
    ...(enrichment.demSource ? { elevation: enrichment.demSource } : {}),
    landuse: enrichment.osm ? 'osm' : 'slope-default',
    soil: enrichment.soil ? (enrichment.soilManuallyEdited ? 'manual' : enrichment.soil.source) : 'regional',
    rainfall: enrichment.meteo ? 'open-meteo' : 'default-storm',
  };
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
    return { dem: res.dem, summary, source: options.source, bbox: options.bbox, metrics, tileCount: res.tileCount, label };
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
    dem: res.dem, summary, source: options.source, bbox: options.bbox,
    metrics, tileCount: res.tileCount, zoom: res.zoom, label,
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

/** Builds a pure scenario post-processor applying soil, OSM & Open-Meteo layers aligned to the DEM crop. */
export function createOpenDataPostProcessor(
  dem: Pick<RawDemGrid, 'width' | 'height'>,
  bbox: GeoBbox,
  enrichment: OpenDataScenarioEnrichment,
): ((scenario: ScenarioFileV1, plan: ResampleGridPlan) => ScenarioFileV1) | undefined {
  if (!enrichment.osm && !enrichment.meteo && !enrichment.soil && !enrichment.demSource) return undefined;
  return (scenario: ScenarioFileV1, plan: ResampleGridPlan): ScenarioFileV1 => {
    // Soil first: the OSM urban-sealing profile is derived from the (new) default soil column.
    let next = enrichment.soil ? applySoilEnrichmentToScenario(scenario, enrichment.soil) : scenario;
    if (enrichment.osm) {
      const effBbox = computeEffectiveBbox(bbox, dem, plan.sourceCropPx);
      next = applyOsmFeaturesToScenario(next, effBbox, enrichment.osm, enrichment.osmOptions).scenario;
    }
    if (enrichment.meteo) {
      next = applyMeteoToScenario(next, enrichment.meteo);
    }
    const provenance = next.provenance ?? { source: 'open-data' as const, manualEditsApplied: false };
    return { ...next, provenance: { ...provenance, layerSources: buildLayerSources(enrichment) } };
  };
}

/** Feeds a fetched online DEM + optional OSM/Open-Meteo layers into a validated ScenarioFileV1. */
export function buildEnrichedOpenDataScenario(
  dem: RawDemGrid,
  bbox: GeoBbox,
  importOptions: Omit<LidarImportOptions, 'provenanceSource' | 'idPrefix' | 'postProcessScenario'> = {},
  enrichment: OpenDataScenarioEnrichment = {},
): LidarImportResult {
  return buildOpenDataScenarioFromDem(dem, {
    ...importOptions,
    postProcessScenario: createOpenDataPostProcessor(dem, bbox, enrichment),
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
