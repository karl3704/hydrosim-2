/**
 * Deterministic starting terrains for the "New map" wizard (Session 24.3).
 *
 * Pure numerics: no DOM, no RNG state, no `Math.sin`/`Math.cos` (their last bit can differ between JS engines),
 * so the same `(kind, nx, ny, dx, seed)` always yields a bit-identical Float32Array on every host.
 * All shapes drain towards the east edge (+x) so rain has a natural way out.
 */

export const BLANK_TERRAIN_KINDS = ['flat', 'tilted', 'v_valley', 'u_valley', 'hills'] as const;
export type BlankTerrainKind = (typeof BLANK_TERRAIN_KINDS)[number];

/** Elevation of the lowest point of every starting terrain [m a.s.l.] (keeps all values comfortably positive). */
export const BLANK_BASE_ELEVATION_M = 50;

/** Tilted plane: 2 % fall towards the east. */
const TILT_SLOPE = 0.02;
/** Valley and hill terrains: gentle 1 % / 0.8 % fall along the main direction. */
const VALLEY_ALONG_SLOPE = 0.01;
const HILLS_ALONG_SLOPE = 0.008;
/** Side slopes of the valleys reach 6 % of the map length in height, capped at 80 m. */
const VALLEY_RELIEF_FRACTION = 0.06;
const VALLEY_RELIEF_CAP_M = 80;
/** Hills: bumps rise up to 2 % of the longest side (cap 20 m) above the gentle fall, never below it (slopes stay near 5 %). */
const HILLS_AMPLITUDE_FRACTION = 0.02;
const HILLS_AMPLITUDE_CAP_M = 20;
const HILLS_WAVELENGTH_DIVISOR = 2.5;
/** The hills fade out over the last 20 % towards the east so the outlet edge is smooth and free-draining. */
const HILLS_OUTLET_FADE = 0.2;
/** Rounds the sharp V bottom so the thalweg is a few cells wide instead of a numerical knife edge. */
const V_ROUNDING = 0.03;
/** Half-width (fraction of the half map length) of the flat U-valley floor. */
const U_FLOOR_HALF = 0.18;

/** Integer hash -> [0, 1). Uses only 32-bit integer maths, therefore identical on every engine. */
function hashUnit(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iy | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function quintic(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Smooth value noise in [-1, 1]. */
function valueNoise(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = quintic(x - x0);
  const fy = quintic(y - y0);
  const a = hashUnit(x0, y0, seed);
  const b = hashUnit(x0 + 1, y0, seed);
  const c = hashUnit(x0, y0 + 1, seed);
  const d = hashUnit(x0 + 1, y0 + 1, seed);
  const top = a + (b - a) * fx;
  const bottom = c + (d - c) * fx;
  return (top + (bottom - top) * fy) * 2 - 1;
}

/** Fractal noise (3 octaves, each half as strong) normalised to roughly [-1, 1]. */
export function fractalNoise(x: number, y: number, seed: number): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < 3; o++) {
    sum += amp * valueNoise(x * freq, y * freq, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/** Cross-valley rise [m] at normalised distance `d` in [0, 1] from the valley axis. */
function crossValleyRise(kind: 'v_valley' | 'u_valley', d: number, reliefM: number): number {
  if (kind === 'v_valley') return reliefM * (Math.sqrt(d * d + V_ROUNDING * V_ROUNDING) - V_ROUNDING);
  const t = Math.max(0, (d - U_FLOOR_HALF) / (1 - U_FLOOR_HALF));
  return reliefM * 0.8 * t * t;
}

/** Builds the bed elevation raster z [m] (row-major, `nx * ny`, Float32). */
export function generateBlankElevation(
  kind: BlankTerrainKind,
  nx: number,
  ny: number,
  dx: number,
  seed = 1,
): Float32Array {
  const z = new Float32Array(nx * ny);
  const widthM = nx * dx;
  const lengthM = ny * dx;
  const halfLength = lengthM / 2;
  const reliefM = Math.min(VALLEY_RELIEF_CAP_M, VALLEY_RELIEF_FRACTION * lengthM);
  const hillAmp = Math.min(HILLS_AMPLITUDE_CAP_M, HILLS_AMPLITUDE_FRACTION * Math.max(widthM, lengthM));
  const wavelength = Math.max(widthM, lengthM) / HILLS_WAVELENGTH_DIVISOR;

  for (let y = 0; y < ny; y++) {
    const ym = (y + 0.5) * dx;
    for (let x = 0; x < nx; x++) {
      const xm = (x + 0.5) * dx;
      const toEast = widthM - xm;
      let elev = BLANK_BASE_ELEVATION_M;
      if (kind === 'tilted') {
        elev += TILT_SLOPE * toEast;
      } else if (kind === 'v_valley' || kind === 'u_valley') {
        const d = Math.min(1, Math.abs(ym - halfLength) / halfLength);
        elev += VALLEY_ALONG_SLOPE * toEast + crossValleyRise(kind, d, reliefM);
      } else if (kind === 'hills') {
        const fade = Math.min(1, toEast / (HILLS_OUTLET_FADE * widthM));
        const bump = 0.5 + 0.5 * fractalNoise(xm / wavelength, ym / wavelength, seed);
        elev += HILLS_ALONG_SLOPE * toEast + hillAmp * bump * fade;
      }
      z[y * nx + x] = elev;
    }
  }
  return z;
}
