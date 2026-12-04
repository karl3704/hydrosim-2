import { buildFlowGrid, receiverOf, type FlowGrid } from './catchmentDelineation';
import { chooseTerrariumZoom, computeBboxMetrics, latToTileY, mercatorMetersPerPixel, type GeoBbox } from './geoBbox';
import { type PngDecoderFn } from './pngDecode';
import { fetchTerrariumDem, type FetchLike } from './terrariumFetcher';

/**
 * Coarse overview DEM around the simulated area (Session 25.3): the upstream area of a river that enters the map
 * from outside is delineated here (same Priority-Flood + D8 as the catchments, on a coarser Terrarium zoom).
 */

export type UpstreamSearch = 'standard' | 'wide';

/** Search margin around the map [m] and tile budget per search mode. */
export const UPSTREAM_SEARCH: Record<UpstreamSearch, { readonly marginM: number; readonly maxTiles: number }> = {
  standard: { marginM: 12_000, maxTiles: 16 },
  wide: { marginM: 35_000, maxTiles: 36 },
};

export interface UpstreamDem {
  readonly grid: FlowGrid;
  readonly bbox: GeoBbox;
  readonly cellAreaKm2: number;
  /** Highest filled elevation upstream of each cell (itself included) [m]. */
  readonly maxUpstreamZ: Float64Array;
  /** 1 = the upstream area of the cell reaches the edge of the overview (so it is probably larger). */
  readonly reachesEdge: Uint8Array;
  readonly zoom: number;
  readonly search: UpstreamSearch;
}

/** Map bbox grown by `marginM` on every side (clamped to valid coordinates). */
export function expandBbox(bbox: GeoBbox, marginM: number): GeoBbox {
  const m = computeBboxMetrics(bbox);
  const dLat = marginM / 111_320;
  const dLon = marginM / (111_320 * Math.max(0.08, Math.cos((m.centerLat * Math.PI) / 180)));
  return {
    west: Math.max(-180, bbox.west - dLon), east: Math.min(180, bbox.east + dLon),
    south: Math.max(-85, bbox.south - dLat), north: Math.min(85, bbox.north + dLat),
  };
}

/** Overview pixel coordinates of a WGS84 point (Web Mercator rows, like the Terrarium mosaic). */
export function lonLatToOverviewPx(up: Pick<UpstreamDem, 'bbox' | 'grid' | 'zoom'>, lon: number, lat: number): readonly [number, number] {
  const { bbox, grid, zoom } = up;
  const yN = latToTileY(bbox.north, zoom); const yS = latToTileY(bbox.south, zoom);
  return [((lon - bbox.west) / (bbox.east - bbox.west)) * grid.nx, ((latToTileY(lat, zoom) - yN) / (yS - yN)) * grid.ny];
}

/** Upstream maxima and edge contact, propagated once in upstream → downstream order. */
export function upstreamAttributes(grid: FlowGrid): { readonly maxUpstreamZ: Float64Array; readonly reachesEdge: Uint8Array } {
  const { nx, ny, filled, dir, order } = grid;
  const maxUp = Float64Array.from(filled);
  const edge = new Uint8Array(nx * ny);
  for (let x = 0; x < nx; x++) { edge[x] = 1; edge[(ny - 1) * nx + x] = 1; }
  for (let y = 0; y < ny; y++) { edge[y * nx] = 1; edge[y * nx + nx - 1] = 1; }
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    const r = receiverOf(dir, nx, i);
    if (r < 0) continue;
    if (maxUp[i]! > maxUp[r]!) maxUp[r] = maxUp[i]!;
    if (edge[i] === 1) edge[r] = 1;
  }
  return { maxUpstreamZ: maxUp, reachesEdge: edge };
}

/** Builds the overview from an elevation raster (exported for Node tests without network). */
export function buildUpstreamDem(
  elevation: ArrayLike<number>, nx: number, ny: number, bbox: GeoBbox, zoom: number, search: UpstreamSearch,
): UpstreamDem {
  const grid = buildFlowGrid(elevation, nx, ny);
  const res = mercatorMetersPerPixel(computeBboxMetrics(bbox).centerLat, zoom);
  return { grid, bbox, cellAreaKm2: (res * res) / 1e6, ...upstreamAttributes(grid), zoom, search };
}

export interface UpstreamFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly signal?: AbortSignal;
  readonly decodePng?: PngDecoderFn;
}

/** Downloads the coarse overview (≤ 16 or ≤ 36 Terrarium tiles) and delineates it. */
export async function fetchUpstreamDem(mapBbox: GeoBbox, search: UpstreamSearch, options: UpstreamFetchOptions = {}): Promise<UpstreamDem> {
  const cfg = UPSTREAM_SEARCH[search];
  const bbox = expandBbox(mapBbox, cfg.marginM);
  const zoom = chooseTerrariumZoom(bbox, cfg.maxTiles, 7, 11);
  const res = await fetchTerrariumDem(bbox, {
    zoom, maxTiles: cfg.maxTiles, allowLargeBbox: true,
    fetchFn: options.fetchFn, signal: options.signal, decodePng: options.decodePng,
  });
  return buildUpstreamDem(res.dem.data, res.dem.width, res.dem.height, bbox, zoom, search);
}
