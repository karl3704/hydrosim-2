import { type LocalizedText } from '../scenarioTypes';

export interface GeoBbox {
  /** West longitude [deg], WGS84 (-180..180). */
  readonly west: number;
  /** South latitude [deg], WGS84 (-85..85). */
  readonly south: number;
  /** East longitude [deg], WGS84 (-180..180). */
  readonly east: number;
  /** North latitude [deg], WGS84 (-85..85). */
  readonly north: number;
}

export type OpenDataDemSource = 'terrarium' | 'copernicus-glo30';

export type OpenDataErrorCode =
  | 'open_data_invalid_bbox'
  | 'open_data_bbox_too_large'
  | 'open_data_network_error'
  | 'open_data_empty'
  | 'open_data_decode_error';

export class OpenDataDemError extends Error {
  readonly code: OpenDataErrorCode;
  readonly status?: number;

  constructor(code: OpenDataErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'OpenDataDemError';
    this.code = code;
    this.status = status;
  }
}

export interface BboxMetrics {
  readonly centerLon: number;
  readonly centerLat: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly areaKm2: number;
}

export interface TileCoord {
  readonly z: number;
  readonly x: number;
  readonly y: number;
}

export interface CopernicusTileRef {
  readonly tileId: string;
  readonly latFloor: number;
  readonly lonFloor: number;
  readonly relativePath: string;
}

export interface OpenDataRegionPreset {
  readonly id: string;
  readonly name: LocalizedText;
  readonly subtitle: LocalizedText;
  readonly bbox: GeoBbox;
  readonly defaultGridSize: 128 | 256 | 512;
}

export const EARTH_RADIUS_M = 6_378_137;
export const METERS_PER_DEG_LAT = 111_320;
export const MAX_MERCATOR_LAT = 85.05112878;
export const MIN_BBOX_SPAN_M = 100;
export const MAX_BBOX_SPAN_M = 20_000;
export const MAX_BBOX_AREA_KM2 = 100;

/** Curated real-world hydrological teaching catchments for 1-click BBox selection. */
export const OPEN_DATA_REGION_PRESETS: readonly OpenDataRegionPreset[] = Object.freeze([
  {
    id: 'ahr-valley',
    name: { en: 'Ahr Valley (Altenahr)', de: 'Ahrtal (Altenahr)' },
    subtitle: { en: 'Incised meander gorge · Germany', de: 'Tief eingeschnittene Flussschleife · DE' },
    bbox: { west: 6.968, south: 50.506, east: 7.008, north: 50.531 },
    defaultGridSize: 256,
  },
  {
    id: 'boscastle',
    name: { en: 'Boscastle Catchment', de: 'Boscastle (Cornwall)' },
    subtitle: { en: 'Steep coastal flash-flood confluence · UK', de: 'Steiles Küsten-Sturzflutgebiet · UK' },
    bbox: { west: -4.706, south: 50.674, east: -4.668, north: 50.698 },
    defaultGridSize: 256,
  },
  {
    id: 'lauterbrunnen',
    name: { en: 'Lauterbrunnen Valley', de: 'Lauterbrunnental' },
    subtitle: { en: 'Alpine glacial trough · Switzerland', de: 'Alpines Trogtal · Schweiz' },
    bbox: { west: 7.888, south: 46.578, east: 7.930, north: 46.605 },
    defaultGridSize: 256,
  },
  {
    id: 'elztal',
    name: { en: 'Elztal (Black Forest)', de: 'Elztal (Schwarzwald)' },
    subtitle: { en: 'Forested upland headwater · Germany', de: 'Bewaldetes Mittelgebirgstal · DE' },
    bbox: { west: 7.940, south: 48.078, east: 7.978, north: 48.103 },
    defaultGridSize: 256,
  },
  {
    id: 'passau',
    name: { en: 'Passau Confluence', de: 'Passau (Dreiflüsse)' },
    subtitle: { en: 'Danube–Inn–Ilz valley junction · Germany', de: 'Donau–Inn–Ilz-Zusammenfluss · DE' },
    bbox: { west: 13.442, south: 48.562, east: 13.486, north: 48.589 },
    defaultGridSize: 256,
  },
]);

export function clampLat(lat: number): number {
  return Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
}

export function clampLon(lon: number): number {
  return Math.max(-180, Math.min(180, lon));
}

/** Computes approximate local ground dimensions of a WGS84 bounding box in meters. */
export function computeBboxMetrics(bbox: GeoBbox): BboxMetrics {
  const centerLon = 0.5 * (bbox.west + bbox.east);
  const centerLat = 0.5 * (bbox.south + bbox.north);
  const cosLat = Math.max(0.08, Math.cos((clampLat(centerLat) * Math.PI) / 180));
  const widthM = Math.max(0, (bbox.east - bbox.west) * METERS_PER_DEG_LAT * cosLat);
  const heightM = Math.max(0, (bbox.north - bbox.south) * METERS_PER_DEG_LAT);
  return {
    centerLon,
    centerLat,
    widthM,
    heightM,
    areaKm2: (widthM * heightM) / 1_000_000,
  };
}

