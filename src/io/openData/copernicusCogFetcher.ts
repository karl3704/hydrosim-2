import { BaseClient, BaseResponse, fromCustomClient, type GeoTIFFImage } from 'geotiff';
import { isDemNoData, type RawDemGrid } from '../lidarDem';
import {
  listCopernicusTiles,
  METERS_PER_DEG_LAT,
  OpenDataDemError,
  type CopernicusTileRef,
  type GeoBbox,
  validateGeoBbox,
} from './geoBbox';
import { type FetchLike, type OpenDataFetchProgress } from './terrariumFetcher';

/** Key-less CORS GLO-30 COG mirror (OpenTopography S3); the AWS bucket sends no CORS header (2026-12-04). */
export const COPERNICUS_GLO30_BASE_URL = 'https://opentopography.s3.sdsc.edu/raster/COP30';

export interface CopernicusFetchOptions {
  readonly fetchFn?: FetchLike;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: OpenDataFetchProgress) => void;
}

export interface CopernicusFetchResult {
  readonly dem: RawDemGrid;
  readonly tileCount: number;
}

class InjectedFetchResponse extends BaseResponse {
  private readonly resp: Response;
  constructor(resp: Response) { super(); this.resp = resp; }
  override get status(): number { return this.resp.status; }
  override get ok(): boolean { return this.resp.ok; }
  override getHeader(name: string): string | undefined { return this.resp.headers.get(name) ?? undefined; }
  override getData(): Promise<ArrayBuffer> { return this.resp.arrayBuffer(); }
}

class InjectedFetchClient extends BaseClient {
  private readonly fetchFn: FetchLike;
  lastStatus: number | null = null;
  constructor(url: string, fetchFn: FetchLike) { super(url); this.fetchFn = fetchFn; }
  override async request(options: RequestInit = {}): Promise<BaseResponse> {
    const fetchFn = this.fetchFn; // plain call: `this.fetchFn(...)` throws "Illegal invocation" for window.fetch
    const resp = await fetchFn(this.url, { mode: 'cors', headers: options.headers, signal: options.signal });
    this.lastStatus = resp.status;
    return new InjectedFetchResponse(resp);
  }
}

interface LoadedCogWindow {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly width: number;
  readonly height: number;
  readonly resXDeg: number;
  readonly resYDeg: number;
  readonly data: Float32Array;
}

export function buildCopernicusTileUrl(ref: CopernicusTileRef, baseUrl = COPERNICUS_GLO30_BASE_URL): string {
  return `${baseUrl.replace(/\/+$/, '')}/${ref.relativePath}`;
}

async function readSingleCogTileWindow(
  url: string,
  bbox: GeoBbox,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<LoadedCogWindow | null> {
  let image: GeoTIFFImage;
  const client = new InjectedFetchClient(url, fetchFn);
  try {
    const tiff = await fromCustomClient(client, { allowFullFile: true }, signal);
    image = await tiff.getImage(0);
  } catch (err) {
    if (client.lastStatus === 404) return null;
    const msg = err instanceof Error ? err.message : String(err);
    throw new OpenDataDemError('open_data_network_error', `Copernicus COG request failed: ${msg}`, client.lastStatus ?? undefined);
  }

  const imgW = image.getWidth();
  const imgH = image.getHeight();
  const rawBounds = image.getBoundingBox();
  const [tileW, tileS, tileE, tileN] = [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]];
  if (
    tileW === undefined || tileS === undefined || tileE === undefined || tileN === undefined ||
    !Number.isFinite(tileW + tileS + tileE + tileN) || tileE <= tileW || tileN <= tileS
  ) {
    throw new OpenDataDemError('open_data_decode_error', 'Copernicus COG has invalid geographic bounds.');
  }

  const subW = Math.max(tileW, bbox.west);
  const subE = Math.min(tileE, bbox.east);
  const subS = Math.max(tileS, bbox.south);
  const subN = Math.min(tileN, bbox.north);
  if (subE <= subW || subN <= subS) return null;

  const degPerPxX = (tileE - tileW) / imgW;
  const degPerPxY = (tileN - tileS) / imgH;
  const wx0 = Math.max(0, Math.min(imgW - 1, Math.floor((subW - tileW) / degPerPxX)));
  const wx1 = Math.max(wx0 + 1, Math.min(imgW, Math.ceil((subE - tileW) / degPerPxX)));
  const wy0 = Math.max(0, Math.min(imgH - 1, Math.floor((tileN - subN) / degPerPxY)));
  const wy1 = Math.max(wy0 + 1, Math.min(imgH, Math.ceil((tileN - subS) / degPerPxY)));
  const winW = wx1 - wx0;
  const winH = wy1 - wy0;

  let band: ArrayLike<number>;
  try {
    const raster = await image.readRasters({ window: [wx0, wy0, wx1, wy1], samples: [0], interleave: true, signal });
    band = raster as unknown as ArrayLike<number>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new OpenDataDemError('open_data_decode_error', `Could not read Copernicus COG window: ${msg}`);
  }

  const rawNoData = image.getGDALNoData();
  const noData = rawNoData !== null && Number.isFinite(rawNoData) ? rawNoData : null;
  const data = new Float32Array(winW * winH);
  for (let i = 0; i < data.length; i++) {
    const v = Number(band[i]);
    data[i] = isDemNoData(v, noData) ? Number.NaN : Math.fround(v);
  }
  return {
    west: tileW + wx0 * degPerPxX,
    east: tileW + wx1 * degPerPxX,
    north: tileN - wy0 * degPerPxY,
    south: tileN - wy1 * degPerPxY,
    width: winW,
    height: winH,
    resXDeg: degPerPxX,
    resYDeg: degPerPxY,
    data,
  };
}

