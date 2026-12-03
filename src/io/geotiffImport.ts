import { fromArrayBuffer, type GeoTIFFImage } from 'geotiff';
import {
  isDemNoData,
  type LidarImportOptions,
  LidarImportError,
  MAX_RAW_DEM_PIXELS,
  type RawDemGrid,
} from './lidarDem';
import { buildScenarioFromDem, type LidarImportResult } from './lidarScenario';

const MAX_FULL_READ_PIXELS = 16_777_216; // 4096 x 4096 safe browser RAM cap
const METERS_PER_DEG_LAT = 111_320;

interface CrsMeta {
  readonly crs?: string;
  readonly isGeographic: boolean;
  readonly linearUnitToMeters: number;
}

function hasValidTiffMagic(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 8) return false;
  const view = new DataView(buffer);
  const b0 = view.getUint8(0);
  const b1 = view.getUint8(1);
  if (b0 === 0x49 && b1 === 0x49) {
    const magic = view.getUint16(2, true);
    return magic === 42 || magic === 43;
  }
  if (b0 === 0x4d && b1 === 0x4d) {
    const magic = view.getUint16(2, false);
    return magic === 42 || magic === 43;
  }
  return false;
}

function extractCrsMeta(image: GeoTIFFImage): CrsMeta {
  const keys = image.getGeoKeys() as Record<string, unknown> | null;
  if (!keys) return { isGeographic: false, linearUnitToMeters: 1.0 };

  const projUnits = Number(keys.ProjLinearUnitsGeoKey ?? 9001);
  let linearUnitToMeters = 1.0;
  if (projUnits === 9002) linearUnitToMeters = 0.3048; // International foot
  else if (projUnits === 9003) linearUnitToMeters = 1200 / 3937; // US survey foot

  const pcs = Number(keys.ProjectedCSTypeGeoKey);
  if (Number.isInteger(pcs) && pcs >= 1024 && pcs <= 32766) {
    return { crs: `EPSG:${pcs}`, isGeographic: false, linearUnitToMeters };
  }
  const gcs = Number(keys.GeographicTypeGeoKey);
  if (Number.isInteger(gcs) && gcs >= 1024 && gcs <= 32766) {
    return { crs: `EPSG:${gcs}`, isGeographic: true, linearUnitToMeters: 1.0 };
  }
  const isGeographic = Number(keys.GTModelTypeGeoKey) === 2;
  const citationRaw =
    typeof keys.PCSCitationGeoKey === 'string'
      ? keys.PCSCitationGeoKey
      : typeof keys.GTCitationGeoKey === 'string'
        ? keys.GTCitationGeoKey
        : typeof keys.GeogCitationGeoKey === 'string'
          ? keys.GeogCitationGeoKey
          : '';
  const citation = citationRaw.replace(/\0/g, '').trim().slice(0, 80);
  return {
    crs: citation.length > 0 ? citation : undefined,
    isGeographic,
    linearUnitToMeters,
  };
}

interface SpatialScaleInfo {
  readonly cellSizeX: number;
  readonly cellSizeY: number;
  readonly flipVertical: boolean;
  readonly originX?: number;
  readonly originY?: number;
}

function extractSpatialScale(
  image: GeoTIFFImage,
  height: number,
  crsMeta: CrsMeta,
  overrideDxM?: number,
): SpatialScaleInfo {
  let rawResX: number | null = null;
  let rawResY: number | null = null;
  let originX: number | undefined;
  let originY: number | undefined;

  try {
    const res = image.getResolution();
    if (res.length >= 2 && Number.isFinite(res[0]) && Number.isFinite(res[1])) {
      rawResX = res[0]!;
      rawResY = res[1]!;
    }
  } catch {
    // Non-georeferenced TIFF: fall back cleanly below
  }
  try {
    const origin = image.getOrigin();
    if (origin.length >= 2 && Number.isFinite(origin[0]) && Number.isFinite(origin[1])) {
      originX = origin[0]!;
      originY = origin[1]!;
    }
  } catch {
    // Optional origin
  }

  const flipVertical = rawResY !== null && rawResY > 0;
  if (overrideDxM !== undefined && Number.isFinite(overrideDxM) && overrideDxM > 0) {
    return { cellSizeX: overrideDxM, cellSizeY: overrideDxM, flipVertical, originX, originY };
  }
  if (rawResX === null || rawResY === null || Math.abs(rawResX) <= 0 || Math.abs(rawResY) <= 0) {
    return { cellSizeX: 1.0, cellSizeY: 1.0, flipVertical, originX, originY };
  }

  const absX = Math.abs(rawResX);
  const absY = Math.abs(rawResY);
  const looksGeographic =
    crsMeta.isGeographic ||
    (absX < 0.01 && absY < 0.01 && originY !== undefined && Math.abs(originY) <= 90);

  if (looksGeographic) {
    const centerLat = originY !== undefined ? originY + 0.5 * rawResY * height : 45;
    const cosLat = Math.max(0.1, Math.cos((Math.max(-85, Math.min(85, centerLat)) * Math.PI) / 180));
    return {
      cellSizeX: absX * METERS_PER_DEG_LAT * cosLat,
      cellSizeY: absY * METERS_PER_DEG_LAT,
      flipVertical,
      originX,
      originY,
    };
  }
  return {
    cellSizeX: absX * crsMeta.linearUnitToMeters,
    cellSizeY: absY * crsMeta.linearUnitToMeters,
    flipVertical,
    originX,
    originY,
  };
}

