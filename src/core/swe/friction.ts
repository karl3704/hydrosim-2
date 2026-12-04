import { TILE_SIZE, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE } from '../state/tileMask';
import { GRAVITY, H_EPS } from './hllFlux';

/** Default Courant-Friedrichs-Lewy safety factor for explicit 2D SWE. */
export const DEFAULT_CFL = 0.45;

/** Floor wave speed [m/s] to prevent division by zero on dry or stagnant domains. */
export const MIN_WAVE_SPEED = 1e-3;

/** Default minimum SWE time step [s] when clamped against extreme spikes. */
export const DEFAULT_DT_MIN = 1e-5;

/** Negligible depth below which momentum is zeroed [m]. */
export const H_DRY_MOMENTUM = 1e-9;

export interface CflOptions {
  readonly cfl?: number;
  readonly dtMin?: number;
}

export interface CflStepEstimate {
  readonly dt: number;
  readonly maxWaveSpeed: number;
  readonly maxVel: number;
}

/**
 * Computes the unconditionally stable semi-implicit Manning friction denominator:
 *   denom = 1 + dt * g * n^2 * |q*| / max(h, h_eps)^(7/3)
 * Always returns >= 1, guaranteeing friction can never reverse flow direction.
 */
export function computeManningDenominator(
  h: number,
  qx: number,
  qy: number,
  manningN: number,
  dt: number,
): number {
  if (dt <= 0 || manningN <= 0 || h <= H_DRY_MOMENTUM) {
    return 1;
  }
  const qMag = Math.sqrt(qx * qx + qy * qy);
  if (qMag === 0) {
    return 1;
  }
  const hEff = h > H_EPS ? h : H_EPS;
  const denom = 1 + (dt * GRAVITY * manningN * manningN * qMag) / (hEff * hEff * Math.cbrt(hEff));
  if (!Number.isFinite(denom) || denom < 1) {
    return Number.POSITIVE_INFINITY;
  }
  return denom;
}

const H_EPS_4 = H_EPS * H_EPS * H_EPS * H_EPS;
const SQRT2 = Math.SQRT2;

/**
 * Applies semi-implicit Manning friction in-place across all active 16x16 tiles.
 * Returns the maximum post-friction velocity magnitude [m/s] across active wet cells.
 */
export function applyManningFrictionActiveTiles(arena: SimStateArena, dt: number): number {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, h, qx, qy, manningN } = arena;
  const dtG = dt * GRAVITY;
  let maxVelSq = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const tileRow = ty * tilesX;
    const yStart = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[tileRow + tx] === TILE_INACTIVE) continue;
      const xStart = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const rowOffset = (yStart + ly) * nx + xStart;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = rowOffset + lx;
          const hi = h[idx]!;
          if (hi <= H_DRY_MOMENTUM) {
            qx[idx] = 0;
            qy[idx] = 0;
            continue;
          }

          let qxi = qx[idx]!;
          let qyi = qy[idx]!;
          if (qxi !== 0 || qyi !== 0) {
            const nVal = manningN[idx]!;
            if (dtG > 0 && nVal > 0) {
              const qMag = Math.sqrt(qxi * qxi + qyi * qyi);
              const hEff = hi > H_EPS ? hi : H_EPS;
              const denom = 1 + (dtG * nVal * nVal * qMag) / (hEff * hEff * Math.cbrt(hEff));
              if (!Number.isFinite(denom) || denom < 1) {
                qxi = 0;
                qyi = 0;
              } else if (denom > 1) {
                const invDenom = 1 / denom;
                qxi *= invDenom;
                qyi *= invDenom;
              }
            }
            qx[idx] = qxi;
            qy[idx] = qyi;

            let u: number;
            let v: number;
            if (hi >= H_EPS) {
              const invH = 1 / hi;
              u = qxi * invH;
              v = qyi * invH;
            } else {
              const h2 = hi * hi;
              const factor = (SQRT2 * hi) / Math.sqrt(h2 * h2 + H_EPS_4);
              u = qxi * factor;
              v = qyi * factor;
            }
            const velSq = u * u + v * v;
            if (velSq > maxVelSq) maxVelSq = velSq;
          }
        }
      }
    }
  }

  return Math.sqrt(maxVelSq);
}

