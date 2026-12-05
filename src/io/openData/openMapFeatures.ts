import { computeBboxMetrics, type GeoBbox, OpenDataDemError } from './geoBbox';
import { fetchOsmFeatures, MAX_OSM_BBOX_AREA_KM2, type OsmFetchOptions } from './osmFetcher';
import { type OsmFeatureCollection } from './osmParser';
import { type FetchLike, type OpenDataFetchProgress } from './terrariumFetcher';
import { fetchVectorTileFeatures } from './vectorTileFetcher';

/**
 * One entry point for "load map features": OpenStreetMap vector tiles first (fast, reliable, whole area),
 * flood defences from Overpass as a light best-effort extra (vector tiles have no levees), and the full
 * Overpass query only as a fallback when the tile CDN is unreachable and the area is small enough.
 */

/** Overpass is a shared volunteer service: the defences extra gets this much time, then the tiles stand alone. */
export const DEFENCE_QUERY_BUDGET_MS = 30_000;
/** A defences-only query is light, so it may cover the whole simulation area. */
const DEFENCE_QUERY_MAX_AREA_KM2 = 100;

export interface MapFeatureFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: OpenDataFetchProgress) => void;
  readonly tileJsonUrl?: string;
  readonly defenceBudgetMs?: number;
  /** Called as soon as the tiles are in (before levees), so the dialog can show buildings and rivers at once. */
  readonly onTiles?: (early: OsmFeatureCollection) => void;
  /** Test hooks for the Overpass part (mirrors, sleep). */
  readonly overpass?: Pick<OsmFetchOptions, 'mirrors' | 'sleepFn' | 'baseDelayMs'>;
}

/** Abort signal that fires on the caller's signal or after `ms`; `dispose` clears the timer. */
function budgetSignal(outer: AbortSignal | undefined, ms: number): { signal: AbortSignal; dispose: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onAbort = (): void => ac.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  if (outer?.aborted) ac.abort();
  return {
    signal: ac.signal,
    dispose: () => { clearTimeout(timer); outer?.removeEventListener('abort', onAbort); },
  };
}

export async function fetchMapFeatures(bbox: GeoBbox, options: MapFeatureFetchOptions = {}): Promise<OsmFeatureCollection> {
  const budget = budgetSignal(options.signal, options.defenceBudgetMs ?? DEFENCE_QUERY_BUDGET_MS);
  const defencesPromise = fetchOsmFeatures(bbox, {
    ...options.overpass,
    fetchFn: options.fetchFn,
    signal: budget.signal,
    content: 'defences',
    maxAreaKm2: DEFENCE_QUERY_MAX_AREA_KM2,
    maxRetriesPerMirror: 1,
  }).finally(budget.dispose);

  let tiles: OsmFeatureCollection;
  try {
    tiles = await fetchVectorTileFeatures(bbox, {
      fetchFn: options.fetchFn, signal: options.signal, onProgress: options.onProgress, tileJsonUrl: options.tileJsonUrl,
    });
  } catch (tileError) {
    budget.dispose();
    void defencesPromise.catch(() => undefined);
    if (options.signal?.aborted || computeBboxMetrics(bbox).areaKm2 > MAX_OSM_BBOX_AREA_KM2 + 1e-6) throw tileError;
    const full = await fetchOsmFeatures(bbox, { ...options.overpass, fetchFn: options.fetchFn, signal: options.signal });
    return { ...full, source: 'overpass' };
  }

  options.onTiles?.({ ...tiles, defencesPending: true });
  try {
    const defences = (await defencesPromise).defences;
    return { ...tiles, defences, counts: { ...tiles.counts, defences: defences.length } };
  } catch {
    if (options.signal?.aborted) throw new OpenDataDemError('open_data_network_error', 'Map feature request was cancelled.');
    return { ...tiles, defencesUnavailable: true };
  }
}