/** Validates a WGS84 bounding box against coordinate and physical area limits. */
export function validateGeoBbox(bbox: GeoBbox): BboxMetrics {
  const { west, south, east, north } = bbox;
  if (!Number.isFinite(west) || !Number.isFinite(south) || !Number.isFinite(east) || !Number.isFinite(north)) {
    throw new OpenDataDemError('open_data_invalid_bbox', 'Bounding box coordinates must be finite numbers.');
  }
  if (west < -180 || east > 180 || south < -85 || north > 85) {
    throw new OpenDataDemError('open_data_invalid_bbox', 'Coordinates must lie within [-180, 180] lon and [-85, 85] lat.');
  }
  if (east <= west || north <= south) {
    throw new OpenDataDemError('open_data_invalid_bbox', 'East must exceed West and North must exceed South.');
  }
  const metrics = computeBboxMetrics(bbox);
  if (metrics.widthM < MIN_BBOX_SPAN_M || metrics.heightM < MIN_BBOX_SPAN_M) {
    throw new OpenDataDemError(
      'open_data_invalid_bbox',
      `Selected area (${Math.round(metrics.widthM)}×${Math.round(metrics.heightM)} m) is smaller than ${MIN_BBOX_SPAN_M} m.`,
    );
  }
  if (metrics.widthM > MAX_BBOX_SPAN_M || metrics.heightM > MAX_BBOX_SPAN_M || metrics.areaKm2 > MAX_BBOX_AREA_KM2) {
    throw new OpenDataDemError(
      'open_data_bbox_too_large',
      `Selected area (${(metrics.widthM / 1000).toFixed(1)}×${(metrics.heightM / 1000).toFixed(1)} km) exceeds ${MAX_BBOX_SPAN_M / 1000} km / ${MAX_BBOX_AREA_KM2} km² limit.`,
    );
  }
  return metrics;
}

export function lonToTileX(lon: number, zoom: number): number {
  const n = 2 ** zoom;
  return ((lon + 180) / 360) * n;
}

export function latToTileY(lat: number, zoom: number): number {
  const clamped = clampLat(lat);
  const rad = (clamped * Math.PI) / 180;
  const n = 2 ** zoom;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
}

export function tileXToLon(tx: number, zoom: number): number {
  const n = 2 ** zoom;
  return (tx / n) * 360 - 180;
}

export function tileYToLat(ty: number, zoom: number): number {
  const n = 2 ** zoom;
  const rad = Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n)));
  return (rad * 180) / Math.PI;
}

/** Ground resolution [m/px] of a 256 px Web Mercator tile at the given latitude and zoom. */
export function mercatorMetersPerPixel(latDeg: number, zoom: number): number {
  const cosLat = Math.max(0.08, Math.cos((clampLat(latDeg) * Math.PI) / 180));
  return (2 * Math.PI * EARTH_RADIUS_M * cosLat) / (256 * 2 ** zoom);
}

export function listTerrariumTiles(
  bbox: GeoBbox,
  zoom: number,
): { readonly txMin: number; readonly txMax: number; readonly tyMin: number; readonly tyMax: number; readonly tiles: TileCoord[] } {
  const maxIndex = 2 ** zoom - 1;
  const txMin = Math.max(0, Math.min(maxIndex, Math.floor(lonToTileX(bbox.west, zoom))));
  const txMax = Math.max(txMin, Math.min(maxIndex, Math.floor(lonToTileX(bbox.east - 1e-10, zoom))));
  const tyMin = Math.max(0, Math.min(maxIndex, Math.floor(latToTileY(bbox.north, zoom))));
  const tyMax = Math.max(tyMin, Math.min(maxIndex, Math.floor(latToTileY(bbox.south + 1e-10, zoom))));
  const tiles: TileCoord[] = [];
  for (let y = tyMin; y <= tyMax; y++) {
    for (let x = txMin; x <= txMax; x++) {
      tiles.push({ z: zoom, x, y });
    }
  }
  return { txMin, txMax, tyMin, tyMax, tiles };
}

/** Chooses the highest Terrarium zoom in [minZoom..maxZoom] whose tile count stays <= maxTiles. */
export function chooseTerrariumZoom(bbox: GeoBbox, maxTiles = 16, minZoom = 9, maxZoom = 14): number {
  for (let z = maxZoom; z >= minZoom; z--) {
    if (listTerrariumTiles(bbox, z).tiles.length <= maxTiles) return z;
  }
  return minZoom;
}

/**
 * Builds Copernicus GLO-30 1°x1° COG tile descriptors intersecting a WGS84 bbox, using the flat
 * OpenTopography mirror layout (`COP30_hh/Copernicus_DSM_10_<N|S>yy_00_<E|W>xxx_00_DEM.tif`).
 */
export function listCopernicusTiles(bbox: GeoBbox): CopernicusTileRef[] {
  const latMin = Math.floor(bbox.south);
  const latMax = Math.floor(bbox.north - 1e-10);
  const lonMin = Math.floor(bbox.west);
  const lonMax = Math.floor(bbox.east - 1e-10);
  const refs: CopernicusTileRef[] = [];
  for (let latFloor = latMin; latFloor <= latMax; latFloor++) {
    const ns = latFloor >= 0 ? 'N' : 'S';
    const latStr = String(Math.abs(latFloor)).padStart(2, '0');
    for (let lonFloor = lonMin; lonFloor <= lonMax; lonFloor++) {
      const ew = lonFloor >= 0 ? 'E' : 'W';
      const lonStr = String(Math.abs(lonFloor)).padStart(3, '0');
      const tileId = `Copernicus_DSM_10_${ns}${latStr}_00_${ew}${lonStr}_00_DEM`;
      refs.push({
        tileId,
        latFloor,
        lonFloor,
        relativePath: `COP30_hh/${tileId}.tif`,
      });
    }
  }
  return refs;
}
