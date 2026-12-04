import { reconcileArenaMassBalance, recordMassFluxes, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { activateAllTiles, markCellActive } from '../state/tileMask';
import {
  VEGETATION_SPECS,
  VEG_TYPES,
  getVegetationSpec,
  type Season,
  type VegTypeCode,
  type VegTypeId,
  type VegetationSpec,
} from '../state/vegetationSpecs';
import {
  DEFAULT_INFILTRATION_PARAMS, computeRootMacroporeFactor, validateCarryState,
  type InfiltrationParams, type SubsurfaceCarryState,
} from '../subsurface/infiltration';

export {
  VEGETATION_SPECS,
  VEG_TYPES,
  getVegetationSpec,
  type Season,
  type VegTypeCode,
  type VegTypeId,
  type VegetationSpec,
};

const DEFAULT_FALLBACK_K_INT_M = 0.00045;
const MIN_VEG_MATURITY = 0.15;
const VEG_K_INT_M = Float64Array.from(
  VEGETATION_SPECS,
  (s) => (s.kIntPerLaiM > 0 ? s.kIntPerLaiM : DEFAULT_FALLBACK_K_INT_M),
);
const VEG_K_INT_LEN = VEG_K_INT_M.length;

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
  return computeRootMacroporeFactor(vegAgeYears, params, spec.rootMacroporeScale);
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
  const dm = arena.domain.state?.mask ?? null; // map shape: no rain outside (Session 25.1)

  if (useCarry) {
    for (let i = 0; i < cellCount; i++) {
      if (dm !== null && dm[i] === 0) continue;
      const laiVal = lai[i]!;
      let intercepted = 0;
      let throughfall = rainDepthM;
      if (laiVal > 0) {
        const vt = vegType[i]!;
        const sMax = VEG_K_INT_M[vt < VEG_K_INT_LEN ? vt : 0]! * laiVal;
        const sCur = canopyStorage[i]!;
        const sExact = sCur === sPrev![i]! ? sCur + sBuf![i]! : sCur;
        const space = sMax > sExact ? sMax - sExact : 0;
        intercepted = rainDepthM <= space ? rainDepthM : space;
        throughfall = rainDepthM - intercepted;
        if (intercepted > 0) {
          const ex = sExact + intercepted;
          const nxt = Math.fround(ex);
          canopyStorage[i] = nxt; sPrev![i] = nxt; sBuf![i] = ex - nxt;
        }
      }
      if (throughfall > 0) {
        const hCur = h[i]!;
        const hEx = (hCur === hPrev![i]! ? hCur + hBuf![i]! : hCur) + throughfall;
        const hNxt = Math.fround(hEx);
        h[i] = hNxt; hPrev![i] = hNxt; hBuf![i] = hEx - hNxt;
        wettedCellCount++;
      }
      interceptedDepth += intercepted; throughfallDepth += throughfall; totalRainDepth += rainDepthM;
    }
  } else {
    for (let i = 0; i < cellCount; i++) {
      if (dm !== null && dm[i] === 0) continue;
      const laiVal = lai[i]!;
      let intercepted = 0;
      let throughfall = rainDepthM;
      const sOld = canopyStorage[i]!;
      if (laiVal > 0) {
        const vt = vegType[i]!;
        const sMax = VEG_K_INT_M[vt < VEG_K_INT_LEN ? vt : 0]! * laiVal;
        const space = sMax > sOld ? sMax - sOld : 0;
        intercepted = rainDepthM <= space ? rainDepthM : space;
        throughfall = rainDepthM - intercepted;
      }
      const hOld = h[i]!;
      const sNext = intercepted > 0 ? Math.fround(sOld + intercepted) : sOld;
      const hNext = throughfall > 0 ? Math.fround(hOld + throughfall) : hOld;
      if (sNext !== sOld) canopyStorage[i] = sNext;
      if (hNext !== hOld) h[i] = hNext;
      if (throughfall > 0 && hNext > hOld) wettedCellCount++;
      const dS = sNext - sOld; const dH = hNext - hOld;
      interceptedDepth += dS; throughfallDepth += dH; totalRainDepth += dS + dH;
    }
  }

  if ((options.activateTilesOnThroughfall ?? true) && wettedCellCount > 0) {
    if (wettedCellCount === (arena.domain.state?.insideCount ?? cellCount)) activateAllTiles(arena.activeTiles);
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
