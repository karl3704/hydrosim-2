import { TILE_SIZE, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE } from '../state/tileMask';
import { GRAVITY, H_EPS, desingularizeVelocity } from './hllFlux';

/** Default Courant-Friedrichs-Lewy safety factor for explicit 2D SWE. */
export const DEFAULT_CFL = 0.45;

/** Floor wave speed [m/s] to prevent division by zero on dry or stagnant domains. */
export const MIN_WAVE_SPEED = 1e-3;

/** Default minimum SWE time step [s] when clamped against extreme spikes. */
export const DEFAULT_DT_MIN = 1e-5;

/** Negligible depth below which momentum is zeroed [m]. */
export const H_DRY_MOMENTUM = 1e-9;

const MANNING_DEPTH_EXP = 7 / 3;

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
  const qMag = Math.hypot(qx, qy);
  if (qMag === 0) {
    return 1;
  }
  const hEff = Math.max(h, H_EPS);
  const denom =
    1 + (dt * GRAVITY * manningN * manningN * qMag) / Math.pow(hEff, MANNING_DEPTH_EXP);
  if (!Number.isFinite(denom) || denom < 1) {
    return Number.POSITIVE_INFINITY;
  }
  return denom;
}

/**
 * Applies semi-implicit Manning friction in-place across all active 16x16 tiles.
 * Returns the maximum post-friction velocity magnitude [m/s] across active wet cells.
 */
export function applyManningFrictionActiveTiles(arena: SimStateArena, dt: number): number {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, h, qx, qy, manningN } = arena;

  let maxVel = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const tileRow = ty * tilesX;
    const yStart = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if ((activeTiles[tileRow + tx] ?? 0) === TILE_INACTIVE) {
        continue;
      }
      const xStart = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const rowOffset = (yStart + ly) * nx + xStart;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = rowOffset + lx;
          const hi = h[idx] ?? 0;
          if (hi <= H_DRY_MOMENTUM) {
            qx[idx] = 0;
            qy[idx] = 0;
            continue;
          }

          let qxi = qx[idx] ?? 0;
          let qyi = qy[idx] ?? 0;
          if (qxi !== 0 || qyi !== 0) {
            const denom = computeManningDenominator(hi, qxi, qyi, manningN[idx] ?? 0, dt);
            if (!Number.isFinite(denom)) {
              qxi = 0;
              qyi = 0;
            } else if (denom > 1) {
              const invDenom = 1 / denom;
              qxi *= invDenom;
              qyi *= invDenom;
            }
            qx[idx] = qxi;
            qy[idx] = qyi;
          }

          const u = desingularizeVelocity(hi, qxi);
          const v = desingularizeVelocity(hi, qyi);
          const vel = Math.hypot(u, v);
          if (vel > maxVel) {
            maxVel = vel;
          }
        }
      }
    }
  }

  return maxVel;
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

  const cfl = options.cfl ?? DEFAULT_CFL;
  const dtMin = options.dtMin ?? DEFAULT_DT_MIN;
  const { nx, ny, dx } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, h, qx, qy } = arena;

  let maxWaveSpeed = extraMaxWaveSpeed > 0 ? extraMaxWaveSpeed : 0;
  let maxVel = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const tileRow = ty * tilesX;
    const yStart = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if ((activeTiles[tileRow + tx] ?? 0) === TILE_INACTIVE) {
        continue;
      }
      const xStart = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const rowOffset = (yStart + ly) * nx + xStart;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = rowOffset + lx;
          const hi = h[idx] ?? 0;
          if (hi <= 0) {
            continue;
          }
          const u = desingularizeVelocity(hi, qx[idx] ?? 0);
          const v = desingularizeVelocity(hi, qy[idx] ?? 0);
          const c = Math.sqrt(GRAVITY * hi);
          const waveSpeed = Math.max(Math.abs(u) + c, Math.abs(v) + c);
          if (waveSpeed > maxWaveSpeed) {
            maxWaveSpeed = waveSpeed;
          }
          const vel = Math.hypot(u, v);
          if (vel > maxVel) {
            maxVel = vel;
          }
        }
      }
    }
  }

  const effectiveSpeed = Math.max(maxWaveSpeed, MIN_WAVE_SPEED);
  const rawDt = (cfl * dx) / effectiveSpeed;
  const effectiveMin = Math.min(dtMin, dtMax);
  const dt = Math.min(dtMax, Math.max(effectiveMin, rawDt));

  return { dt, maxWaveSpeed, maxVel };
}