/** Reusable output of a CFL wave-speed scan (zero allocation per step when reused). */
export interface CflScanOut {
  maxWaveSpeed: number;
  maxVelSq: number;
}

/**
 * Scans active 16x16 tiles for the maximum wave speed |u|max + sqrt(g h) (starting from
 * `initMaxWaveSpeed`) and the maximum squared velocity. Reference implementation for all backends.
 */
export function scanCflActiveTiles(arena: SimStateArena, initMaxWaveSpeed: number, out: CflScanOut): void {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, h, qx, qy } = arena;

  let maxWaveSpeed = initMaxWaveSpeed;
  let maxVelSq = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const tileRow = ty * tilesX;
    const yStart = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[tileRow + tx] === TILE_INACTIVE) continue;
      const xStart = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const rowOffset = (yStart + ly) * nx + xStart;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = rowOffset + lx;
          const hi = h[idx]!;
          if (hi <= 0) continue;
          const qxi = qx[idx]!;
          const qyi = qy[idx]!;
          let u = 0;
          let v = 0;
          if (qxi !== 0 || qyi !== 0) {
            if (hi >= H_EPS) {
              const invH = 1 / hi;
              u = qxi * invH;
              v = qyi * invH;
            } else {
              const h2 = hi * hi;
              const factor = (SQRT2 * hi) / Math.sqrt(h2 * h2 + H_EPS_4);
              u = qxi * factor;
              v = qyi * factor;
            }
          }
          const c = Math.sqrt(GRAVITY * hi);
          const absU = u < 0 ? -u : u;
          const absV = v < 0 ? -v : v;
          const waveSpeed = (absU > absV ? absU : absV) + c;
          if (waveSpeed > maxWaveSpeed) maxWaveSpeed = waveSpeed;
          const velSq = u * u + v * v;
          if (velSq > maxVelSq) maxVelSq = velSq;
        }
      }
    }
  }
  out.maxWaveSpeed = maxWaveSpeed;
  out.maxVelSq = maxVelSq;
}

/** Turns a wave-speed scan into the clamped CFL time step (shared by every compute backend). */
export function finalizeCflTimestep(
  scan: CflScanOut,
  dtMax: number,
  dx: number,
  options: CflOptions = {},
): CflStepEstimate {
  const cfl = options.cfl ?? DEFAULT_CFL;
  const dtMin = options.dtMin ?? DEFAULT_DT_MIN;
  const maxWaveSpeed = scan.maxWaveSpeed;
  const effectiveSpeed = maxWaveSpeed > MIN_WAVE_SPEED ? maxWaveSpeed : MIN_WAVE_SPEED;
  const rawDt = (cfl * dx) / effectiveSpeed;
  const effectiveMin = dtMin < dtMax ? dtMin : dtMax;
  const dt = Math.min(dtMax, Math.max(effectiveMin, rawDt));
  return { dt, maxWaveSpeed, maxVel: Math.sqrt(scan.maxVelSq) };
}

/**
 * Computes the adaptive CFL-limited time step over active 16x16 tiles,
 * folding in any external boundary wave speed (e.g. fixed-stage or inflow boundaries).
 */
export function computeCflTimestep(
  arena: SimStateArena,
  dtMax: number,
  extraMaxWaveSpeed = 0,
  options: CflOptions = {},
): CflStepEstimate {
  if (!Number.isFinite(dtMax) || dtMax <= 0) {
    return { dt: 0, maxWaveSpeed: 0, maxVel: 0 };
  }
  const scan: CflScanOut = { maxWaveSpeed: 0, maxVelSq: 0 };
  scanCflActiveTiles(arena, extraMaxWaveSpeed > 0 ? extraMaxWaveSpeed : 0, scan);
  return finalizeCflTimestep(scan, dtMax, arena.config.dx, options);
}