function sampleWindowBilinear(win: LoadedCogWindow, lon: number, lat: number): number {
  const gx = Math.max(0, Math.min(win.width - 1, (lon - win.west) / win.resXDeg - 0.5));
  const gy = Math.max(0, Math.min(win.height - 1, (win.north - lat) / win.resYDeg - 0.5));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(win.width - 1, x0 + 1);
  const y1 = Math.min(win.height - 1, y0 + 1);
  const tx = gx - x0;
  const ty = gy - y0;
  const samples = [
    [win.data[y0 * win.width + x0]!, (1 - tx) * (1 - ty)],
    [win.data[y0 * win.width + x1]!, tx * (1 - ty)],
    [win.data[y1 * win.width + x0]!, (1 - tx) * ty],
    [win.data[y1 * win.width + x1]!, tx * ty],
  ] as const;
  let sum = 0;
  let wSum = 0;
  for (const [val, w] of samples) {
    if (Number.isFinite(val)) { sum += val * w; wSum += w; }
  }
  return wSum > 0 ? Math.fround(sum / wSum) : Number.NaN;
}

/**
 * Fetches Copernicus GLO-30 Cloud-Optimized GeoTIFF windows over direct CORS HTTP Range requests
 * and stitches multi-tile crossings into a north-up RawDemGrid.
 */
export async function fetchCopernicusCogDem(
  bbox: GeoBbox,
  options: CopernicusFetchOptions = {},
): Promise<CopernicusFetchResult> {
  const metrics = validateGeoBbox(bbox);
  const fetchFn: FetchLike = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new OpenDataDemError('open_data_network_error', 'Fetch API is unavailable in this runtime.');
  }

  const refs = listCopernicusTiles(bbox);
  if (refs.length > 4) {
    throw new OpenDataDemError('open_data_bbox_too_large', `Copernicus request spans ${refs.length} tiles (max 4).`);
  }
  const baseUrl = options.baseUrl ?? COPERNICUS_GLO30_BASE_URL;
  options.onProgress?.({ completed: 0, total: refs.length });

  const windows: LoadedCogWindow[] = [];
  for (let i = 0; i < refs.length; i++) {
    if (options.signal?.aborted) {
      throw new OpenDataDemError('open_data_network_error', 'DEM fetch was cancelled.');
    }
    const url = buildCopernicusTileUrl(refs[i]!, baseUrl);
    const win = await readSingleCogTileWindow(url, bbox, fetchFn, options.signal);
    if (win) windows.push(win);
    options.onProgress?.({ completed: i + 1, total: refs.length });
  }

  if (windows.length === 0) {
    throw new OpenDataDemError('open_data_empty', 'No Copernicus GLO-30 elevation tiles exist for this bounding box.');
  }

  const cosLat = Math.max(0.08, Math.cos((Math.max(-85, Math.min(85, metrics.centerLat)) * Math.PI) / 180));
  if (windows.length === 1 && refs.length === 1) {
    const w = windows[0]!;
    return {
      dem: {
        width: w.width,
        height: w.height,
        cellSizeX: w.resXDeg * METERS_PER_DEG_LAT * cosLat,
        cellSizeY: w.resYDeg * METERS_PER_DEG_LAT,
        data: w.data,
        noDataValue: null,
        crs: 'EPSG:4326',
        sourceFormat: 'copernicus-glo30',
        originX: w.west,
        originY: w.north,
      },
      tileCount: 1,
    };
  }

  // Stitch across 1-degree tile boundaries onto a unified geographic grid
  const resXDeg = Math.min(...windows.map((w) => w.resXDeg));
  const resYDeg = Math.min(...windows.map((w) => w.resYDeg));
  const outW = Math.max(2, Math.round((bbox.east - bbox.west) / resXDeg));
  const outH = Math.max(2, Math.round((bbox.north - bbox.south) / resYDeg));
  const stitched = new Float32Array(outW * outH);
  stitched.fill(Number.NaN);

  for (let y = 0; y < outH; y++) {
    const lat = bbox.north - (y + 0.5) * resYDeg;
    const rowOff = y * outW;
    for (let x = 0; x < outW; x++) {
      const lon = bbox.west + (x + 0.5) * resXDeg;
      const hit = windows.find((w) => lon >= w.west - 1e-9 && lon <= w.east + 1e-9 && lat >= w.south - 1e-9 && lat <= w.north + 1e-9);
      stitched[rowOff + x] = hit ? sampleWindowBilinear(hit, lon, lat) : 0;
    }
  }

  return {
    dem: {
      width: outW,
      height: outH,
      cellSizeX: resXDeg * METERS_PER_DEG_LAT * cosLat,
      cellSizeY: resYDeg * METERS_PER_DEG_LAT,
      data: stitched,
      noDataValue: null,
      crs: 'EPSG:4326',
      sourceFormat: 'copernicus-glo30',
      originX: bbox.west,
      originY: bbox.north,
    },
    tileCount: windows.length,
  };
}
