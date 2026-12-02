import { reconcileArenaMassBalance, recordMassFluxes, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { markTileActive } from '../state/tileMask';
import { validateCarryState, type SubsurfaceCarryState } from '../subsurface/infiltration';
import { computeCanopyCapacityM, validateCanopyCarryState, type CanopyCarryState } from '../vegetation/interception';

const SECONDS_PER_DAY = 86_400;
/** Standard environmental temperature lapse rate [°C / m] (6.5 °C per 1000 m). */
export const DEFAULT_LAPSE_RATE_C_PER_M = 0.0065;
/** Temperate/alpine snowmelt degree-day factor [mm / (day · °C)]. */
export const DEFAULT_DDF_MM_PER_DAY_C = 4.0;
/** Thermodynamic rain-on-snow sensible heat coefficient c_w / L_f = 4186 / 334000 [1 / °C]. */
export const DEFAULT_ROS_MELT_COEFF_PER_C = 4186 / 334_000;
/** Turbulent sensible + latent condensation RoS melt enhancement [mm / (day · °C)] during warm rainfall (P1-7b). */
export const DEFAULT_ROS_TURBULENT_DDF_MM_PER_DAY_C = 20.0;
/** Rainfall intensity half-saturation constant [mm/hr] for smooth turbulent RoS transition. */
export const DEFAULT_ROS_RAIN_HALF_SAT_MM_HR = 5.0;
export function ddfMmPerDayToMPerSec(ddfMmPerDayC: number): number { return (ddfMmPerDayC * 1e-3) / SECONDS_PER_DAY; }

export interface SnowParams {
  readonly lapseRateCPerM: number; readonly refElevationM: number;
  readonly snowTempThresholdC: number; readonly meltTempThresholdC: number;
  readonly ddfMPerSecC: number; readonly rosMeltCoeffPerC: number;
  readonly rosTurbulentDdfMPerSecC: number;
}

export const DEFAULT_SNOW_PARAMS: SnowParams = Object.freeze({
  lapseRateCPerM: DEFAULT_LAPSE_RATE_C_PER_M, refElevationM: 0,
  snowTempThresholdC: 0, meltTempThresholdC: 0,
  ddfMPerSecC: ddfMmPerDayToMPerSec(DEFAULT_DDF_MM_PER_DAY_C),
  rosMeltCoeffPerC: DEFAULT_ROS_MELT_COEFF_PER_C,
  rosTurbulentDdfMPerSecC: ddfMmPerDayToMPerSec(DEFAULT_ROS_TURBULENT_DDF_MM_PER_DAY_C),
});

/** Self-invalidating Kahan carry buffer eliminating Float32 trickle drift in arena.snowSwe. */
export interface SnowCarryState {
  readonly cellCount: number; readonly snowCarry: Float32Array; readonly snowPrev: Float32Array;
}

export interface StepSnowOptions {
  readonly params?: Partial<SnowParams>; readonly enableVegetationInterception?: boolean;
  readonly ledger?: MassBalanceLedger | null; readonly subsurfaceCarry?: SubsurfaceCarryState | null;
  readonly canopyCarry?: CanopyCarryState | null; readonly snowCarry?: SnowCarryState | null;
  readonly activateTilesOnSurfaceInput?: boolean; readonly reconcileLedger?: boolean;
}

export interface SnowStepResult {
  readonly totalPrecipVolumeM3: number; readonly snowfallVolumeM3: number; readonly rainfallVolumeM3: number;
  readonly interceptedVolumeM3: number; readonly throughfallVolumeM3: number; readonly snowmeltVolumeM3: number;
  readonly wettedCellCount: number; readonly snowedCellCount: number; readonly meltedCellCount: number;
}

const EMPTY_SNOW_RESULT: SnowStepResult = Object.freeze({
  totalPrecipVolumeM3: 0, snowfallVolumeM3: 0, rainfallVolumeM3: 0,
  interceptedVolumeM3: 0, throughfallVolumeM3: 0, snowmeltVolumeM3: 0,
  wettedCellCount: 0, snowedCellCount: 0, meltedCellCount: 0,
});

export function createSnowCarryState(arena: SimStateArena): SnowCarryState {
  const snowPrev = new Float32Array(arena.cellCount); snowPrev.set(arena.snowSwe);
  return { cellCount: arena.cellCount, snowCarry: new Float32Array(arena.cellCount), snowPrev };
}

export function resetSnowCarryState(carry: SnowCarryState, arena: SimStateArena): void {
  validateSnowCarryState(carry, arena);
  carry.snowCarry.fill(0); carry.snowPrev.set(arena.snowSwe);
}

export function validateSnowCarryState(carry: SnowCarryState, arena: SimStateArena): void {
  if (carry.cellCount !== arena.cellCount || carry.snowCarry.length !== arena.cellCount || carry.snowPrev.length !== arena.cellCount) {
    throw new RangeError('SnowCarryState dimensions do not match SimStateArena.');
  }
}

export function resolveSnowParams(override?: Partial<SnowParams>): SnowParams {
  if (!override) return DEFAULT_SNOW_PARAMS;
  const p: SnowParams = {
    lapseRateCPerM: override.lapseRateCPerM ?? DEFAULT_SNOW_PARAMS.lapseRateCPerM,
    refElevationM: override.refElevationM ?? DEFAULT_SNOW_PARAMS.refElevationM,
    snowTempThresholdC: override.snowTempThresholdC ?? DEFAULT_SNOW_PARAMS.snowTempThresholdC,
    meltTempThresholdC: override.meltTempThresholdC ?? DEFAULT_SNOW_PARAMS.meltTempThresholdC,
    ddfMPerSecC: override.ddfMPerSecC ?? DEFAULT_SNOW_PARAMS.ddfMPerSecC,
    rosMeltCoeffPerC: override.rosMeltCoeffPerC ?? DEFAULT_SNOW_PARAMS.rosMeltCoeffPerC,
    rosTurbulentDdfMPerSecC: override.rosTurbulentDdfMPerSecC ?? DEFAULT_SNOW_PARAMS.rosTurbulentDdfMPerSecC,
  };
  if (!Number.isFinite(p.lapseRateCPerM) || p.lapseRateCPerM < 0) throw new RangeError(`Invalid lapseRateCPerM: ${p.lapseRateCPerM}.`);
  if (!Number.isFinite(p.refElevationM)) throw new RangeError(`Invalid refElevationM: ${p.refElevationM}.`);
  if (!Number.isFinite(p.snowTempThresholdC)) throw new RangeError(`Invalid snowTempThresholdC: ${p.snowTempThresholdC}.`);
  if (!Number.isFinite(p.meltTempThresholdC)) throw new RangeError(`Invalid meltTempThresholdC: ${p.meltTempThresholdC}.`);
  if (!Number.isFinite(p.ddfMPerSecC) || p.ddfMPerSecC < 0) throw new RangeError(`Invalid ddfMPerSecC: ${p.ddfMPerSecC}.`);
  if (!Number.isFinite(p.rosMeltCoeffPerC) || p.rosMeltCoeffPerC < 0) throw new RangeError(`Invalid rosMeltCoeffPerC: ${p.rosMeltCoeffPerC}.`);
  if (!Number.isFinite(p.rosTurbulentDdfMPerSecC) || p.rosTurbulentDdfMPerSecC < 0) {
    throw new RangeError(`Invalid rosTurbulentDdfMPerSecC: ${p.rosTurbulentDdfMPerSecC}.`);
  }
  return p;
}

/** Local air temperature from elevation lapse: T(z) = T_ref - lapseRate * (z - z_ref). */
export function computeCellTempC(elevationM: number, refTempC: number, params: SnowParams = DEFAULT_SNOW_PARAMS): number {
  return refTempC - params.lapseRateCPerM * (elevationM - params.refElevationM);
}

/** Binary snowfall partition: 1 below/at T_snow, 0 above T_snow. */
export function computeSnowfallFraction(cellTempC: number, snowTempThresholdC = DEFAULT_SNOW_PARAMS.snowTempThresholdC): number {
  return cellTempC <= snowTempThresholdC ? 1 : 0;
}

/** Potential snowmelt depth [m] over dtSec: degree-day + sensible rainwater + turbulent condensation RoS melt. */
export function computePotentialMeltDepthM(
  cellTempC: number, rainDepthM: number, dtSec: number, params: SnowParams = DEFAULT_SNOW_PARAMS,
): number {
  const dT = cellTempC - params.meltTempThresholdC;
  if (dT <= 0) return 0;
  const dd = params.ddfMPerSecC * dT * dtSec;
  if (rainDepthM <= 0) return dd;
  const rosSensible = params.rosMeltCoeffPerC * rainDepthM * dT;
  const rainMmHr = dtSec > 0 ? (rainDepthM / dtSec) * 3_600_000 : 0;
  const rainFactor = rainMmHr > 0 ? rainMmHr / (rainMmHr + DEFAULT_ROS_RAIN_HALF_SAT_MM_HR) : 0;
  const rosTurb = rainFactor > 0 ? params.rosTurbulentDdfMPerSecC * rainFactor * dT * dtSec : 0;
  return dd + rosSensible + rosTurb;
}

/** Fast dry-fast-forward guard: returns true if any snow-covered cell is above T_0. */
export function hasActiveSnowMelt(arena: SimStateArena, refTempC: number, paramsOverride?: Partial<SnowParams>): boolean {
  if (!Number.isFinite(refTempC)) return false;
  const p = resolveSnowParams(paramsOverride);
  if (p.ddfMPerSecC <= 0) return false;
  const { cellCount, snowSwe, z } = arena;
  for (let i = 0; i < cellCount; i++) {
    if ((snowSwe[i] ?? 0) > 0 && computeCellTempC(z[i] ?? 0, refTempC, p) > p.meltTempThresholdC) return true;
  }
  return false;
}

function readExact(val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number): number {
  const cur = val[idx] ?? 0;
  return prev !== null && cur === (prev[idx] ?? 0) ? cur + (carry![idx] ?? 0) : cur;
}

function writeExact(val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number, exact: number): void {
  const next = exact <= 0 ? 0 : Math.fround(exact);
  val[idx] = next;
  if (prev !== null) { prev[idx] = next; carry![idx] = exact <= 0 ? 0 : exact - next; }
}

/**
 * Conservatively partitions precipitation by elevation temperature lapse into snowfall (`snowSwe`)
 * vs. liquid rain (with optional canopy interception), computes degree-day + rain-on-snow melt
 * into surface water `h`, wakes 16x16 active SWE tiles, and updates `MassBalanceLedger`.
 */
export function stepSnow(
  arena: SimStateArena, precipRateMs: number, dtSec: number, refTempC: number, options: StepSnowOptions = {},
): SnowStepResult {
  if (!Number.isFinite(precipRateMs) || precipRateMs < 0) throw new RangeError(`precipRateMs must be >= 0, got ${precipRateMs}.`);
  if (!Number.isFinite(dtSec) || dtSec < 0) throw new RangeError(`dtSec must be >= 0, got ${dtSec}.`);
  if (!Number.isFinite(refTempC)) throw new RangeError(`refTempC must be finite, got ${refTempC}.`);
  const p = resolveSnowParams(options.params);
  const subCarry = options.subsurfaceCarry ?? null;
  const canCarry = options.canopyCarry ?? null;
  const snCarry = options.snowCarry ?? null;
  if (subCarry) validateCarryState(subCarry, arena);
  if (canCarry) validateCanopyCarryState(canCarry, arena);
  if (snCarry) validateSnowCarryState(snCarry, arena);
  if (dtSec === 0) return EMPTY_SNOW_RESULT;

  const precipDepthM = precipRateMs * dtSec;
  const enableVeg = options.enableVegetationInterception ?? false;
  const activateTiles = options.activateTilesOnSurfaceInput ?? true;
  const { nx, ny, dx } = arena.config;
  const tilesX = nx >> 4; const tilesY = ny >> 4;
  const { z, h, snowSwe, canopyStorage, vegType, lai, activeTiles } = arena;
  const hPrev = subCarry?.hPrev ?? null; const hBuf = subCarry?.hCarry ?? null;
  const sPrev = canCarry?.canopyPrev ?? null; const sBuf = canCarry?.canopyCarry ?? null;
  const wPrev = snCarry?.snowPrev ?? null; const wBuf = snCarry?.snowCarry ?? null;
  const fullCarry = hPrev !== null && wPrev !== null && (!enableVeg || sPrev !== null);

  let snowfallDepth = 0; let rainfallDepth = 0; let interceptedDepth = 0;
  let throughfallDepth = 0; let meltDepth = 0; let ledgerPrecipDepth = 0;
  let wettedCellCount = 0; let snowedCellCount = 0; let meltedCellCount = 0;
  let lastWokenTile = -1;

  for (let y = 0; y < ny; y++) {
    const rowStart = y * nx;
    const ty = y >> 4;
    for (let x = 0; x < nx; x++) {
      const i = rowStart + x;
      const sweExact0 = readExact(snowSwe, wPrev, wBuf, i);
      if (precipDepthM === 0 && sweExact0 <= 0) continue;

      const tempC = refTempC - p.lapseRateCPerM * ((z[i] ?? 0) - p.refElevationM);
      const isSnow = precipDepthM > 0 && tempC <= p.snowTempThresholdC;
      const snowfall = isSnow ? precipDepthM : 0;
      const liquidRain = precipDepthM > 0 && !isSnow ? precipDepthM : 0;

      let intercepted = 0; let throughfall = liquidRain;
      if (liquidRain > 0 && enableVeg) {
        const sMax = computeCanopyCapacityM(vegType[i] ?? 0, lai[i] ?? 0);
        const sExact = readExact(canopyStorage, sPrev, sBuf, i);
        const space = Math.max(0, sMax - sExact);
        intercepted = liquidRain <= space ? liquidRain : space;
        throughfall = liquidRain - intercepted;
      }

      const sweAfterSnow = sweExact0 + snowfall;
      const potMelt = sweAfterSnow > 0 ? computePotentialMeltDepthM(tempC, throughfall, dtSec, p) : 0;
      const melt = sweAfterSnow > 0 && potMelt > 0 ? Math.min(sweAfterSnow, potMelt) : 0;
      const surfaceIn = throughfall + melt;

      if (fullCarry) {
        if (snowfall > 0 || melt > 0) writeExact(snowSwe, wPrev, wBuf, i, sweAfterSnow - melt);
        if (intercepted > 0) writeExact(canopyStorage, sPrev, sBuf, i, readExact(canopyStorage, sPrev, sBuf, i) + intercepted);
        if (surfaceIn > 0) writeExact(h, hPrev, hBuf, i, readExact(h, hPrev, hBuf, i) + surfaceIn);
        snowfallDepth += snowfall; rainfallDepth += liquidRain;
        interceptedDepth += intercepted; throughfallDepth += throughfall;
        meltDepth += melt; ledgerPrecipDepth += precipDepthM;
      } else {
        const sweOld = snowSwe[i] ?? 0; const sOld = canopyStorage[i] ?? 0; const hOld = h[i] ?? 0;
        const sweNext = (snowfall > 0 || melt > 0) ? (sweAfterSnow - melt <= 0 ? 0 : Math.fround(sweAfterSnow - melt)) : sweOld;
        const sNext = intercepted > 0 ? Math.fround(sOld + intercepted) : sOld;
        const hNext = surfaceIn > 0 ? Math.fround(hOld + surfaceIn) : hOld;
        if (sweNext !== sweOld) snowSwe[i] = sweNext;
        if (sNext !== sOld) canopyStorage[i] = sNext;
        if (hNext !== hOld) h[i] = hNext;
        const dSwe = sweNext - sweOld; const dS = sNext - sOld; const dH = hNext - hOld;
        snowfallDepth += snowfall; rainfallDepth += liquidRain;
        interceptedDepth += dS; throughfallDepth += throughfall;
        meltDepth += melt;
        if (precipDepthM > 0) ledgerPrecipDepth += Math.max(0, dSwe + dS + dH);
      }

      if (snowfall > 0) snowedCellCount++;
      if (melt > 0) meltedCellCount++;
      if (surfaceIn > 0) {
        wettedCellCount++;
        if (activateTiles) {
          const tx = x >> 4; const tIdx = ty * tilesX + tx;
          if (tIdx !== lastWokenTile) { markTileActive(activeTiles, tilesX, tilesY, tx, ty, 'cardinal'); lastWokenTile = tIdx; }
        }
      }
    }
  }

  const cellArea = dx * dx;
  const totalPrecipVolumeM3 = ledgerPrecipDepth * cellArea;
  if (options.ledger) {
    if (totalPrecipVolumeM3 > 0) recordMassFluxes(options.ledger, { rainM3: totalPrecipVolumeM3 });
    if (options.reconcileLedger ?? true) reconcileArenaMassBalance(options.ledger, arena);
  }
  return {
    totalPrecipVolumeM3, snowfallVolumeM3: snowfallDepth * cellArea, rainfallVolumeM3: rainfallDepth * cellArea,
    interceptedVolumeM3: interceptedDepth * cellArea, throughfallVolumeM3: throughfallDepth * cellArea,
    snowmeltVolumeM3: meltDepth * cellArea, wettedCellCount, snowedCellCount, meltedCellCount,
  };
}
