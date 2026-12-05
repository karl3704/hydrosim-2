import { type GeoBbox } from './geoBbox';
import { type FetchLike } from './terrariumFetcher';

/**
 * Official catchment boundaries (Session 26) from the two public services that were live-verified to answer
 * browser requests (CORS) from the GitHub Pages origin on 2026-12-05:
 *
 * - **USA — USGS NLDI** (`api.water.usgs.gov/nldi`): `comid/position` finds the NHDPlus river segment at a
 *   point, `comid/{id}/basin` returns the whole upstream basin of that segment as one polygon. The basin ends
 *   at the downstream end of the segment, so it can reach a little below the clicked point.
 * - **Baden-Württemberg — LUBW** (`GDI/INSPIRE_Gewaessernetz`, layer 7 *DrainageBasin*, the AWGN basis
 *   catchments of ~2–15 km²): the layer's `query` returns no geometry, but `identify` does, so all basins in
 *   the downloaded rectangle are fetched in one request. The basins carry no upstream links, so the caller
 *   snaps the terrain-computed catchment to them (see `officialCatchmentMask.ts`). The separate service
 *   `wfs/Gewaessereinzugsgebiet_AWGN` holds only 29 huge aggregated areas and is NOT used.
 */
export const NLDI_BASE_URL = 'https://api.water.usgs.gov/nldi/linked-data';
export const LUBW_BASINS_URL = 'https://rips-gdi.lubw.baden-wuerttemberg.de/arcgis/rest/services/GDI/INSPIRE_Gewaessernetz/MapServer';
const LUBW_BASIN_LAYER = 7;
const DEFAULT_TIMEOUT_MS = 15_000;
/** ArcGIS identify caps its answer; reaching this many basins means the list may be incomplete. */
export const LUBW_MAX_RESULTS = 1000;

export type OfficialRegion = 'usa' | 'bw';
export type LonLatRing = readonly (readonly [number, number])[];

/** One official polygon (outer rings and holes, combined with the even-odd rule). */
export interface OfficialPart {
  readonly name: string;
  readonly rings: readonly LonLatRing[];
}

export type OfficialCatchmentFailure = 'network' | 'no_data' | 'decode' | 'cancelled';

export class OfficialCatchmentError extends Error {
  readonly reason: OfficialCatchmentFailure;
  constructor(reason: OfficialCatchmentFailure, message: string) {
    super(message);
    this.name = 'OfficialCatchmentError';
    this.reason = reason;
  }
}

export interface OfficialFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Rough service areas: the conterminous USA (NHDPlus) and Baden-Württemberg. Decided by the bbox centre. */
const REGIONS: readonly { readonly id: OfficialRegion; readonly w: number; readonly s: number; readonly e: number; readonly n: number }[] = [
  { id: 'bw', w: 7.5, s: 47.5, e: 10.5, n: 49.8 },
  { id: 'usa', w: -125, s: 24.4, e: -66.9, n: 49.4 },
];

export function officialRegionFor(bbox: GeoBbox): OfficialRegion | null {
  const lon = (bbox.west + bbox.east) / 2;
  const lat = (bbox.south + bbox.north) / 2;
  const hit = REGIONS.find((r) => lon >= r.w && lon <= r.e && lat >= r.s && lat <= r.n);
  return hit ? hit.id : null;
}

function fmt(v: number): string {
  return Number(v.toFixed(6)).toString();
}

export function buildNldiPositionUrl(lon: number, lat: number, base = NLDI_BASE_URL): string {
  return `${base}/comid/position?f=json&coords=${encodeURIComponent(`POINT(${fmt(lon)} ${fmt(lat)})`)}`;
}

export function buildNldiBasinUrl(comid: string, base = NLDI_BASE_URL): string {
  return `${base}/comid/${encodeURIComponent(comid)}/basin?f=json&simplified=false&splitCatchment=false`;
}

export function buildLubwIdentifyUrl(bbox: GeoBbox, base = LUBW_BASINS_URL): string {
  const env = [bbox.west, bbox.south, bbox.east, bbox.north].map(fmt).join(',');
  const params = [
    `geometry=${env}`, 'geometryType=esriGeometryEnvelope', 'sr=4326', `layers=all:${LUBW_BASIN_LAYER}`,
    'tolerance=0', `mapExtent=${env}`, 'imageDisplay=1000,1000,96', 'returnGeometry=true',
    'maxAllowableOffset=0.00005', 'geometryPrecision=6', 'f=json',
  ];
  return `${base}/identify?${params.join('&')}`;
}

