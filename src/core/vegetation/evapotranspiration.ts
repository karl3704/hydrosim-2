import { reconcileArenaMassBalance, recordMassFluxes, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { VEGETATION_SPECS, type Season } from '../state/vegetationSpecs';
import { validateCarryState, type SubsurfaceCarryState } from '../subsurface/infiltration';
import { validateCanopyCarryState, type CanopyCarryState } from './interception';

const LATENT_HEAT_MJ_PER_KG = 2.45;
const SOLAR_CONSTANT_MJ_M2_MIN = 0.082;
const PSYCHROMETRIC_GAMMA_KPA_C = 0.0665;
const SECONDS_PER_DAY = 86400;
const SEASON_DOY: Readonly<Record<Season, number>> = { spring: 105, summer: 196, autumn: 288, winter: 15 };
const SEASON_DIURNAL_RANGE_C: Readonly<Record<Season, number>> = { spring: 10, summer: 12, autumn: 9, winter: 6 };

export type PotentialEtMethod = 'hargreaves' | 'priestley-taylor';

export interface EvapotranspirationParams {
  readonly method: PotentialEtMethod;
  readonly latitudeDeg: number;
  readonly dayOfYear?: number;
  readonly diurnalRangeC?: number;
  readonly priestleyTaylorAlpha: number;
  readonly bareSoilEvapCoeff: number;
  readonly evaporateSurfaceWater: boolean;
  readonly cumInfilRecoveryTauSec: number;
}

export const DEFAULT_ET_PARAMS: EvapotranspirationParams = Object.freeze({
  method: 'hargreaves', latitudeDeg: 50, priestleyTaylorAlpha: 1.26,
  bareSoilEvapCoeff: 0.45, evaporateSurfaceWater: true, cumInfilRecoveryTauSec: 43200,
});

export interface StepEvapotranspirationOptions {
  readonly params?: Partial<EvapotranspirationParams>;
  readonly ledger?: MassBalanceLedger | null;
  readonly subsurfaceCarry?: SubsurfaceCarryState | null;
  readonly canopyCarry?: CanopyCarryState | null;
  readonly reconcileLedger?: boolean;
}

export interface EvapotranspirationStepResult {
  readonly et0RateMs: number;
  readonly totalEtVolumeM3: number;
  readonly canopyEvapVolumeM3: number;
  readonly surfaceEvapVolumeM3: number;
  readonly soilEvapVolumeM3: number;
  readonly transpirationVolumeM3: number;
}

const EMPTY_ET_RESULT: EvapotranspirationStepResult = {
  et0RateMs: 0, totalEtVolumeM3: 0, canopyEvapVolumeM3: 0,
  surfaceEvapVolumeM3: 0, soilEvapVolumeM3: 0, transpirationVolumeM3: 0,
};

function resolveEtParams(override?: Partial<EvapotranspirationParams>): EvapotranspirationParams {
  if (!override) return DEFAULT_ET_PARAMS;
  const p: EvapotranspirationParams = {
    method: override.method ?? DEFAULT_ET_PARAMS.method,
    latitudeDeg: override.latitudeDeg ?? DEFAULT_ET_PARAMS.latitudeDeg,
    dayOfYear: override.dayOfYear, diurnalRangeC: override.diurnalRangeC,
    priestleyTaylorAlpha: override.priestleyTaylorAlpha ?? DEFAULT_ET_PARAMS.priestleyTaylorAlpha,
    bareSoilEvapCoeff: override.bareSoilEvapCoeff ?? DEFAULT_ET_PARAMS.bareSoilEvapCoeff,
    evaporateSurfaceWater: override.evaporateSurfaceWater ?? DEFAULT_ET_PARAMS.evaporateSurfaceWater,
    cumInfilRecoveryTauSec: override.cumInfilRecoveryTauSec ?? DEFAULT_ET_PARAMS.cumInfilRecoveryTauSec,
  };
  if (!Number.isFinite(p.latitudeDeg) || p.latitudeDeg < -66 || p.latitudeDeg > 66) throw new RangeError(`Invalid latitudeDeg: ${p.latitudeDeg}.`);
  if (!Number.isFinite(p.priestleyTaylorAlpha) || p.priestleyTaylorAlpha <= 0) throw new RangeError(`Invalid priestleyTaylorAlpha: ${p.priestleyTaylorAlpha}.`);
  if (!Number.isFinite(p.bareSoilEvapCoeff) || p.bareSoilEvapCoeff < 0) throw new RangeError(`Invalid bareSoilEvapCoeff: ${p.bareSoilEvapCoeff}.`);
  if (!Number.isFinite(p.cumInfilRecoveryTauSec) || p.cumInfilRecoveryTauSec <= 0) throw new RangeError(`Invalid cumInfilRecoveryTauSec: ${p.cumInfilRecoveryTauSec}.`);
  return p;
}

/** FAO-56 extraterrestrial daily solar radiation R_a [MJ / m^2 / day]. */
export function computeExtraterrestrialRadiationMjM2Day(latitudeDeg: number, dayOfYear: number): number {
  const phi = (latitudeDeg * Math.PI) / 180;
  const doy = Math.max(1, Math.min(365, dayOfYear));
  const dr = 1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365);
  const delta = 0.409 * Math.sin((2 * Math.PI * doy) / 365 - 1.39);
  const ws = Math.acos(Math.max(-1, Math.min(1, -Math.tan(phi) * Math.tan(delta))));
  const ra = ((24 * 60) / Math.PI) * SOLAR_CONSTANT_MJ_M2_MIN * dr *
    (ws * Math.sin(phi) * Math.sin(delta) + Math.cos(phi) * Math.cos(delta) * Math.sin(ws));
  return Math.max(0, ra);
}

