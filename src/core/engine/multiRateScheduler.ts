import { type BoundarySpec, type ComputeBackend } from './computeBackend';
import {
  activateBoundaryTiles, getNextBoundaryTransitionSec, hasActiveBoundaryInWindow, type CompiledBoundaries,
} from '../hydro/boundaries';
import { type GaugeReading, type GaugeStationSpec } from '../hydro/gauges';
import {
  getNextHyetographTransitionSec, integrateHyetographInterval, sampleHyetograph,
  type CompiledHyetograph, type StormHyetograph,
} from '../hydro/hyetograph';
import {
  computeArenaStorage, createMassBalanceLedger, recordMassFluxes, updateMassBalance,
  type MassBalanceLedger, type StorageBreakdown,
} from '../hydro/massBalance';
import { type UrbanDrainageSpec } from '../hydro/urbanDrainage';
import { type SimStateArena } from '../state/arena';
import { countDomainCells, meanDomainElevation } from '../state/domainMask';
import { activateAllTiles, countActiveTiles, rebuildActiveTiles, type WetTileScanner } from '../state/tileMask';
import { stepInfiltration, type InfiltrationParams, type SubsurfaceCarryState } from '../subsurface/infiltration';
import { stepLateralFlow, type LateralFlowParams, type LateralFlowWorkspace } from '../subsurface/lateralFlow';
import { stepPercolation, type PercolationParams } from '../subsurface/percolation';
import { getTotalCellarVolumeM3, type BuildingSpec, type BuildingSystem } from '../v2/buildings';
import { hasActiveSnowMelt, resolveSnowParams, stepSnow, type SnowCarryState, type SnowParams } from '../v2/snow';
import { stepEvapotranspiration, type EvapotranspirationParams } from '../vegetation/evapotranspiration';
import { stepInterceptionAndRainfall, type CanopyCarryState, type Season } from '../vegetation/interception';
import { type HydroKernels } from './hydroKernels';

export const TRANSITION_TIME_EPS_SEC = 1e-12;

export interface SimEngineConfig {
  readonly arena: SimStateArena;
  readonly boundaries?: readonly BoundarySpec[];
  readonly gauges?: readonly GaugeStationSpec[];
  readonly hyetograph?: StormHyetograph;
  readonly season?: Season;
  readonly defaultTempC?: number;
  readonly backend?: ComputeBackend;
  readonly dtSweMaxSec?: number;
  readonly dtSubSec?: number;
  readonly dtSlowSec?: number;
  readonly dryFastForwardDtSec?: number;
  readonly enableSubsurface?: boolean;
  readonly enableLateralFlow?: boolean;
  readonly enableVegetation?: boolean;
  readonly enableEt?: boolean;
  readonly enableBuildings?: boolean;
  readonly enableSnow?: boolean;
  readonly buildings?: readonly BuildingSpec[];
  readonly drainage?: UrbanDrainageSpec; // Session 28.1: urban sewer sink (absent = no sewer)
  readonly syncVegetationOnInit?: boolean;
  readonly infiltrationParams?: Partial<InfiltrationParams>;
  readonly percolationParams?: Partial<PercolationParams>;
  readonly lateralFlowParams?: Partial<LateralFlowParams>;
  readonly etParams?: Partial<EvapotranspirationParams>;
  readonly snowParams?: Partial<SnowParams>;
  readonly sweOptions?: { readonly cfl?: number; readonly dtMin?: number; readonly forceAllTiles?: boolean };
}

export interface TelemetrySnapshot {
  readonly simTimeSec: number;
  readonly dtSweSec: number;
  readonly rainMmPerHr: number;
  readonly totalOutflowM3s: number;
  readonly gauges: ReadonlyArray<GaugeReading>;
  readonly massBalance: MassBalanceLedger;
  readonly stepMs: number;
}

export interface SimStepResult {
  readonly dtUsedSec: number;
  readonly simTimeSec: number;
  readonly maxVel: number;
  readonly rainMmPerHr: number;
  readonly dryFastForward: boolean;
  readonly gauges: ReadonlyArray<GaugeReading>;
  readonly terrainChanged?: boolean;
}

export interface SimHydroDiagnostics {
  readonly simTimeSec: number;
  readonly cumInterceptionM3: number;
  readonly cumThroughfallM3: number;
  readonly cumInfiltrationM3: number;
  readonly cumExfiltrationM3: number;
  readonly cumCellarSeepageM3: number;
  readonly cumCellarReleaseM3: number;
  readonly cumSnowfallM3: number;
  readonly cumSnowmeltM3: number;
  readonly cellarStorageM3: number;
  readonly collapsedBuildingCount: number;
  readonly storage: StorageBreakdown;
  readonly massBalance: MassBalanceLedger;
}

