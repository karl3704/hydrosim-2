export interface TerrainGridMetrics {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly halfW: number;
  readonly halfD: number;
  readonly verticalExaggeration: number;
}

/** Curated natural surface albedos (linear-friendly sRGB [0..1]) indexed by VEG_TYPES 0..7. */
export const LANDUSE_BASE_COLORS: readonly (readonly [number, number, number])[] = Object.freeze([
  [0.57, 0.50, 0.41], // 0: bare soil / scree
  [0.42, 0.40, 0.38], // 1: urban / warm dark asphalt (distinct from cool water tones)
  [0.37, 0.51, 0.25], // 2: grassland / meadow
  [0.56, 0.52, 0.29], // 3: cropland / arable terrace
  [0.34, 0.43, 0.24], // 4: shrubland / heath
  [0.24, 0.39, 0.20], // 5: deciduous forest floor
  [0.18, 0.30, 0.19], // 6: coniferous forest floor
  [0.29, 0.40, 0.28], // 7: riparian wetland / floodplain
]);

const ROCK_SLOPE_COLOR: readonly [number, number, number] = [0.43, 0.42, 0.40];
const HIGH_ROCK_COLOR: readonly [number, number, number] = [0.56, 0.55, 0.53];

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function createTerrainGridMetrics(
  nx: number,
  ny: number,
  dx: number,
  verticalExaggeration = 1.0,
): TerrainGridMetrics {
  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2) {
    throw new RangeError(`Terrain grid dimensions must be integers >= 2 (got ${nx}x${ny}).`);
  }
  if (!Number.isFinite(dx) || dx <= 0) {
    throw new RangeError(`Terrain cell spacing dx must be finite and > 0 (got ${dx}).`);
  }
  if (!Number.isFinite(verticalExaggeration) || verticalExaggeration <= 0) {
    throw new RangeError(`verticalExaggeration must be finite and > 0 (got ${verticalExaggeration}).`);
  }
  const widthM = nx * dx;
  const depthM = ny * dx;
  return {
    nx,
    ny,
    dx,
    widthM,
    depthM,
    halfW: widthM * 0.5,
    halfD: depthM * 0.5,
    verticalExaggeration,
  };
}

/** Maps a cell center (cx, cy) to world XZ coordinates centered around (0, 0). */
export function cellToWorldXZ(metrics: TerrainGridMetrics, cx: number, cy: number): [number, number] {
  return [(cx + 0.5) * metrics.dx - metrics.halfW, (cy + 0.5) * metrics.dx - metrics.halfD];
}

/** Maps a world XZ coordinate back to grid cell [cx, cy], or null if outside domain bounds. */
export function worldXZToCell(
  metrics: TerrainGridMetrics,
  wx: number,
  wz: number,
): [number, number] | null {
  const fx = (wx + metrics.halfW) / metrics.dx;
  const fz = (wz + metrics.halfD) / metrics.dx;
  if (fx < 0 || fx > metrics.nx || fz < 0 || fz > metrics.ny) {
    return null;
  }
  const cx = Math.min(metrics.nx - 1, Math.floor(fx));
  const cy = Math.min(metrics.ny - 1, Math.floor(fz));
  return cx < 0 || cy < 0 ? null : [cx, cy];
}

/** Bilinearly samples world-space terrain height (with vertical exaggeration) at world (wx, wz). */
export function sampleElevationBilinear(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  wx: number,
  wz: number,
): number {
  const { nx, ny, dx, halfW, halfD, verticalExaggeration } = metrics;
  const gx = Math.max(0, Math.min(nx - 1, (wx + halfW) / dx - 0.5));
  const gz = Math.max(0, Math.min(ny - 1, (wz + halfD) / dx - 0.5));
  const x0 = Math.floor(gx);
  const z0 = Math.floor(gz);
  const x1 = Math.min(nx - 1, x0 + 1);
  const z1 = Math.min(ny - 1, z0 + 1);
  const tx = gx - x0;
  const tz = gz - z0;

  const h00 = elevation[z0 * nx + x0] ?? 0;
  const h10 = elevation[z0 * nx + x1] ?? 0;
  const h01 = elevation[z1 * nx + x0] ?? 0;
  const h11 = elevation[z1 * nx + x1] ?? 0;

  const h0 = h00 + (h10 - h00) * tx;
  const h1 = h01 + (h11 - h01) * tx;
  return (h0 + (h1 - h0) * tz) * verticalExaggeration;
}

