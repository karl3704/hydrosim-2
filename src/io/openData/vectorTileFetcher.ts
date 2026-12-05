import { listTerrariumTiles, OpenDataDemError, type GeoBbox, type TileCoord, validateGeoBbox } from './geoBbox';
import { decodeMvtTile } from './mvtDecode';
import {
  type OsmBuildingFeature,
  type OsmFeatureCollection,
  type OsmLanduseFeature,
  type OsmWaterwayFeature,
} from './osmParser';
import { type FetchLike, mapConcurrent, type OpenDataFetchProgress } from './terrariumFetcher';
import { assignOccupancyFromZones, extractTileFeatures, OMT_LAYERS, type TileFeatureBatch } from './vectorTileFeatures';

/**
 * OpenStreetMap features from pre-built vector tiles (OpenFreeMap, OpenMapTiles schema, z14): a static CDN
 * with CORS and no key or quota, so buildings, waterways and land use load in seconds for the whole
 * simulation area (≤ 100 km²) instead of depending on a busy Overpass server.
 */

export const OPENFREEMAP_TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
/** Highest zoom of the OpenMapTiles schema: every building footprint at ~0.4 m resolution. */
export const VECTOR_TILE_ZOOM = 14;
export const MAX_VECTOR_TILES = 160;
const MAX_CONCURRENCY = 6;

export interface VectorTileFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly tileJsonUrl?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: OpenDataFetchProgress) => void;
}

function netError(message: string, status?: number): OpenDataDemError {
  return new OpenDataDemError('open_data_network_error', message, status);
}

/** Reads the TileJSON and returns its `{z}/{x}/{y}` template (the tileset version changes with every rebuild). */
export async function resolveVectorTileTemplate(fetchFn: FetchLike, url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetchFn(url, { signal });
  if (!res.ok) throw netError(`Vector tile index ${url} returned HTTP ${res.status}.`, res.status);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new OpenDataDemError('open_data_decode_error', 'Vector tile index is not valid JSON.');
  }
  const tiles = (json as { tiles?: unknown }).tiles;
  const template = Array.isArray(tiles) ? tiles[0] : undefined;
  if (typeof template !== 'string' || !/^https:\/\//.test(template) || !template.includes('{z}')) {
    throw new OpenDataDemError('open_data_decode_error', 'Vector tile index has no usable tile URL.');
  }
  return template;
}

export function buildVectorTileUrl(template: string, tile: TileCoord): string {
  return template.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
}

async function gunzipIfNeeded(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** True when the ring's vertex centroid lies inside the bbox (edge buildings belong to one side only). */
function centroidInside(ring: OsmBuildingFeature['ring'], bbox: GeoBbox): boolean {
  let lon = 0;
  let lat = 0;
  for (const [x, y] of ring) { lon += x; lat += y; }
  lon /= ring.length; lat /= ring.length;
  return lon >= bbox.west && lon <= bbox.east && lat >= bbox.south && lat <= bbox.north;
}

/** Fetches and merges all z14 vector tiles covering the bbox into one OSM feature collection. */
export async function fetchVectorTileFeatures(
  bbox: GeoBbox,
  options: VectorTileFetchOptions = {},
): Promise<OsmFeatureCollection> {
  validateGeoBbox(bbox);
  const fetchFn: FetchLike = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') throw netError('Fetch API is unavailable in this runtime.');
  const { tiles } = listTerrariumTiles(bbox, VECTOR_TILE_ZOOM);
  if (tiles.length > MAX_VECTOR_TILES) {
    throw new OpenDataDemError('open_data_bbox_too_large', `Area needs ${tiles.length} vector tiles (limit ${MAX_VECTOR_TILES}).`);
  }
  const template = await resolveVectorTileTemplate(fetchFn, options.tileJsonUrl ?? OPENFREEMAP_TILEJSON_URL, options.signal);
  let completed = 0;
  options.onProgress?.({ completed, total: tiles.length });

  const batches = await mapConcurrent(tiles, MAX_CONCURRENCY, async (tile, idx): Promise<TileFeatureBatch> => {
    if (options.signal?.aborted) throw netError('Vector tile request was cancelled.');
    const url = buildVectorTileUrl(template, tile);
    const res = await fetchFn(url, { signal: options.signal });
    let batch: TileFeatureBatch = { buildings: [], waterways: [], landuse: [], occupancyZones: [], occupancyPoints: [] };
    if (res.ok && res.status !== 204) {
      const bytes = await gunzipIfNeeded(new Uint8Array(await res.arrayBuffer()));
      try {
        batch = extractTileFeatures(decodeMvtTile(bytes, OMT_LAYERS), tile, (idx + 1) * 1_000_000);
      } catch (err) {
        throw new OpenDataDemError('open_data_decode_error', `Vector tile ${tile.z}/${tile.x}/${tile.y} is unreadable: ${String(err)}`);
      }
    } else if (!res.ok && res.status !== 404) {
      throw netError(`Vector tile ${tile.z}/${tile.x}/${tile.y} returned HTTP ${res.status}.`, res.status);
    }
    completed++;
    options.onProgress?.({ completed, total: tiles.length });
    return batch;
  });

  const zones = batches.flatMap((b) => b.occupancyZones);
  const rawBuildings = batches.flatMap((b) => b.buildings).filter((b) => centroidInside(b.ring, bbox));
  const points = batches.flatMap((b) => b.occupancyPoints);
  const buildings = assignOccupancyFromZones(rawBuildings, zones, points);
  const waterways: OsmWaterwayFeature[] = batches.flatMap((b) => b.waterways);
  const landuse: OsmLanduseFeature[] = batches.flatMap((b) => b.landuse);
  return {
    bbox,
    waterways,
    buildings,
    landuse,
    defences: [],
    counts: { waterways: waterways.length, buildings: buildings.length, landuse: landuse.length, defences: 0 },
    mirrorUsed: new URL(template.replace(/\{[xyz]\}/g, '0')).host,
    attempts: tiles.length,
    source: 'vector-tiles',
  };
}