/** Potential reference evapotranspiration ET_0 [m/s] via Hargreaves-Samani or Priestley-Taylor. */
export function computePotentialEt0Ms(
  tempC: number, season: Season, paramsOverride?: Partial<EvapotranspirationParams>,
): number {
  if (!Number.isFinite(tempC) || tempC <= 0) return 0;
  const p = resolveEtParams(paramsOverride);
  const ra = computeExtraterrestrialRadiationMjM2Day(p.latitudeDeg, p.dayOfYear ?? SEASON_DOY[season]);
  if (ra <= 0) return 0;
  const dT = Math.max(0.5, p.diurnalRangeC ?? SEASON_DIURNAL_RANGE_C[season]);
  let et0MmDay: number;
  if (p.method === 'priestley-taylor') {
    const es = 0.6108 * Math.exp((17.27 * tempC) / (tempC + 237.3));
    const slopeDelta = (4098 * es) / ((tempC + 237.3) * (tempC + 237.3));
    const rn = Math.max(0, 0.55 * 0.16 * Math.sqrt(dT) * ra);
    et0MmDay = (p.priestleyTaylorAlpha * (slopeDelta / (slopeDelta + PSYCHROMETRIC_GAMMA_KPA_C)) * rn) / LATENT_HEAT_MJ_PER_KG;
  } else {
    et0MmDay = 0.0023 * (ra / LATENT_HEAT_MJ_PER_KG) * Math.max(0, tempC + 17.8) * Math.sqrt(dT);
  }
  return Math.max(0, (et0MmDay * 1e-3) / SECONDS_PER_DAY);
}

/** Feddes/FAO-56 moisture stress factor beta(theta) in [0, 1] between wilting point and field capacity. */
export function computeMoistureStressBeta(theta: number, wiltingPoint: number, fieldCapacity: number): number {
  if (theta <= wiltingPoint) return 0;
  if (theta >= fieldCapacity || fieldCapacity <= wiltingPoint + 1e-9) return 1;
  return (theta - wiltingPoint) / (fieldCapacity - wiltingPoint);
}

