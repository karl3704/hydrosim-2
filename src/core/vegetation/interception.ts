import { reconcileArenaMassBalance, recordMassFluxes, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { activateAllTiles, markCellActive } from '../state/tileMask';
import {
  DEFAULT_INFILTRATION_PARAMS, computeRootMacroporeFactor, validateCarryState,
  type InfiltrationParams, type SubsurfaceCarryState,
} from '../subsurface/infiltration';

export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

export const VEG_TYPES = {
  BARE: 0, URBAN: 1, GRASS: 2, CROPLAND: 3, SHRUB: 4,
  DECIDUOUS_FOREST: 5, CONIFEROUS_FOREST: 6, WETLAND: 7,
} as const;

export type VegTypeId = (typeof VEG_TYPES)[keyof typeof VEG_TYPES];
export type VegTypeCode =
  | 'bare' | 'urban' | 'grass' | 'cropland' | 'shrub' | 'deciduous_forest' | 'coniferous_forest' | 'wetland';

export interface VegetationSpec {
  readonly id: VegTypeId;
  readonly code: VegTypeCode;
  readonly nameKey: string;
  readonly maxLai: number;
  readonly seasonalFactor: Readonly<Record<Season, number>>;
  readonly kIntPerLaiM: number;
  readonly manningNMin: number;
  readonly manningNMax: number;
  readonly laiMaturityYears: number;
  /** Fraction of root uptake distributed across soil layers k = 0..3. */
  readonly rootWeights: readonly [number, number, number, number];
  readonly rootMacroporeScale: number;
  readonly cropCoeffKc: number;
}

const DEFAULT_FALLBACK_K_INT_M = 0.00045;
const MIN_VEG_MATURITY = 0.15;

export const VEGETATION_SPECS: readonly VegetationSpec[] = Object.freeze([
  { id: 0, code: 'bare', nameKey: 'veg.bare', maxLai: 0, seasonalFactor: { spring: 0, summer: 0, autumn: 0, winter: 0 }, kIntPerLaiM: 0, manningNMin: 0.03, manningNMax: 0.03, laiMaturityYears: 1, rootWeights: [0, 0, 0, 0], rootMacroporeScale: 0, cropCoeffKc: 0.25 },
  { id: 1, code: 'urban', nameKey: 'veg.urban', maxLai: 0.2, seasonalFactor: { spring: 0.7, summer: 1, autumn: 0.6, winter: 0.3 }, kIntPerLaiM: 0.0002, manningNMin: 0.018, manningNMax: 0.022, laiMaturityYears: 3, rootWeights: [0, 0, 0, 0], rootMacroporeScale: 0, cropCoeffKc: 0.15 },
  { id: 2, code: 'grass', nameKey: 'veg.grass', maxLai: 2.8, seasonalFactor: { spring: 0.85, summer: 1, autumn: 0.75, winter: 0.4 }, kIntPerLaiM: 0.0003, manningNMin: 0.035, manningNMax: 0.055, laiMaturityYears: 0.5, rootWeights: [0.35, 0.45, 0.2, 0], rootMacroporeScale: 0.35, cropCoeffKc: 0.95 },
  { id: 3, code: 'cropland', nameKey: 'veg.cropland', maxLai: 3.5, seasonalFactor: { spring: 0.6, summer: 1, autumn: 0.4, winter: 0.15 }, kIntPerLaiM: 0.00035, manningNMin: 0.032, manningNMax: 0.05, laiMaturityYears: 0.5, rootWeights: [0.3, 0.45, 0.25, 0], rootMacroporeScale: 0.3, cropCoeffKc: 1.0 },
  { id: 4, code: 'shrub', nameKey: 'veg.shrub', maxLai: 4.0, seasonalFactor: { spring: 0.8, summer: 1, autumn: 0.7, winter: 0.35 }, kIntPerLaiM: 0.00045, manningNMin: 0.05, manningNMax: 0.085, laiMaturityYears: 4, rootWeights: [0.2, 0.35, 0.3, 0.15], rootMacroporeScale: 0.65, cropCoeffKc: 1.0 },
  { id: 5, code: 'deciduous_forest', nameKey: 'veg.deciduous_forest', maxLai: 6.0, seasonalFactor: { spring: 0.75, summer: 1, autumn: 0.55, winter: 0.15 }, kIntPerLaiM: 0.00055, manningNMin: 0.06, manningNMax: 0.14, laiMaturityYears: 10, rootWeights: [0.15, 0.35, 0.3, 0.2], rootMacroporeScale: 1.0, cropCoeffKc: 1.15 },
  { id: 6, code: 'coniferous_forest', nameKey: 'veg.coniferous_forest', maxLai: 6.5, seasonalFactor: { spring: 0.95, summer: 1, autumn: 0.95, winter: 0.85 }, kIntPerLaiM: 0.00065, manningNMin: 0.065, manningNMax: 0.13, laiMaturityYears: 12, rootWeights: [0.15, 0.35, 0.3, 0.2], rootMacroporeScale: 1.0, cropCoeffKc: 1.15 },
  { id: 7, code: 'wetland', nameKey: 'veg.wetland', maxLai: 3.8, seasonalFactor: { spring: 0.75, summer: 1, autumn: 0.65, winter: 0.3 }, kIntPerLaiM: 0.0004, manningNMin: 0.055, manningNMax: 0.1, laiMaturityYears: 1.5, rootWeights: [0.3, 0.45, 0.25, 0], rootMacroporeScale: 0.5, cropCoeffKc: 1.1 },
]);

/** Optional Kahan carry buffer eliminating Float32 trickle drift in canopyStorage. */
export interface CanopyCarryState {
  readonly cellCount: number;
  readonly canopyCarry: Float32Array;
  readonly canopyPrev: Float32Array;
}

export interface StepInterceptionOptions {
  readonly ledger?: MassBalanceLedger | null;
  readonly subsurfaceCarry?: SubsurfaceCarryState | null;
  readonly canopyCarry?: CanopyCarryState | null;
  readonly activateTilesOnThroughfall?: boolean;
  readonly reconcileLedger?: boolean;
}

export interface InterceptionStepResult {
  readonly totalRainVolumeM3: number;
  readonly interceptedVolumeM3: number;
  readonly throughfallVolumeM3: number;
  readonly wettedCellCount: number;
}

const EMPTY_RESULT: InterceptionStepResult = {
  totalRainVolumeM3: 0, interceptedVolumeM3: 0, throughfallVolumeM3: 0, wettedCellCount: 0,
};

export function getVegetationSpec(vegType: number): VegetationSpec {
  const spec = VEGETATION_SPECS[vegType];
  if (!spec || !Number.isInteger(vegType)) throw new RangeError(`Unknown vegType: ${vegType}.`);
  return spec;
}

export function createCanopyCarryState(arena: SimStateArena): CanopyCarryState {
  const canopyPrev = new Float32Array(arena.cellCount); canopyPrev.set(arena.canopyStorage);
  return { cellCount: arena.cellCount, canopyCarry: new Float32Array(arena.cellCount), canopyPrev };
}

export function resetCanopyCarryState(carry: CanopyCarryState, arena: SimStateArena): void {
  validateCanopyCarryState(carry, arena);
  carry.canopyCarry.fill(0); carry.canopyPrev.set(arena.canopyStorage);
}

export function validateCanopyCarryState(carry: CanopyCarryState, arena: SimStateArena): void {
  if (carry.cellCount !== arena.cellCount || carry.canopyCarry.length !== arena.cellCount || carry.canopyPrev.length !== arena.cellCount) {
    throw new RangeError('CanopyCarryState dimensions do not match SimStateArena.');
  }
}

function computeMaturity(vegAgeYears: number, tauYears: number): number {
  if (!Number.isFinite(vegAgeYears) || vegAgeYears <= 0) return MIN_VEG_MATURITY;
  return MIN_VEG_MATURITY + (1 - MIN_VEG_MATURITY) * (1 - Math.exp(-vegAgeYears / tauYears));
}

export function computeEffectiveLai(vegType: number, vegAgeYears: number, season: Season): number {
  const spec = getVegetationSpec(vegType);
  return spec.maxLai <= 0 ? 0 : spec.maxLai * spec.seasonalFactor[season] * computeMaturity(vegAgeYears, spec.laiMaturityYears);
}

export function computeEffectiveManningN(vegType: number, vegAgeYears: number, season: Season): number {
  const spec = getVegetationSpec(vegType);
  const maturity = spec.maxLai <= 0 ? 0 : computeMaturity(vegAgeYears, spec.laiMaturityYears);
  return spec.manningNMin + (spec.manningNMax - spec.manningNMin) * maturity * (0.7 + 0.3 * spec.seasonalFactor[season]);
}

/** Root macropore conductivity boost scaled by vegetation type & age. */
export function computeVegetationRootFactor(
  vegType: number, vegAgeYears: number, params: InfiltrationParams = DEFAULT_INFILTRATION_PARAMS,
): number {
  const spec = getVegetationSpec(vegType);
  return spec.rootMacroporeScale <= 0 ? 1 : 1 + (computeRootMacroporeFactor(vegAgeYears, params) - 1) * spec.rootMacroporeScale;
}

/** Maximum canopy interception storage S_max = k_int * LAI [m]. */
export function computeCanopyCapacityM(vegType: number, lai: number): number {
  if (!Number.isFinite(lai) || lai <= 0) return 0;
  const spec = VEGETATION_SPECS[vegType] ?? VEGETATION_SPECS[0]!;
  return (spec.kIntPerLaiM > 0 ? spec.kIntPerLaiM : DEFAULT_FALLBACK_K_INT_M) * lai;
}

export function applyVegetationToCell(
  arena: SimStateArena, cellIdx: number, vegType: VegTypeId, vegAgeYears: number, season: Season, updateManningN = true,
): void {
  const spec = getVegetationSpec(vegType);
  const age = spec.rootMacroporeScale <= 0 ? 0 : Math.max(0, vegAgeYears);
  arena.vegType[cellIdx] = spec.id; arena.vegAge[cellIdx] = age;
  arena.lai[cellIdx] = computeEffectiveLai(spec.id, age, season);
  if (updateManningN) arena.manningN[cellIdx] = computeEffectiveManningN(spec.id, age, season);
}

export function applyVegetationToArena(
  arena: SimStateArena, vegType: VegTypeId, vegAgeYears: number, season: Season, updateManningN = true,
): void {
  const spec = getVegetationSpec(vegType);
  const age = spec.rootMacroporeScale <= 0 ? 0 : Math.max(0, vegAgeYears);
  arena.vegType.fill(spec.id); arena.vegAge.fill(age);
  arena.lai.fill(computeEffectiveLai(spec.id, age, season));
  if (updateManningN) arena.manningN.fill(computeEffectiveManningN(spec.id, age, season));
}

function readExact(val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number): number {
  const cur = val[idx] ?? 0;
  return prev !== null && cur === (prev[idx] ?? 0) ? cur + (carry![idx] ?? 0) : cur;
}

function writeExact(val: Float32Array, prev: Float32Array | null, carry: Float32Array | null, idx: number, exact: number): void {
  const next = Math.fround(exact);
  val[idx] = next;
  if (prev !== null) { prev[idx] = next; carry![idx] = exact - next; }
}

/** Recomputes LAI (and optionally Manning n) for the active season, conservatively dripping excess canopy water to h. */
export function syncVegetationSeason(
  arena: SimStateArena, season: Season,
  options: { updateManningN?: boolean; subsurfaceCarry?: SubsurfaceCarryState | null; canopyCarry?: CanopyCarryState | null } = {},
): number {
  const { cellCount, vegType, vegAge, lai, manningN, canopyStorage, h } = arena;
  const updateN = options.updateManningN ?? true;
  const sCarry = options.canopyCarry ?? null;
  const subCarry = options.subsurfaceCarry ?? null;
  if (sCarry) validateCanopyCarryState(sCarry, arena);
  if (subCarry) validateCarryState(subCarry, arena);
  let dripDepthSum = 0;

  for (let i = 0; i < cellCount; i++) {
    const vt = vegType[i] ?? 0;
    const age = vegAge[i] ?? 0;
    const newLai = computeEffectiveLai(vt, age, season);
    lai[i] = newLai;
    if (updateN) manningN[i] = computeEffectiveManningN(vt, age, season);
    const sMax = computeCanopyCapacityM(vt, newLai);
    const sExact = readExact(canopyStorage, sCarry?.canopyPrev ?? null, sCarry?.canopyCarry ?? null, i);
    if (sExact > sMax) {
      const drip = sExact - sMax;
      writeExact(canopyStorage, sCarry?.canopyPrev ?? null, sCarry?.canopyCarry ?? null, i, sMax);
      const hExact = readExact(h, subCarry?.hPrev ?? null, subCarry?.hCarry ?? null, i) + drip;
      writeExact(h, subCarry?.hPrev ?? null, subCarry?.hCarry ?? null, i, hExact);
      dripDepthSum += drip;
    }
  }
  return dripDepthSum * arena.config.dx * arena.config.dx;
}

/** Applies rainfall [m/s] over dtSec: fills canopy interception S_int first, overflows throughfall to h. */
export function stepInterceptionAndRainfall(
  arena: SimStateArena, rainRateMs: number, dtSec: number, options: StepInterceptionOptions = {},
): InterceptionStepResult {
  if (!Number.isFinite(rainRateMs) || rainRateMs < 0) throw new RangeError(`rainRateMs must be >= 0, got ${rainRateMs}.`);
  if (!Number.isFinite(dtSec) || dtSec < 0) throw new RangeError(`dtSec must be >= 0, got ${dtSec}.`);
  const sCarry = options.canopyCarry ?? null;
  const subCarry = options.subsurfaceCarry ?? null;
  if (sCarry) validateCanopyCarryState(sCarry, arena);
  if (subCarry) validateCarryState(subCarry, arena);

  const rainDepthM = rainRateMs * dtSec;
  if (rainDepthM <= 0) return EMPTY_RESULT;

  const { nx, dx } = arena.config;
  const { cellCount, vegType, lai, canopyStorage, h } = arena;
  const useCarry = sCarry !== null && subCarry !== null;
  const sPrev = sCarry?.canopyPrev ?? null; const sBuf = sCarry?.canopyCarry ?? null;
  const hPrev = subCarry?.hPrev ?? null; const hBuf = subCarry?.hCarry ?? null;
  let totalRainDepth = 0; let interceptedDepth = 0; let throughfallDepth = 0; let wettedCellCount = 0;

  for (let i = 0; i < cellCount; i++) {
    const sMax = computeCanopyCapacityM(vegType[i] ?? 0, lai[i] ?? 0);
    const sExact = readExact(canopyStorage, sPrev, sBuf, i);
    const hExact = readExact(h, hPrev, hBuf, i);
    const space = Math.max(0, sMax - sExact);
    const intercepted = rainDepthM <= space ? rainDepthM : space;
    const throughfall = rainDepthM - intercepted;

    if (useCarry) {
      if (intercepted > 0) writeExact(canopyStorage, sPrev, sBuf, i, sExact + intercepted);
      if (throughfall > 0) { writeExact(h, hPrev, hBuf, i, hExact + throughfall); wettedCellCount++; }
      interceptedDepth += intercepted; throughfallDepth += throughfall; totalRainDepth += rainDepthM;
    } else {
      const sOld = canopyStorage[i] ?? 0; const hOld = h[i] ?? 0;
      const sNext = intercepted > 0 ? Math.fround(sOld + intercepted) : sOld;
      const hNext = throughfall > 0 ? Math.fround(hOld + throughfall) : hOld;
      if (intercepted > 0) canopyStorage[i] = sNext;
      if (throughfall > 0) { h[i] = hNext; if (hNext > hOld) wettedCellCount++; }
      const dS = sNext - sOld; const dH = hNext - hOld;
      interceptedDepth += dS; throughfallDepth += dH; totalRainDepth += dS + dH;
    }
  }

  if ((options.activateTilesOnThroughfall ?? true) && wettedCellCount > 0) {
    if (wettedCellCount === cellCount) activateAllTiles(arena.activeTiles);
    else for (let i = 0; i < cellCount; i++) if ((h[i] ?? 0) > 0) markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal');
  }

  const cellArea = dx * dx;
  const totalRainVolumeM3 = totalRainDepth * cellArea;
  if (options.ledger && totalRainVolumeM3 > 0) {
    recordMassFluxes(options.ledger, { rainM3: totalRainVolumeM3 });
    if (options.reconcileLedger ?? true) reconcileArenaMassBalance(options.ledger, arena);
  }
  return { totalRainVolumeM3, interceptedVolumeM3: interceptedDepth * cellArea, throughfallVolumeM3: throughfallDepth * cellArea, wettedCellCount };
}