/**
 * Parses a local GeoTIFF (.tif/.tiff) elevation raster offline from an ArrayBuffer.
 * Supports Float32/Float64/Int16/Uint16/Int32 bands, GDAL_NODATA, CRS GeoKeys & foot/degree scales.
 */
export async function parseGeoTiffDem(
  buffer: ArrayBuffer,
  options: { readonly overrideDxM?: number } = {},
): Promise<RawDemGrid> {
  if (!(buffer instanceof ArrayBuffer) || !hasValidTiffMagic(buffer)) {
    throw new LidarImportError('lidar_parse_error', 'Input is not a valid TIFF/GeoTIFF binary file.');
  }

  let image: GeoTIFFImage;
  try {
    const tiff = await fromArrayBuffer(buffer);
    image = await tiff.getImage(0);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new LidarImportError('lidar_parse_error', `Could not decode GeoTIFF header: ${detail}`);
  }

  const srcWidth = image.getWidth();
  const srcHeight = image.getHeight();
  if (!Number.isInteger(srcWidth) || srcWidth <= 0 || !Number.isInteger(srcHeight) || srcHeight <= 0) {
    throw new LidarImportError('lidar_parse_error', `Invalid GeoTIFF dimensions (${srcWidth}x${srcHeight}).`);
  }
  const srcPixels = srcWidth * srcHeight;
  if (srcPixels > MAX_RAW_DEM_PIXELS) {
    throw new LidarImportError(
      'lidar_parse_error',
      `GeoTIFF (${srcWidth}x${srcHeight}) exceeds maximum supported pixel limit.`,
    );
  }

  const crsMeta = extractCrsMeta(image);
  const spatial = extractSpatialScale(image, srcHeight, crsMeta, options.overrideDxM);
  const rawNoData = image.getGDALNoData();
  const noDataValue = rawNoData !== null && Number.isFinite(rawNoData) ? rawNoData : null;

  let readWidth = srcWidth;
  let readHeight = srcHeight;
  if (srcPixels > MAX_FULL_READ_PIXELS) {
    const shrink = Math.sqrt(MAX_FULL_READ_PIXELS / srcPixels);
    readWidth = Math.max(16, Math.floor(srcWidth * shrink));
    readHeight = Math.max(16, Math.floor(srcHeight * shrink));
  }

  let band: ArrayLike<number>;
  try {
    const raster = await image.readRasters({
      samples: [0],
      interleave: true,
      ...(readWidth !== srcWidth || readHeight !== srcHeight
        ? { width: readWidth, height: readHeight, resampleMethod: 'bilinear' }
        : {}),
    });
    band = raster as unknown as ArrayLike<number>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new LidarImportError('lidar_parse_error', `Could not decode GeoTIFF raster band: ${detail}`);
  }

  const expectedLen = readWidth * readHeight;
  if (band.length < expectedLen) {
    throw new LidarImportError('lidar_parse_error', 'Decoded GeoTIFF raster length is shorter than expected.');
  }

  const data = new Float32Array(expectedLen);
  for (let y = 0; y < readHeight; y++) {
    const srcY = spatial.flipVertical ? readHeight - 1 - y : y;
    const srcOff = srcY * readWidth;
    const dstOff = y * readWidth;
    for (let x = 0; x < readWidth; x++) {
      const v = Number(band[srcOff + x]);
      data[dstOff + x] = isDemNoData(v, noDataValue) ? Number.NaN : Math.fround(v);
    }
  }

  return {
    width: readWidth,
    height: readHeight,
    cellSizeX: spatial.cellSizeX * (srcWidth / readWidth),
    cellSizeY: spatial.cellSizeY * (srcHeight / readHeight),
    data,
    noDataValue: null, // NoData values normalized to NaN during Float32 conversion
    crs: crsMeta.crs,
    sourceFormat: 'geotiff',
    originX: spatial.originX,
    originY: spatial.originY,
  };
}

/** Parses a GeoTIFF ArrayBuffer and builds a validated ScenarioFileV1. */
export async function importGeoTiffToScenario(
  buffer: ArrayBuffer,
  options: LidarImportOptions = {},
): Promise<LidarImportResult> {
  const dem = await parseGeoTiffDem(buffer, { overrideDxM: options.overrideDxM });
  return buildScenarioFromDem(dem, options);
}