function readExact(val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number): number {
  const cur = val[idx] ?? 0;
  return prev !== null && cur === (prev[idx] ?? 0) ? cur + (carry![idx] ?? 0) : cur;
}

function extractReservoir(
  val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number,
  currentExact: number, removeAmount: number, scaleToDepth: number,
): number {
  if (removeAmount <= 0) return 0;
  if (prev !== null) {
    const exactNew = Math.max(0, currentExact - removeAmount);
    const next = exactNew <= 0 ? 0 : Math.fround(exactNew);
    val[idx] = next; prev[idx] = next; carry![idx] = exactNew - next;
    return removeAmount * scaleToDepth;
  }
  const oldVal = val[idx] ?? 0;
  const next = Math.fround(Math.max(0, oldVal - removeAmount));
  val[idx] = next;
  return (oldVal - next) * scaleToDepth;
}

/** Slow-rate ET step: canopy evap, optional surface evap, bare topsoil evap, rootzone transpiration & cumInfil recovery. */
export function stepEvapotranspiration(
  arena: SimStateArena, dtSlowSec: number, tempC: number, season: Season, options: StepEvapotranspirationOptions = {},
): EvapotranspirationStepResult {
  if (!Number.isFinite(dtSlowSec) || dtSlowSec < 0) throw new RangeError(`dtSlowSec must be >= 0, got ${dtSlowSec}.`);
  const p = resolveEtParams(options.params);
  const subCarry = options.subsurfaceCarry ?? null;
  const sCarry = options.canopyCarry ?? null;
  if (subCarry) validateCarryState(subCarry, arena);
  if (sCarry) validateCanopyCarryState(sCarry, arena);
  if (dtSlowSec === 0) return EMPTY_ET_RESULT;

  const et0RateMs = computePotentialEt0Ms(tempC, season, p);
  const et0M = et0RateMs * dtSlowSec;
  const { dx, nLayers } = arena.config;
  const { cellCount, h, qx, qy, canopyStorage, vegType, lai, layerDz, layerPorosity, layerTheta, layerMatId, cumInfil } = arena;
  const sPrev = sCarry?.canopyPrev ?? null; const sBuf = sCarry?.canopyCarry ?? null;
  const hPrev = subCarry?.hPrev ?? null; const hBuf = subCarry?.hCarry ?? null;
  const tPrev = subCarry?.thetaPrev ?? null; const tBuf = subCarry?.thetaCarry ?? null;
  const dryRecoveryFactor = Math.exp(-dtSlowSec / p.cumInfilRecoveryTauSec);
  const maxRootLayer = Math.min(4, nLayers);
  let canopyEvapDepth = 0; let surfaceEvapDepth = 0; let soilEvapDepth = 0; let transpDepth = 0;

  for (let i = 0; i < cellCount; i++) {
    let remEt0 = et0M;
    let cellSoilEt = 0;
    if (remEt0 > 0) {
      const sExact = readExact(canopyStorage, sPrev, sBuf, i);
      if (sExact > 0) {
        const actual = extractReservoir(canopyStorage, sPrev, sBuf, i, sExact, Math.min(sExact, remEt0), 1);
        canopyEvapDepth += actual; remEt0 = Math.max(0, remEt0 - actual);
      }
      if (remEt0 > 0 && p.evaporateSurfaceWater) {
        const hOld = h[i] ?? 0;
        const hExact = readExact(h, hPrev, hBuf, i);
        if (hExact > 0) {
          const actual = extractReservoir(h, hPrev, hBuf, i, hExact, Math.min(hExact, remEt0), 1);
          surfaceEvapDepth += actual; remEt0 = Math.max(0, remEt0 - actual);
          const hNew = h[i] ?? 0;
          const qxi = qx[i] ?? 0; const qyi = qy[i] ?? 0;
          if (hNew <= 0) { qx[i] = 0; qy[i] = 0; }
          else if ((qxi !== 0 || qyi !== 0) && hOld > 0 && hNew < hOld) {
            const ratio = hNew / hOld;
            qx[i] = qxi * ratio; qy[i] = qyi * ratio;
          }
        }
      }
      if (remEt0 > 0) {
        const spec = VEGETATION_SPECS[vegType[i] ?? 0] ?? VEGETATION_SPECS[0]!;
        const laiVal = Math.max(0, lai[i] ?? 0);
        const fCover = laiVal > 0 ? 1 - Math.exp(-0.6 * laiVal) : 0;
        const fBare = 1 - fCover;
        if (fBare > 0 && p.bareSoilEvapCoeff > 0) {
          const dz0 = layerDz[i] ?? 0; const phi0 = layerPorosity[i] ?? 0;
          const mat0 = SOIL_MATERIALS[layerMatId[i] ?? 0];
          if (dz0 > 0 && phi0 > 0 && mat0) {
            const t0 = readExact(layerTheta, tPrev, tBuf, i);
            const thetaR = Math.min(mat0.residualTheta, phi0);
            const thetaFc = Math.max(thetaR, Math.min(phi0, mat0.fieldCapacity));
            if (t0 > thetaR) {
              const beta0 = computeMoistureStressBeta(t0, thetaR, thetaFc);
              const take = Math.min(remEt0 * fBare * p.bareSoilEvapCoeff * beta0, (t0 - thetaR) * dz0);
              const actual = extractReservoir(layerTheta, tPrev, tBuf, i, t0, take / dz0, dz0);
              soilEvapDepth += actual; cellSoilEt += actual;
            }
          }
        }
        if (fCover > 0 && spec.cropCoeffKc > 0) {
          const transpPet = remEt0 * fCover * spec.cropCoeffKc;
          for (let k = 0; k < maxRootLayer; k++) {
            const weight = spec.rootWeights[k] ?? 0;
            if (weight <= 0) continue;
            const idx = k * cellCount + i;
            const dz = layerDz[idx] ?? 0; const phi = layerPorosity[idx] ?? 0;
            const mat = SOIL_MATERIALS[layerMatId[idx] ?? 0];
            if (dz <= 0 || phi <= 0 || !mat) continue;
            const tExact = readExact(layerTheta, tPrev, tBuf, idx);
            const thetaWp = Math.min(mat.wiltingPoint, phi);
            const thetaFc = Math.max(thetaWp, Math.min(phi, mat.fieldCapacity));
            if (tExact <= thetaWp) continue;
            const take = Math.min(transpPet * weight * computeMoistureStressBeta(tExact, thetaWp, thetaFc), (tExact - thetaWp) * dz);
            const actual = extractReservoir(layerTheta, tPrev, tBuf, idx, tExact, take / dz, dz);
            transpDepth += actual; cellSoilEt += actual;
          }
        }
      }
    }
    if ((h[i] ?? 0) <= 0 && (cumInfil[i] ?? 0) > 0) {
      cumInfil[i] = Math.max(0, (cumInfil[i] ?? 0) * dryRecoveryFactor - cellSoilEt);
    }
  }

  const cellArea = dx * dx;
  const canopyEvapVolumeM3 = canopyEvapDepth * cellArea;
  const surfaceEvapVolumeM3 = surfaceEvapDepth * cellArea;
  const soilEvapVolumeM3 = soilEvapDepth * cellArea;
  const transpirationVolumeM3 = transpDepth * cellArea;
  const totalEtVolumeM3 = canopyEvapVolumeM3 + surfaceEvapVolumeM3 + soilEvapVolumeM3 + transpirationVolumeM3;
  if (options.ledger && totalEtVolumeM3 > 0) {
    recordMassFluxes(options.ledger, { etM3: totalEtVolumeM3 });
    if (options.reconcileLedger ?? true) reconcileArenaMassBalance(options.ledger, arena);
  }
  return { et0RateMs, totalEtVolumeM3, canopyEvapVolumeM3, surfaceEvapVolumeM3, soilEvapVolumeM3, transpirationVolumeM3 };
}