export function createEngineMassLedger(
  arena: SimStateArena,
  buildingSystem: BuildingSystem | null,
): MassBalanceLedger {
  return createMassBalanceLedger(computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(buildingSystem));
}

export function reconcileEngineMassBalance(
  ledger: MassBalanceLedger,
  arena: SimStateArena,
  buildingSystem: BuildingSystem | null,
): StorageBreakdown {
  const storage = computeArenaStorage(arena);
  updateMassBalance(ledger, storage.totalM3 + getTotalCellarVolumeM3(buildingSystem));
  return storage;
}

export interface StepWindowPlan { readonly dtCap: number; readonly dryFastForward: boolean }

export interface StepWindowInputs {
  readonly arena: SimStateArena; readonly boundaries: CompiledBoundaries; readonly hyetograph: CompiledHyetograph;
  readonly t0: number; readonly dtMaxSec: number; readonly dtSweMaxSec: number; readonly dryFastForwardDtSec: number;
  readonly forceAllTiles?: boolean; readonly enableSnow?: boolean; readonly snowParams?: Partial<SnowParams>;
  readonly wetScanner?: WetTileScanner; }

function clampToTransition(dtCap: number, t0: number, nextTrans: number | null): number {
  if (nextTrans === null) return dtCap;
  const dist = nextTrans - t0;
  return dist > TRANSITION_TIME_EPS_SEC && dist < dtCap ? dist : dtCap;
}

/**
 * Plans the next step duration and dry fast-forward eligibility.
 * Dry fast-forward is strictly forbidden if ANY surface tile is wet/active, ANY rain falls
 * inside [t0, t0 + ffCap], or ANY inflow/fixed_stage boundary is active inside [t0, t0 + ffCap].
 */
export function planStepWindow(input: StepWindowInputs): StepWindowPlan {
  const {
    arena, boundaries, hyetograph, t0, dtMaxSec, dtSweMaxSec, dryFastForwardDtSec, forceAllTiles,
    enableSnow, snowParams, wetScanner } = input;
  const nextHyeto = getNextHyetographTransitionSec(hyetograph, t0);
  const nextBoundary = getNextBoundaryTransitionSec(boundaries, t0);
  const pt = sampleHyetograph(hyetograph, t0);

  rebuildActiveTiles(arena, { wetEps: 0, halo: 'cardinal', forceAllActive: forceAllTiles, wetScanner });
  if (!forceAllTiles) activateBoundaryTiles(arena, boundaries, t0);

  let ffCap = Math.min(dtMaxSec, dryFastForwardDtSec);
  ffCap = clampToTransition(ffCap, t0, nextHyeto);
  ffCap = clampToTransition(ffCap, t0, nextBoundary);

  const noActiveTiles = countActiveTiles(arena.activeTiles) === 0;
  const ffIntegral = noActiveTiles && !pt.isRaining ? integrateHyetographInterval(hyetograph, t0, t0 + ffCap) : null;
  const dryFastForward =
    ffIntegral !== null &&
    !ffIntegral.hasRain &&
    !hasActiveBoundaryInWindow(arena, boundaries, t0, t0 + ffCap) &&
    !(enableSnow && hasActiveSnowMelt(arena, Math.max(pt.tempC, ffIntegral.meanTempC), snowParams));

  if (dryFastForward) return { dtCap: ffCap, dryFastForward: true };

  let dtCap = Math.min(dtMaxSec, dtSweMaxSec);
  dtCap = clampToTransition(dtCap, t0, nextHyeto);
  dtCap = clampToTransition(dtCap, t0, nextBoundary);
  return { dtCap, dryFastForward: false };
}

export function applyDirectRainfall(
  arena: SimStateArena, rainDepthM: number, carry: SubsurfaceCarryState, ledger: MassBalanceLedger,
): number {
  const { cellCount, h } = arena;
  const { hCarry, hPrev } = carry;
  const dm = arena.domain.state?.mask ?? null; // map shape: no rain outside (Session 25.1)
  for (let i = 0; i < cellCount; i++) {
    if (dm !== null && dm[i] === 0) continue;
    const hCur = h[i] ?? 0;
    const hExact = (hCur === (hPrev[i] ?? 0) ? hCur + (hCarry[i] ?? 0) : hCur) + rainDepthM;
    const hNext = Math.fround(hExact);
    h[i] = hNext; hPrev[i] = hNext; hCarry[i] = hExact - hNext;
  }
  activateAllTiles(arena.activeTiles);
  const rainM3 = rainDepthM * countDomainCells(arena) * arena.config.dx * arena.config.dx;
  recordMassFluxes(ledger, { rainM3 });
  return rainM3;
}