/** Computes exact unit-length analytical surface normal via central/one-sided finite differences. */
export function computeAnalyticalNormal(
  elevation: Float32Array,
  nx: number,
  ny: number,
  dx: number,
  cx: number,
  cy: number,
  verticalExaggeration = 1.0,
): [number, number, number] {
  const xm = cx > 0 ? cx - 1 : 0;
  const xp = cx < nx - 1 ? cx + 1 : nx - 1;
  const ym = cy > 0 ? cy - 1 : 0;
  const yp = cy < ny - 1 ? cy + 1 : ny - 1;

  const spanX = Math.max(1, xp - xm) * dx;
  const spanY = Math.max(1, yp - ym) * dx;

  const dzdx = (((elevation[cy * nx + xp] ?? 0) - (elevation[cy * nx + xm] ?? 0)) * verticalExaggeration) / spanX;
  const dzdz = (((elevation[yp * nx + cx] ?? 0) - (elevation[ym * nx + cx] ?? 0)) * verticalExaggeration) / spanY;

  const invLen = 1 / Math.hypot(-dzdx, 1, -dzdz);
  const nxOut = -dzdx * invLen;
  const nzOut = -dzdz * invLen;
  return [nxOut === 0 ? 0 : nxOut, invLen, nzOut === 0 ? 0 : nzOut];
}

/** Computes slope-dependent rock/soil/landuse base color in [0..1] RGB. */
export function computeTerrainSplatRgb(
  landuseId: number,
  normalY: number,
  elevationM: number,
  minZ: number,
  maxZ: number,
): [number, number, number] {
  const base = LANDUSE_BASE_COLORS[landuseId] ?? LANDUSE_BASE_COLORS[0]!;
  const slope = clamp01(1 - Math.max(0, Math.min(1, normalY)));
  const rockWeight = smoothstep(0.08, 0.32, slope);
  const relHeight = maxZ > minZ + 1e-3 ? clamp01((elevationM - minZ) / (maxZ - minZ)) : 0.5;

  const rockR = ROCK_SLOPE_COLOR[0] + (HIGH_ROCK_COLOR[0] - ROCK_SLOPE_COLOR[0]) * relHeight * 0.5;
  const rockG = ROCK_SLOPE_COLOR[1] + (HIGH_ROCK_COLOR[1] - ROCK_SLOPE_COLOR[1]) * relHeight * 0.5;
  const rockB = ROCK_SLOPE_COLOR[2] + (HIGH_ROCK_COLOR[2] - ROCK_SLOPE_COLOR[2]) * relHeight * 0.5;

  const elevTint = 0.92 + 0.14 * relHeight;
  const r = base[0] * elevTint * (1 - rockWeight) + rockR * rockWeight;
  const g = base[1] * elevTint * (1 - rockWeight) + rockG * rockWeight;
  const b = base[2] * elevTint * (1 - rockWeight) + rockB * rockWeight;
  return [clamp01(r), clamp01(g), clamp01(b)];
}

/** Applies live wet-soil albedo darkening for surface saturation moisture in [0..1]. */
export function applySurfaceMoistureDarkening(
  rgb: readonly [number, number, number],
  moisture: number,
): [number, number, number] {
  const m = clamp01(moisture);
  const darken = 1 - 0.42 * m;
  return [
    clamp01(rgb[0] * darken * (1 + 0.08 * m)),
    clamp01(rgb[1] * darken * (1 + 0.04 * m)),
    clamp01(rgb[2] * darken),
  ];
}

/** Landuse sentinel the Worker writes for cells outside a free map shape (Session 25.1). */
export const OUTSIDE_MAP_LANDUSE = 255;

/** Returns `veg` with every cell outside the map shape set to bare (0), so no trees float over the void. */
export function maskVegOutsideMap(veg: Uint8Array, landuse: Uint8Array): Uint8Array {
  let out: Uint8Array | null = null;
  for (let i = 0; i < landuse.length; i++) {
    if (landuse[i] !== OUTSIDE_MAP_LANDUSE) continue;
    out ??= new Uint8Array(veg);
    out[i] = 0;
  }
  return out ?? veg;
}

/**
 * Bakes per-cell landuse + slope-rock RGBA texture bytes (called only when terrainRevision changes).
 * Alpha = map coverage: 255 inside, 0 outside the map shape (the shader discards below 0.5 → bilinear cut at the cell edge).
 */
export function bakeTerrainBaseColorRgba(
  elevation: Float32Array,
  landuse: Uint8Array,
  metrics: TerrainGridMetrics,
  outRgba: Uint8Array,
): { readonly minZ: number; readonly maxZ: number } {
  const { nx, ny, dx, verticalExaggeration } = metrics;
  const cellCount = nx * ny;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < cellCount; i++) {
    if (landuse[i] === OUTSIDE_MAP_LANDUSE) continue;
    const z = elevation[i] ?? 0;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minZ)) {
    minZ = 0;
    maxZ = 0;
  }

  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const idx = y * nx + x;
      const [, normalY] = computeAnalyticalNormal(elevation, nx, ny, dx, x, y, verticalExaggeration);
      const [r, g, b] = computeTerrainSplatRgb(
        landuse[idx] ?? 0,
        normalY,
        elevation[idx] ?? 0,
        minZ,
        maxZ,
      );
      const off = idx * 4;
      outRgba[off] = Math.round(r * 255);
      outRgba[off + 1] = Math.round(g * 255);
      outRgba[off + 2] = Math.round(b * 255);
      outRgba[off + 3] = landuse[idx] === OUTSIDE_MAP_LANDUSE ? 0 : 255;
    }
  }
  return { minZ, maxZ };
}
