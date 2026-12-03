import { OpenDataDemError, type GeoBbox, validateGeoBbox } from './geoBbox';
import {
  buildOverpassQuery,
  parseOverpassResponse,
  type OsmFeatureCollection,
} from './osmParser';
import { type FetchLike } from './terrariumFetcher';

export * from './osmParser';

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface OsmFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly mirrors?: readonly string[];
  readonly maxRetriesPerMirror?: number;
  readonly baseDelayMs?: number;
  readonly timeoutSec?: number;
  readonly maxAreaKm2?: number;
  readonly signal?: AbortSignal;
  readonly sleepFn?: SleepFn;
}

export const MAX_OSM_BBOX_AREA_KM2 = 4.0;

export const OSM_OVERPASS_MIRRORS: readonly string[] = Object.freeze([
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
]);

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OpenDataDemError('open_data_network_error', 'OSM Overpass request aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OpenDataDemError('open_data_network_error', 'OSM Overpass request aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetches OSM vector features (waterways, buildings, landuse, levees/floodwalls) via direct CORS
 * Overpass API with mirror fallback and exponential backoff, strictly bounded to <= 4 km².
 */
export async function fetchOsmFeatures(
  bbox: GeoBbox,
  options: OsmFetchOptions = {},
): Promise<OsmFeatureCollection> {
  const metrics = validateGeoBbox(bbox);
  const maxAreaKm2 = options.maxAreaKm2 ?? MAX_OSM_BBOX_AREA_KM2;
  if (metrics.areaKm2 > maxAreaKm2 + 1e-6) {
    throw new OpenDataDemError(
      'open_data_bbox_too_large',
      `OSM Overpass query area (${metrics.areaKm2.toFixed(2)} km²) exceeds limit of ${maxAreaKm2} km².`,
    );
  }
  const fetchFn: FetchLike = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new OpenDataDemError('open_data_network_error', 'Fetch API is unavailable in this runtime.');
  }
  const mirrors = options.mirrors && options.mirrors.length > 0 ? options.mirrors : OSM_OVERPASS_MIRRORS;
  const maxRetries = Math.max(1, Math.min(5, Math.round(options.maxRetriesPerMirror ?? 2)));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 600);
  const sleepFn = options.sleepFn ?? defaultSleep;
  const body = `data=${encodeURIComponent(buildOverpassQuery(bbox, options.timeoutSec ?? 25))}`;

  let attempts = 0;
  let lastError: OpenDataDemError | null = null;

  for (const mirror of mirrors) {
    for (let retry = 0; retry < maxRetries; retry++) {
      if (options.signal?.aborted) {
        throw new OpenDataDemError('open_data_network_error', 'OSM Overpass request was cancelled.');
      }
      attempts++;
      try {
        const res = await fetchFn(mirror, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Accept: 'application/json' },
          body,
          signal: options.signal,
        });
        if (res.ok) {
          let payload: unknown;
          try {
            payload = await res.json();
          } catch {
            throw new OpenDataDemError('open_data_decode_error', `Invalid JSON returned by Overpass mirror ${mirror}.`);
          }
          return parseOverpassResponse(payload, bbox, mirror, attempts);
        }
        lastError = new OpenDataDemError('open_data_network_error', `Overpass mirror ${mirror} returned HTTP ${res.status}.`, res.status);
        if (!RETRYABLE_HTTP_STATUSES.has(res.status)) break;
      } catch (err) {
        if (err instanceof OpenDataDemError && err.code === 'open_data_decode_error') throw err;
        if (options.signal?.aborted) {
          throw new OpenDataDemError('open_data_network_error', 'OSM Overpass request was cancelled.');
        }
        lastError = err instanceof OpenDataDemError
          ? err
          : new OpenDataDemError('open_data_network_error', `Overpass fetch failed on ${mirror}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (retry + 1 < maxRetries) {
        await sleepFn(baseDelayMs * 2 ** retry, options.signal);
      }
    }
  }
  throw lastError ?? new OpenDataDemError('open_data_network_error', 'All OSM Overpass mirrors failed.');
}
