import {
  isDemNoData,
  LidarImportError,
  planResampleGrid,
  type LidarImportOptions,
  type LidarResampleMode,
  type RawDemGrid,
  type ResampledDemResult,
} from './lidarDem';

function sampleAreaAverage(
  dem: RawDemGrid,
  rx0: number,
  ry0: number,
  rx1: number,
  ry1: number,
): number {
  const { width, height, data, noDataValue } = dem;
  const ix0 = Math.max(0, Math.floor(rx0));
  const ix1 = Math.min(width - 1, Math.floor(Math.max(rx0, rx1 - 1e-9)));
  const iy0 = Math.max(0, Math.floor(ry0));
  const iy1 = Math.min(height - 1, Math.floor(Math.max(ry0, ry1 - 1e-9)));
  let sum = 0;
  let wSum = 0;
  for (let iy = iy0; iy <= iy1; iy++) {
    const wy = Math.min(iy + 1, ry1) - Math.max(iy, ry0);
    if (wy <= 0) continue;
    const rowOff = iy * width;
    for (let ix = ix0; ix <= ix1; ix++) {
      const val = data[rowOff + ix]!;
      if (isDemNoData(val, noDataValue)) continue;
      const wx = Math.min(ix + 1, rx1) - Math.max(ix, rx0);
      if (wx <= 0) continue;
      const w = wx * wy;
      sum += val * w;
      wSum += w;
    }
  }
  return wSum > 0 ? sum / wSum : Number.NaN;
}

function sampleBilinearValid(dem: RawDemGrid, scx: number, scy: number): number {
  const { width, height, data, noDataValue } = dem;
  const gx = Math.max(0, Math.min(width - 1, scx - 0.5));
  const gy = Math.max(0, Math.min(height - 1, scy - 0.5));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = gx - x0;
  const ty = gy - y0;
  const coords: readonly (readonly [number, number, number])[] = [
    [x0, y0, (1 - tx) * (1 - ty)],
    [x1, y0, tx * (1 - ty)],
    [x0, y1, (1 - tx) * ty],
    [x1, y1, tx * ty],
  ];
  let sum = 0;
  let wSum = 0;
  for (const [cx, cy, w] of coords) {
    const val = data[cy * width + cx]!;
    if (!isDemNoData(val, noDataValue)) {
      sum += val * w;
      wSum += w;
    }
  }
  return wSum > 0 ? sum / wSum : Number.NaN;
}

function fillNodataVoids(elevation: Float32Array, nx: number, ny: number): number {
  const missing: number[] = [];
  for (let i = 0; i < elevation.length; i++) {
    if (!Number.isFinite(elevation[i]!)) missing.push(i);
  }
  if (missing.length === 0) return 0;
  if (missing.length === elevation.length) {
    throw new LidarImportError('lidar_empty', 'DEM contains no finite elevation cells in the selected area.');
  }

  let curMissing = missing;
  const updatesIdx: number[] = [];
  const updatesVal: number[] = [];
  const maxPasses = nx + ny + 4;
  for (let pass = 0; pass < maxPasses && curMissing.length > 0; pass++) {
    updatesIdx.length = 0;
    updatesVal.length = 0;
    const nextMissing: number[] = [];
    for (let k = 0; k < curMissing.length; k++) {
      const idx = curMissing[k]!;
      const x = idx % nx;
      const y = (idx - x) / nx;
      let sum = 0;
      let wSum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const nyIdx = y + dy;
        if (nyIdx < 0 || nyIdx >= ny) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nxIdx = x + dx;
          if (nxIdx < 0 || nxIdx >= nx) continue;
          const v = elevation[nyIdx * nx + nxIdx]!;
          if (!Number.isFinite(v)) continue;
          const w = dx === 0 || dy === 0 ? 1.0 : 0.7071;
          sum += v * w;
          wSum += w;
        }
      }
      if (wSum > 0) {
        updatesIdx.push(idx);
        updatesVal.push(sum / wSum);
      } else {
        nextMissing.push(idx);
      }
    }
    for (let k = 0; k < updatesIdx.length; k++) {
      elevation[updatesIdx[k]!] = Math.fround(updatesVal[k]!);
    }
    curMissing = nextMissing;
  }
  return missing.length;
}

/** Crops, resamples (area-average or bilinear), and void-fills a RawDemGrid into a finite Float32Array. */
export function resampleAndCropDem(dem: RawDemGrid, options: LidarImportOptions = {}): ResampledDemResult {
  const plan = planResampleGrid(dem, options);
  const { nx, ny, sourceCropPx } = plan;
  const [sx0, sy0, sx1, sy1] = sourceCropPx;
  const stepX = (sx1 - sx0) / nx;
  const stepY = (sy1 - sy0) / ny;
  const mode: LidarResampleMode = options.resampleMode ?? 'average';
  const useArea = mode === 'average' && (stepX > 1.25 || stepY > 1.25);

  const elevation = new Float32Array(nx * ny);
  for (let oy = 0; oy < ny; oy++) {
    const ry0 = sy0 + oy * stepY;
    const ry1 = ry0 + stepY;
    const scy = 0.5 * (ry0 + ry1);
    const rowOff = oy * nx;
    for (let ox = 0; ox < nx; ox++) {
      const rx0 = sx0 + ox * stepX;
      const rx1 = rx0 + stepX;
      const val = useArea
        ? sampleAreaAverage(dem, rx0, ry0, rx1, ry1)
        : sampleBilinearValid(dem, 0.5 * (rx0 + rx1), scy);
      elevation[rowOff + ox] = Number.isFinite(val) ? Math.fround(val) : Number.NaN;
    }
  }

  const nodataFilledCells = fillNodataVoids(elevation, nx, ny);
  let minElevationM = Number.POSITIVE_INFINITY;
  let maxElevationM = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < elevation.length; i++) {
    const v = elevation[i]!;
    if (v < minElevationM) minElevationM = v;
    if (v > maxElevationM) maxElevationM = v;
  }
  return { ...plan, elevation, minElevationM, maxElevationM, nodataFilledCells };
}