async function getJson(url: string, options: OfficialFetchOptions): Promise<unknown> {
  const fetchFn: FetchLike | undefined = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new OfficialCatchmentError('network', 'Fetch API is unavailable.');
  if (options.signal?.aborted) throw new OfficialCatchmentError('cancelled', 'Cancelled.');
  const ac = new AbortController();
  const onAbort = (): void => ac.abort();
  options.signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => ac.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      // Plain call (no `this` binding issues with window.fetch).
      res = await fetchFn(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: ac.signal });
    } catch {
      throw new OfficialCatchmentError(options.signal?.aborted ? 'cancelled' : 'network', 'Request failed.');
    }
    if (res.status === 404) throw new OfficialCatchmentError('no_data', 'No official boundary here.');
    if (!res.ok) throw new OfficialCatchmentError('network', `HTTP ${res.status}`);
    try { return await res.json(); } catch { throw new OfficialCatchmentError('decode', 'Invalid JSON.'); }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates one ring: ≥ 3 finite [lon, lat] pairs within WGS84 bounds. */
function toRing(raw: unknown): LonLatRing | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const out: [number, number][] = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) return null;
    const lon = Number(p[0]); const lat = Number(p[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
    out.push([lon, lat]);
  }
  return out;
}

/** GeoJSON Polygon / MultiPolygon → flat ring list (even-odd combination keeps holes as holes). */
export function ringsFromGeoJson(geometry: unknown): LonLatRing[] {
  if (!isRecord(geometry)) return [];
  const polys = geometry.type === 'Polygon' ? [geometry.coordinates]
    : geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
  const rings: LonLatRing[] = [];
  for (const poly of polys) {
    if (!Array.isArray(poly)) continue;
    for (const r of poly) { const ring = toRing(r); if (ring) rings.push(ring); }
  }
  return rings;
}

/** USGS NLDI: the official upstream basin of the river segment at (lon, lat). */
export async function fetchNldiBasin(lon: number, lat: number, options: OfficialFetchOptions = {}): Promise<OfficialPart> {
  const pos = await getJson(buildNldiPositionUrl(lon, lat), options);
  const feature = isRecord(pos) && Array.isArray(pos.features) ? pos.features[0] : undefined;
  const props = isRecord(feature) && isRecord(feature.properties) ? feature.properties : null;
  const comid = props ? String(props.identifier ?? props.comid ?? '') : '';
  if (!/^\d{1,12}$/.test(comid)) throw new OfficialCatchmentError('no_data', 'No NHDPlus river segment at this point.');
  const basin = await getJson(buildNldiBasinUrl(comid), options);
  const bf = isRecord(basin) && Array.isArray(basin.features) ? basin.features[0] : undefined;
  const rings = isRecord(bf) ? ringsFromGeoJson(bf.geometry) : [];
  if (rings.length === 0) throw new OfficialCatchmentError('decode', 'NLDI basin without polygon.');
  return { name: `NHDPlus ${comid}`, rings };
}

export interface LubwBasins {
  readonly parts: readonly OfficialPart[];
  /** True when the service cap was reached (the list may miss basins). */
  readonly truncated: boolean;
}

/** LUBW: every official basis catchment that touches the rectangle. */
export async function fetchLubwBasins(bbox: GeoBbox, options: OfficialFetchOptions = {}): Promise<LubwBasins> {
  const json = await getJson(buildLubwIdentifyUrl(bbox), options);
  if (!isRecord(json) || !Array.isArray(json.results)) throw new OfficialCatchmentError('decode', 'Unexpected LUBW answer.');
  const parts: OfficialPart[] = [];
  for (const r of json.results) {
    if (!isRecord(r) || !isRecord(r.geometry) || !Array.isArray(r.geometry.rings)) continue;
    const rings = r.geometry.rings.map(toRing).filter((x): x is LonLatRing => x !== null);
    if (rings.length === 0) continue;
    const attrs = isRecord(r.attributes) ? r.attributes : {};
    parts.push({ name: String(attrs.GEOGRAPHICALNAME ?? '').slice(0, 120), rings });
  }
  if (parts.length === 0) throw new OfficialCatchmentError('no_data', 'No LUBW basins in this area.');
  return { parts, truncated: json.results.length >= LUBW_MAX_RESULTS };
}
