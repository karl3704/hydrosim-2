import {
  type LidarImportOptions,
  LidarImportError,
  MAX_RAW_DEM_PIXELS,
  type RawDemGrid,
} from './lidarDem';
import { buildScenarioFromDem, type LidarImportResult } from './lidarScenario';

const DEFAULT_ASC_NODATA = -9999;

interface AscHeader {
  ncols?: number;
  nrows?: number;
  xll?: number;
  yll?: number;
  cellsize?: number;
  dx?: number;
  dy?: number;
  noDataValue: number | null;
  hasOriginX: boolean;
  hasOriginY: boolean;
}

const HEADER_KEYS = new Set([
  'ncols',
  'nrows',
  'xllcorner',
  'yllcorner',
  'xllcenter',
  'yllcenter',
  'cellsize',
  'dx',
  'dy',
  'nodata_value',
]);

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function parseHeaderLine(line: string, header: AscHeader): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  const parts = trimmed.split(/\s+/);
  const key = parts[0]?.toLowerCase() ?? '';
  if (!HEADER_KEYS.has(key)) return false;
  if (parts.length !== 2) {
    throw new LidarImportError('lidar_parse_error', `Malformed ESRI ASCII header line: "${trimmed}".`);
  }
  const value = Number(parts[1]);
  if (!Number.isFinite(value)) {
    throw new LidarImportError('lidar_parse_error', `Invalid numeric value for "${key}" in ESRI ASCII header.`);
  }
  switch (key) {
    case 'ncols': header.ncols = value; break;
    case 'nrows': header.nrows = value; break;
    case 'xllcorner':
    case 'xllcenter': header.xll = value; header.hasOriginX = true; break;
    case 'yllcorner':
    case 'yllcenter': header.yll = value; header.hasOriginY = true; break;
    case 'cellsize': header.cellsize = value; break;
    case 'dx': header.dx = value; break;
    case 'dy': header.dy = value; break;
    case 'nodata_value': header.noDataValue = value; break;
  }
  return true;
}

/**
 * Parses an ESRI ASCII Grid (.asc) elevation raster into a north-up RawDemGrid.
 * Uses a streaming index scanner to avoid allocating millions of temporary strings.
 */
export function parseEsriAsciiGrid(
  rawText: string,
  options: { readonly overrideDxM?: number; readonly crs?: string } = {},
): RawDemGrid {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new LidarImportError('lidar_parse_error', 'ESRI ASCII file is empty.');
  }
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const header: AscHeader = { noDataValue: DEFAULT_ASC_NODATA, hasOriginX: false, hasOriginY: false };

  let pos = 0;
  const len = text.length;
  let dataStartPos = 0;

  while (pos < len) {
    let lineEnd = text.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = len;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      pos = lineEnd + 1;
      dataStartPos = pos;
      continue;
    }
    const isHeader = parseHeaderLine(line, header);
    if (!isHeader) {
      dataStartPos = pos;
      break;
    }
    pos = lineEnd + 1;
    dataStartPos = pos;
  }

  const { ncols, nrows } = header;
  if (ncols === undefined || !Number.isInteger(ncols) || ncols <= 0) {
    throw new LidarImportError('lidar_parse_error', 'ESRI ASCII header missing valid positive integer ncols.');
  }
  if (nrows === undefined || !Number.isInteger(nrows) || nrows <= 0) {
    throw new LidarImportError('lidar_parse_error', 'ESRI ASCII header missing valid positive integer nrows.');
  }
  const totalCells = ncols * nrows;
  if (totalCells > MAX_RAW_DEM_PIXELS) {
    throw new LidarImportError('lidar_parse_error', `ESRI ASCII grid (${ncols}x${nrows}) exceeds maximum supported size.`);
  }

  const rawDx = options.overrideDxM ?? header.dx ?? header.cellsize;
  const rawDy = options.overrideDxM ?? header.dy ?? header.cellsize;
  if (rawDx === undefined || rawDy === undefined || !Number.isFinite(rawDx) || !Number.isFinite(rawDy) || rawDx <= 0 || rawDy <= 0) {
    throw new LidarImportError('lidar_parse_error', 'ESRI ASCII header missing valid positive cellsize (or dx/dy).');
  }

  const data = new Float32Array(totalCells);
  let cursor = dataStartPos;
  let count = 0;

  while (cursor < len && count < totalCells) {
    while (cursor < len && isWhitespace(text.charCodeAt(cursor))) cursor++;
    if (cursor >= len) break;
    const tokStart = cursor;
    while (cursor < len && !isWhitespace(text.charCodeAt(cursor))) cursor++;
    const tok = text.slice(tokStart, cursor);
    if (tok === 'NaN' || tok === 'nan' || tok === 'NAN') {
      data[count++] = Number.NaN;
      continue;
    }
    const val = Number(tok);
    if (!Number.isFinite(val)) {
      throw new LidarImportError(
        'lidar_parse_error',
        `Invalid elevation token "${tok.slice(0, 24)}" at cell ${count} in ESRI ASCII grid.`,
      );
    }
    data[count++] = Math.fround(val);
  }

  if (count < totalCells) {
    throw new LidarImportError(
      'lidar_parse_error',
      `Truncated ESRI ASCII raster: expected ${totalCells} cells (${ncols}x${nrows}), found ${count}.`,
    );
  }

  return {
    width: ncols,
    height: nrows,
    cellSizeX: rawDx,
    cellSizeY: rawDy,
    data,
    noDataValue: header.noDataValue,
    crs: options.crs?.trim() || undefined,
    sourceFormat: 'esri-ascii',
    ...(header.hasOriginX && header.xll !== undefined ? { originX: header.xll } : {}),
    ...(header.hasOriginY && header.yll !== undefined ? { originY: header.yll } : {}),
  };
}

/** Parses an ESRI ASCII (.asc) file and builds a validated ScenarioFileV1. */
export function importEsriAsciiToScenario(
  text: string,
  options: LidarImportOptions = {},
): LidarImportResult {
  const dem = parseEsriAsciiGrid(text, { overrideDxM: options.overrideDxM });
  return buildScenarioFromDem(dem, options);
}
