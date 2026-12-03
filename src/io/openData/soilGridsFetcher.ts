import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import {
  getRegionalSoilColumn,
  type RegionalSoilProfileId,
} from './regionalSoilProfiles';
import { buildSoilColumnFromSamples, type SoilGridsDepthSample } from './soilTexture';
import { type FetchLike } from './terrariumFetcher';

export * from './regionalSoilProfiles';
export * from './soilTexture';

/** ISRIC SoilGrids v2.0 REST point query (public, no key; known to return 503 / rate-limit under load). */
export const SOILGRIDS_QUERY_URL = 'https://rest.isric.org/soilgrids/v2.0/properties/query';
export const SOILGRIDS_DEPTHS: readonly string[] = Object.freeze([
  '0-5cm', '5-15cm', '15-30cm', '30-60cm', '60-100cm', '100-200cm',
]);
const SOILGRIDS_PROPERTIES = ['sand', 'silt', 'clay', 'soc'] as const;
const DEFAULT_TIMEOUT_MS = 12_000;

/** Why the import fell back to a regional profile (shown to the user in plain language). */
export type SoilGridsFailureReason = 'unavailable' | 'rate_limited' | 'network' | 'no_data' | 'decode' | 'cancelled';

export class SoilGridsError extends Error {
  readonly reason: SoilGridsFailureReason;
  readonly status?: number;
  constructor(reason: SoilGridsFailureReason, message: string, status?: number) {
    super(message);
    this.name = 'SoilGridsError';
    this.reason = reason;
    this.status = status;
  }
}