export interface RainfallIntervalInputs {
  readonly arena: SimStateArena; readonly rainDepthM: number; readonly meanRainRateMs: number;
  readonly dtUsed: number; readonly meanTempC: number; readonly enableVegetation: boolean;
  readonly enableSnow: boolean; readonly snowParams?: Partial<SnowParams>; readonly ledger: MassBalanceLedger;
  readonly subsurfaceCarry: SubsurfaceCarryState; readonly canopyCarry: CanopyCarryState; readonly snowCarry: SnowCarryState;
  readonly hydroKernels?: HydroKernels; // Session 27: backend's accelerated rain loop + snow pre-scan (bit-identical)
}

export interface RainfallIntervalResult {
  readonly interceptedM3: number; readonly throughfallM3: number;
  readonly snowfallM3: number; readonly snowmeltM3: number;
}

export function applyRainfallInterval(input: RainfallIntervalInputs): RainfallIntervalResult {
  if (input.enableSnow) {
    const res = stepSnow(input.arena, input.meanRainRateMs, input.dtUsed, input.meanTempC, {
      params: input.snowParams, enableVegetationInterception: input.enableVegetation,
      ledger: input.ledger, subsurfaceCarry: input.subsurfaceCarry, canopyCarry: input.canopyCarry,
      snowCarry: input.snowCarry, activateTilesOnSurfaceInput: true, reconcileLedger: false, hydroKernels: input.hydroKernels,
    });
    return {
      interceptedM3: res.interceptedVolumeM3, throughfallM3: res.throughfallVolumeM3,
      snowfallM3: res.snowfallVolumeM3, snowmeltM3: res.snowmeltVolumeM3,
    };
  }
  if (input.rainDepthM <= 0) return { interceptedM3: 0, throughfallM3: 0, snowfallM3: 0, snowmeltM3: 0 };
  if (input.enableVegetation) {
    const res = stepInterceptionAndRainfall(input.arena, input.meanRainRateMs, input.dtUsed, {
      ledger: input.ledger, subsurfaceCarry: input.subsurfaceCarry, canopyCarry: input.canopyCarry,
      activateTilesOnThroughfall: true, reconcileLedger: false, kernel: input.hydroKernels?.rainInterception,
    });
    return { interceptedM3: res.interceptedVolumeM3, throughfallM3: res.throughfallVolumeM3, snowfallM3: 0, snowmeltM3: 0 };
  }
  const throughfallM3 = applyDirectRainfall(input.arena, input.rainDepthM, input.subsurfaceCarry, input.ledger);
  return { interceptedM3: 0, throughfallM3, snowfallM3: 0, snowmeltM3: 0 };
}

export function runSubsurfaceFlush(
  arena: SimStateArena, dtSubSec: number, subsurfaceCarry: SubsurfaceCarryState,
  infiltrationParams?: Partial<InfiltrationParams>, percolationParams?: Partial<PercolationParams>,
): { infiltratedM3: number; exfiltratedM3: number } {
  const inf = stepInfiltration(arena, dtSubSec, { params: infiltrationParams, carry: subsurfaceCarry });
  const perc = stepPercolation(arena, dtSubSec, { params: percolationParams, carry: subsurfaceCarry, activateTilesOnExfiltration: true });
  return { infiltratedM3: inf.infiltratedVolumeM3, exfiltratedM3: perc.exfiltratedVolumeM3 };
}

export function runSlowFlush(
  arena: SimStateArena, dtSlowSec: number, meanTempC: number, season: Season,
  enableLateral: boolean, enableEt: boolean, ledger: MassBalanceLedger,
  subsurfaceCarry: SubsurfaceCarryState, canopyCarry: CanopyCarryState, lateralWorkspace: LateralFlowWorkspace,
  lateralFlowParams?: Partial<LateralFlowParams>, etParams?: Partial<EvapotranspirationParams>,
  snowParams?: Partial<SnowParams>, hydroKernels?: HydroKernels,
): number {
  let exfiltratedM3 = 0;
  if (enableLateral) {
    const lat = stepLateralFlow(arena, dtSlowSec, { params: lateralFlowParams, carry: subsurfaceCarry, workspace: lateralWorkspace,
      activateTilesOnExfiltration: true, kernel: hydroKernels?.lateralFlow });
    exfiltratedM3 += lat.exfiltratedVolumeM3;
  }
  if (enableEt) {
    let etTempC = meanTempC;
    if (snowParams?.refElevationM !== undefined && arena.cellCount > 0) {
      const sp = resolveSnowParams(snowParams);
      etTempC = meanTempC - sp.lapseRateCPerM * (meanDomainElevation(arena) - sp.refElevationM);
    }
    stepEvapotranspiration(arena, dtSlowSec, etTempC, season, {
      params: etParams, ledger, subsurfaceCarry, canopyCarry, reconcileLedger: false,
    });
  }
  return exfiltratedM3;
}
