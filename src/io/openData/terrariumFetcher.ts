import { type RawDemGrid } from '../lidarDem';
import {
  chooseTerrariumZoom,
  computeBboxMetrics,
  latToTileY,
  listTerrariumTiles,
  lonToTileX,
  mercatorMetersPerPixel,
  OpenDataDemError,
  type GeoBbox,
  type TileCoord,
  validateGeoBbox,
} from './geoBbox';
import { decodePngToRgba, decodeTerrariumPixel, type PngDecoderFn } from './pngDecode';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpenDataFetchProgress {
  readonly completed: number;
  readonly total: number;
}

export interface TerrariumFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly baseUrl?: string;
  readonly zoom?: number;
  readonly maxTiles?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: OpenDataFetchProgress) => void;
  readonly decodePng?: PngDecoderFn;
  /**
   * Coarse overview mosaics only (Session 25.3, upstream areas of cut rivers): skip the 20 km / 100 km² limit of
   * the simulation area. The tile count limit (`maxTiles`, ≤ 36) still applies.
   */
  readonly allowLargeBbox?: boolean;
}

export interface TerrariumFetchResult {
  readonly dem: RawDemGrid;
  readonly zoom: number;
  readonly tileCount: number;
}

export const AWS_TERRARIUM_BASE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const TILE_PX = 256;
const MAX_CONCURRENCY = 4;

/** Coordinate checks of `validateGeoBbox` without the simulation-area size limits. */
function validateCoarseBbox(bbox: GeoBbox): ReturnType<typeof computeBboxMetrics> {
  const { west, south, east, north } = bbox;
  if (![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 || south < -85 || north > 85 ||
    east <= west || north <= south) {
    throw new OpenDataDemError('open_data_invalid_bbox', 'Invalid overview bounding box.');
  }
  return computeBboxMetrics(bbox);
}

export function buildTerrariumTileUrl(tile: TileCoord, baseUrl = AWS_TERRARIUM_BASE_URL): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `${cleanBase}/${tile.z}/${tile.x}/${tile.y}.png`;
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

/**
 * Fetches AWS Elevation Tiles (Mapzen Terrarium PNG-DEM) over direct CORS HTTP,
 * decodes RGB elevation meters, mosaics tiles, and crops to the requested WGS84 bbox.
 */
export async function fetchTerrariumDem(
  bbox: GeoBbox,
  options: TerrariumFetchOptions = {},
): Promise<TerrariumFetchResult> {
  const metrics = options.allowLargeBbox ? validateCoarseBbox(bbox) : validateGeoBbox(bbox);
  const fetchFn: FetchLike = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new OpenDataDemError('open_data_network_error', 'Fetch API is unavailable in this runtime.');
  }

  const maxTiles = Math.max(1, Math.min(36, Math.round(options.maxTiles ?? 16)));
  const zoom = options.zoom !== undefined
    ? Math.max(6, Math.min(15, Math.round(options.zoom)))
    : chooseTerrariumZoom(bbox, maxTiles);
  const { txMin, txMax, tyMin, tyMax, tiles } = listTerrariumTiles(bbox, zoom);
  if (tiles.length > maxTiles) {
    throw new OpenDataDemError(
      'open_data_bbox_too_large',
      `Terrarium request requires ${tiles.length} tiles at z=${zoom} (limit ${maxTiles}).`,
    );
  }

  const decoder = options.decodePng ?? decodePngToRgba;
  const baseUrl = options.baseUrl ?? AWS_TERRARIUM_BASE_URL;
  let completed = 0;
  options.onProgress?.({ completed: 0, total: tiles.length });

  const tileImages = await mapConcurrent(tiles, MAX_CONCURRENCY, async (tile) => {
    if (options.signal?.aborted) {
      throw new OpenDataDemError('open_data_network_error', 'DEM fetch was cancelled.');
    }
    const url = buildTerrariumTileUrl(tile, baseUrl);
    let resp: Response;
    try {
      resp = await fetchFn(url, { mode: 'cors', signal: options.signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OpenDataDemError('open_data_network_error', `Network error fetching Terrarium tile: ${msg}`);
    }
    if (!resp.ok) {
      throw new OpenDataDemError(
        'open_data_network_error',
        `Terrarium tile HTTP ${resp.status} for z=${tile.z}/${tile.x}/${tile.y}.`,
        resp.status,
      );
    }
    const bytes = await resp.arrayBuffer();
    const img = await decoder(bytes);
    if (img.width !== TILE_PX || img.height !== TILE_PX) {
      throw new OpenDataDemError(
        'open_data_decode_error',
        `Unexpected Terrarium tile dimensions ${img.width}x${img.height} (expected ${TILE_PX}x${TILE_PX}).`,
      );
    }
    completed++;
    options.onProgress?.({ completed, total: tiles.length });
    return { tile, img };
  });

  const tilesX = txMax - txMin + 1;
  const tilesY = tyMax - tyMin + 1;
  const mosaicW = tilesX * TILE_PX;
  const mosaicH = tilesY * TILE_PX;
  const mosaic = new Float32Array(mosaicW * mosaicH);

  for (const { tile, img } of tileImages) {
    const offX = (tile.x - txMin) * TILE_PX;
    const offY = (tile.y - tyMin) * TILE_PX;
    const rgba = img.rgba;
    for (let py = 0; py < TILE_PX; py++) {
      const dstRow = (offY + py) * mosaicW + offX;
      const srcRow = py * TILE_PX * 4;
      for (let px = 0; px < TILE_PX; px++) {
        const s = srcRow + px * 4;
        mosaic[dstRow + px] = Math.fround(
          decodeTerrariumPixel(rgba[s]!, rgba[s + 1]!, rgba[s + 2]!),
        );
      }
    }
  }

  // Crop mosaic to exact WGS84 bbox pixel window in Web Mercator tile space
  const rawX0 = (lonToTileX(bbox.west, zoom) - txMin) * TILE_PX;
  const rawX1 = (lonToTileX(bbox.east, zoom) - txMin) * TILE_PX;
  const rawY0 = (latToTileY(bbox.north, zoom) - tyMin) * TILE_PX;
  const rawY1 = (latToTileY(bbox.south, zoom) - tyMin) * TILE_PX;

  const px0 = Math.max(0, Math.min(mosaicW - 2, Math.floor(rawX0)));
  const px1 = Math.max(px0 + 2, Math.min(mosaicW, Math.ceil(rawX1)));
  const py0 = Math.max(0, Math.min(mosaicH - 2, Math.floor(rawY0)));
  const py1 = Math.max(py0 + 2, Math.min(mosaicH, Math.ceil(rawY1)));
  const cropW = px1 - px0;
  const cropH = py1 - py0;

  const data = new Float32Array(cropW * cropH);
  for (let y = 0; y < cropH; y++) {
    const srcStart = (py0 + y) * mosaicW + px0;
    data.set(mosaic.subarray(srcStart, srcStart + cropW), y * cropW);
  }

  const resM = mercatorMetersPerPixel(metrics.centerLat, zoom);
  return {
    dem: {
      width: cropW,
      height: cropH,
      cellSizeX: resM,
      cellSizeY: resM,
      data,
      noDataValue: null,
      crs: 'EPSG:3857',
      sourceFormat: 'aws-terrarium',
      originX: bbox.west,
      originY: bbox.north,
    },
    zoom,
    tileCount: tiles.length,
  };
}