export interface SoilGridsQueryOptions {
  readonly latitude: number;
  readonly longitude: number;
  readonly fetchFn?: FetchLike;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SoilGridsProfile {
  readonly latitude: number;
  readonly longitude: number;
  readonly samples: readonly SoilGridsDepthSample[];
}

/** Soil enrichment handed to the import pipeline (always usable, whether or not SoilGrids answered). */
export interface SoilEnrichment {
  readonly source: 'soilgrids' | 'regional';
  readonly regionalProfileId: RegionalSoilProfileId;
  readonly column: readonly SoilLayerTemplate[];
  readonly fallbackReason?: SoilGridsFailureReason;
  readonly profile?: SoilGridsProfile;
}

export function buildSoilGridsUrl(latitude: number, longitude: number, baseUrl = SOILGRIDS_QUERY_URL): string {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new RangeError('SoilGrids query requires valid WGS84 coordinates.');
  }
  const params = [`lon=${longitude.toFixed(5)}`, `lat=${latitude.toFixed(5)}`];
  for (const p of SOILGRIDS_PROPERTIES) params.push(`property=${p}`);
  for (const d of SOILGRIDS_DEPTHS) params.push(`depth=${d}`);
  params.push('value=mean');
  return `${baseUrl}?${params.join('&')}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parses a SoilGrids `properties/query` JSON payload into depth samples (conventional units via `d_factor`). */
export function parseSoilGridsResponse(payload: unknown): SoilGridsDepthSample[] {
  const layers = isRecord(payload) && isRecord(payload.properties) ? payload.properties.layers : undefined;
  if (!Array.isArray(layers)) throw new SoilGridsError('decode', 'SoilGrids response has no properties.layers array.');

  const byDepth = new Map<string, { top: number; bottom: number; v: Partial<Record<string, number | null>> }>();
  for (const layer of layers) {
    if (!isRecord(layer) || typeof layer.name !== 'string' || !Array.isArray(layer.depths)) continue;
    const unit = isRecord(layer.unit_measure) ? layer.unit_measure : {};
    const dFactor = typeof unit.d_factor === 'number' && unit.d_factor > 0 ? unit.d_factor : 10;
    for (const depth of layer.depths) {
      if (!isRecord(depth) || typeof depth.label !== 'string' || !isRecord(depth.range) || !isRecord(depth.values)) continue;
      const top = Number(depth.range.top_depth);
      const bottom = Number(depth.range.bottom_depth);
      if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= top) continue;
      const raw = depth.values.mean;
      const entry = byDepth.get(depth.label) ?? { top, bottom, v: {} };
      entry.v[layer.name] = typeof raw === 'number' && Number.isFinite(raw) ? raw / dFactor : null;
      byDepth.set(depth.label, entry);
    }
  }

  const samples: SoilGridsDepthSample[] = [];
  for (const { top, bottom, v } of byDepth.values()) {
    const sand = v.sand, silt = v.silt, clay = v.clay;
    if (sand == null || silt == null || clay == null || sand + silt + clay <= 0) continue;
    samples.push({ topCm: top, bottomCm: bottom, sandPct: sand, siltPct: silt, clayPct: clay, socGPerKg: v.soc ?? null });
  }
  samples.sort((a, b) => a.topCm - b.topCm);
  if (samples.length === 0) {
    // SoilGrids masks water bodies, sealed urban cores, glaciers & bare rock with null values.
    throw new SoilGridsError('no_data', 'SoilGrids has no texture data at this location.');
  }
  return samples;
}

function linkAbort(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void; timedOut: () => boolean } {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  const onAbort = (): void => ac.abort();
  if (outer?.aborted) ac.abort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ac.signal,
    dispose: () => { clearTimeout(timer); outer?.removeEventListener('abort', onAbort); },
    timedOut: () => timedOut,
  };
}

/**
 * Single best-effort SoilGrids point query (no retry loop: the service rate-limits to a few calls per
 * minute and often answers 503). Throws a typed `SoilGridsError` on every failure path.
 */
export async function fetchSoilGridsProfile(options: SoilGridsQueryOptions): Promise<SoilGridsProfile> {
  const url = buildSoilGridsUrl(options.latitude, options.longitude, options.baseUrl);
  const fetchFn: FetchLike | undefined = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new SoilGridsError('network', 'Fetch API is unavailable in this runtime.');
  if (options.signal?.aborted) throw new SoilGridsError('cancelled', 'SoilGrids request was cancelled.');

  const link = linkAbort(options.signal, Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  try {
    let res: Response;
    try {
      res = await fetchFn(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: link.signal });
    } catch (err) {
      if (options.signal?.aborted) throw new SoilGridsError('cancelled', 'SoilGrids request was cancelled.');
      if (link.timedOut()) throw new SoilGridsError('unavailable', 'SoilGrids did not answer in time.');
      // Browsers surface CORS rejections & offline state as a bare TypeError.
      throw new SoilGridsError('network', `SoilGrids fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const reason: SoilGridsFailureReason = res.status === 429 ? 'rate_limited' : 'unavailable';
      throw new SoilGridsError(reason, `SoilGrids returned HTTP ${res.status}.`, res.status);
    }
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new SoilGridsError('decode', 'SoilGrids returned invalid JSON.');
    }
    return { latitude: options.latitude, longitude: options.longitude, samples: parseSoilGridsResponse(payload) };
  } finally {
    link.dispose();
  }
}

/** Builds a soil enrichment from a regional profile only (no network). */
export function buildRegionalSoilEnrichment(
  regionalProfileId: RegionalSoilProfileId,
  fallbackReason?: SoilGridsFailureReason,
): SoilEnrichment {
  return {
    source: 'regional',
    regionalProfileId,
    column: getRegionalSoilColumn(regionalProfileId),
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

/**
 * Best-effort enrichment that never rejects (except on user cancel): SoilGrids textures overlaid onto
 * the regional column on success, otherwise a clean fallback to the editable regional profile.
 */
export async function resolveSoilEnrichment(
  options: SoilGridsQueryOptions & { readonly regionalProfileId: RegionalSoilProfileId },
): Promise<SoilEnrichment> {
  try {
    const profile = await fetchSoilGridsProfile(options);
    return {
      source: 'soilgrids',
      regionalProfileId: options.regionalProfileId,
      column: buildSoilColumnFromSamples(profile.samples, getRegionalSoilColumn(options.regionalProfileId)),
      profile,
    };
  } catch (err) {
    const reason: SoilGridsFailureReason = err instanceof SoilGridsError ? err.reason : 'network';
    if (reason === 'cancelled') throw err;
    return buildRegionalSoilEnrichment(options.regionalProfileId, reason);
  }
}
