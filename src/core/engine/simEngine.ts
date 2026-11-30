import { activateBoundaryTiles, compileBoundaries, type CompiledBoundaries } from '../hydro/boundaries';
import {
  compileGauges, createGaugeHydrographStats, sampleGauges, updateGaugeHydrographStats,
  type CompiledGauge, type GaugeHydrographStats, type GaugeReading, type GaugeStationSpec,
} from '../hydro/gauges';
import {
  compileHyetograph, getNextHyetographTransitionSec, integrateHyetographInterval, sampleHyetograph,
  type CompiledHyetograph, type StormHyetograph,
} from '../hydro/hyetograph';
import {
  cloneMassBalanceLedger, computeArenaStorage, createMassBalanceLedgerFromArena,
  reconcileArenaMassBalance, recordMassFluxes, type MassBalanceLedger, type StorageBreakdown,
} from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { activateAllTiles, countActiveTiles, rebuildActiveTiles } from '../state/tileMask';
import {
  createSubsurfaceCarryState, resetSubsurfaceCarryState, stepInfiltration,
  type InfiltrationParams, type SubsurfaceCarryState,
} from '../subsurface/infiltration';
import {
  createLateralFlowWorkspace, stepLateralFlow, type LateralFlowParams, type LateralFlowWorkspace,
} from '../subsurface/lateralFlow';
import { stepPercolation, type PercolationParams } from '../subsurface/percolation';
import { createFaceFluxOut, type FaceFluxOut } from '../swe/hllFlux';
import { CpuTsBackend, stepSwe } from '../swe/stepSwe';
import { stepEvapotranspiration, type EvapotranspirationParams } from '../vegetation/evapotranspiration';
import {
  createCanopyCarryState, resetCanopyCarryState, stepInterceptionAndRainfall, syncVegetationSeason,
  type CanopyCarryState, type Season,
} from '../vegetation/interception';
import { type BoundarySpec, type ComputeBackend } from './computeBackend';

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
  readonly syncVegetationOnInit?: boolean;
  readonly infiltrationParams?: Partial<InfiltrationParams>;
  readonly percolationParams?: Partial<PercolationParams>;
  readonly lateralFlowParams?: Partial<LateralFlowParams>;
  readonly etParams?: Partial<EvapotranspirationParams>;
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
}

export interface SimHydroDiagnostics {
  readonly simTimeSec: number;
  readonly cumInterceptionM3: number;
  readonly cumThroughfallM3: number;
  readonly cumInfiltrationM3: number;
  readonly cumExfiltrationM3: number;
  readonly storage: StorageBreakdown;
  readonly massBalance: MassBalanceLedger;
}

const EMPTY_HYETOGRAPH: StormHyetograph = { segments: [] };

function applyDirectRainfall(
  arena: SimStateArena, rainDepthM: number, carry: SubsurfaceCarryState, ledger: MassBalanceLedger,
): number {
  const { cellCount, h } = arena;
  const { hCarry, hPrev } = carry;
  for (let i = 0; i < cellCount; i++) {
    const hCur = h[i] ?? 0;
    const hExact = (hCur === (hPrev[i] ?? 0) ? hCur + (hCarry[i] ?? 0) : hCur) + rainDepthM;
    const hNext = Math.fround(hExact);
    h[i] = hNext; hPrev[i] = hNext; hCarry[i] = hExact - hNext;
  }
  activateAllTiles(arena.activeTiles);
  const rainM3 = rainDepthM * cellCount * arena.config.dx * arena.config.dx;
  recordMassFluxes(ledger, { rainM3 });
  return rainM3;
}

/** Multi-rate headless engine conservatively coupling 2D SWE, subsurface, vegetation/ET, BCs & gauges. */
export class SimEngine {
  readonly arena: SimStateArena;
  private readonly cfg: SimEngineConfig;
  private readonly subsurfaceCarry: SubsurfaceCarryState;
  private readonly canopyCarry: CanopyCarryState;
  private readonly lateralWorkspace: LateralFlowWorkspace;
  private readonly fluxOut: FaceFluxOut = createFaceFluxOut();
  private compiledBoundaries: CompiledBoundaries;
  private compiledGauges: CompiledGauge[] = [];
  private gaugeStats: GaugeHydrographStats[] = [];
  private lastGaugeReadings: GaugeReading[] = [];
  private compiledHyetograph: CompiledHyetograph;
  private ledger: MassBalanceLedger;
  private season: Season;
  private simTimeSec = 0;
  private subAccumSec = 0;
  private slowAccumSec = 0;
  private slowTempWeightedSum = 0;
  private lastDtSweSec = 0;
  private lastRainMmPerHr = 0;
  private lastOutflowM3s = 0;
  private cumInterceptionM3 = 0;
  private cumThroughfallM3 = 0;
  private cumInfiltrationM3 = 0;
  private cumExfiltrationM3 = 0;

  constructor(config: SimEngineConfig) {
    this.cfg = config;
    this.arena = config.arena;
    this.season = config.season ?? 'summer';
    this.subsurfaceCarry = createSubsurfaceCarryState(this.arena);
    this.canopyCarry = createCanopyCarryState(this.arena);
    this.lateralWorkspace = createLateralFlowWorkspace(this.arena);
    if (config.syncVegetationOnInit) {
      syncVegetationSeason(this.arena, this.season, { subsurfaceCarry: this.subsurfaceCarry, canopyCarry: this.canopyCarry });
    }
    this.ledger = createMassBalanceLedgerFromArena(this.arena);
    this.compiledBoundaries = compileBoundaries(this.arena.config, config.boundaries ?? []);
    if (config.backend) {
      config.backend.init(this.arena, config.boundaries ?? []);
      if (config.backend instanceof CpuTsBackend) config.backend.attachMassLedger(this.ledger);
    }
    this.compiledHyetograph = compileHyetograph(config.hyetograph ?? EMPTY_HYETOGRAPH, config.defaultTempC ?? 18);
    this.setGauges(config.gauges ?? []);
  }

  getSimTimeSec(): number { return this.simTimeSec; }
  getSeason(): Season { return this.season; }
  getGaugeStats(): readonly GaugeHydrographStats[] { return this.gaugeStats; }
  setHyetograph(hyetograph: StormHyetograph): void { this.compiledHyetograph = compileHyetograph(hyetograph, this.cfg.defaultTempC ?? 18); }
  resetGaugeStats(): void { this.gaugeStats = this.compiledGauges.map((g) => createGaugeHydrographStats(g.id)); }

  setBoundaries(boundaries: readonly BoundarySpec[]): void {
    this.compiledBoundaries = compileBoundaries(this.arena.config, boundaries);
    if (this.cfg.backend) {
      this.cfg.backend.init(this.arena, boundaries);
      if (this.cfg.backend instanceof CpuTsBackend) {
        this.cfg.backend.attachMassLedger(this.ledger);
        this.cfg.backend.setSimTimeSec(this.simTimeSec);
      }
    }
  }

  setGauges(gauges: readonly GaugeStationSpec[]): void {
    this.compiledGauges = compileGauges(this.arena.config, gauges);
    this.gaugeStats = this.compiledGauges.map((g) => createGaugeHydrographStats(g.id));
    this.lastGaugeReadings = sampleGauges(this.arena, this.compiledGauges, this.fluxOut);
  }

  setSeason(season: Season, syncVegetation = true): void {
    this.season = season;
    if (syncVegetation) syncVegetationSeason(this.arena, season, { subsurfaceCarry: this.subsurfaceCarry, canopyCarry: this.canopyCarry });
  }

  resetMassLedger(): void {
    resetSubsurfaceCarryState(this.subsurfaceCarry, this.arena);
    resetCanopyCarryState(this.canopyCarry, this.arena);
    this.ledger = createMassBalanceLedgerFromArena(this.arena);
    if (this.cfg.backend instanceof CpuTsBackend) this.cfg.backend.attachMassLedger(this.ledger);
  }

  private flushSubsurface(): void {
    if (this.subAccumSec <= 0) return;
    if (this.cfg.enableSubsurface ?? true) {
      const inf = stepInfiltration(this.arena, this.subAccumSec, { params: this.cfg.infiltrationParams, carry: this.subsurfaceCarry });
      const perc = stepPercolation(this.arena, this.subAccumSec, {
        params: this.cfg.percolationParams, carry: this.subsurfaceCarry, activateTilesOnExfiltration: true,
      });
      this.cumInfiltrationM3 += inf.infiltratedVolumeM3;
      this.cumExfiltrationM3 += perc.exfiltratedVolumeM3;
    }
    this.subAccumSec = 0;
  }

  private flushSlowProcesses(): void {
    if (this.slowAccumSec <= 0) return;
    const meanTempC = this.slowTempWeightedSum / this.slowAccumSec;
    if ((this.cfg.enableSubsurface ?? true) && (this.cfg.enableLateralFlow ?? true)) {
      const lat = stepLateralFlow(this.arena, this.slowAccumSec, {
        params: this.cfg.lateralFlowParams, carry: this.subsurfaceCarry,
        workspace: this.lateralWorkspace, activateTilesOnExfiltration: true,
      });
      this.cumExfiltrationM3 += lat.exfiltratedVolumeM3;
    }
    if (this.cfg.enableEt ?? true) {
      stepEvapotranspiration(this.arena, this.slowAccumSec, meanTempC, this.season, {
        params: this.cfg.etParams, ledger: this.ledger,
        subsurfaceCarry: this.subsurfaceCarry, canopyCarry: this.canopyCarry, reconcileLedger: false,
      });
    }
    this.slowAccumSec = 0;
    this.slowTempWeightedSum = 0;
  }

  private runStepInternal(dtMaxSec: number, reconcileNow: boolean): SimStepResult {
    if (!Number.isFinite(dtMaxSec) || dtMaxSec <= 0) throw new RangeError(`dtMaxSec must be > 0, got ${dtMaxSec}.`);
    const t0 = this.simTimeSec;
    const nextTrans = getNextHyetographTransitionSec(this.compiledHyetograph, t0);
    const pt = sampleHyetograph(this.compiledHyetograph, t0);

    rebuildActiveTiles(this.arena, { wetEps: 0, halo: 'cardinal', forceAllActive: this.cfg.sweOptions?.forceAllTiles });
    if (!this.cfg.sweOptions?.forceAllTiles) activateBoundaryTiles(this.arena, this.compiledBoundaries, t0);
    const dryFastForward = countActiveTiles(this.arena.activeTiles) === 0 && !pt.isRaining;

    let dtCap = Math.min(dtMaxSec, dryFastForward ? (this.cfg.dryFastForwardDtSec ?? 300) : (this.cfg.dtSweMaxSec ?? 1));
    if (nextTrans !== null && nextTrans - t0 > 1e-9 && nextTrans - t0 < dtCap) dtCap = nextTrans - t0;

    let dtUsed = dtCap; let maxVel = 0; let outflowM3 = 0;
    if (!dryFastForward) {
      if (this.cfg.backend) {
        const res = this.cfg.backend.stepSwe(this.arena, dtCap);
        dtUsed = res.dtUsed; maxVel = res.maxVel;
      } else {
        const res = stepSwe(this.arena, this.compiledBoundaries, dtCap, {
          simTimeSec: t0, cfl: this.cfg.sweOptions?.cfl, dtMin: this.cfg.sweOptions?.dtMin,
          forceAllTiles: this.cfg.sweOptions?.forceAllTiles, ledger: this.ledger, fluxOut: this.fluxOut,
          hCarry: this.subsurfaceCarry.hCarry, hPrev: this.subsurfaceCarry.hPrev,
        });
        dtUsed = res.dtUsed; maxVel = res.maxVel; outflowM3 = res.outflowM3;
      }
    } else if (this.cfg.backend instanceof CpuTsBackend) {
      this.cfg.backend.setSimTimeSec(t0 + dtUsed);
    }

    const integral = integrateHyetographInterval(this.compiledHyetograph, t0, t0 + dtUsed);
    if (integral.rainDepthM > 0) {
      if (this.cfg.enableVegetation ?? true) {
        const res = stepInterceptionAndRainfall(this.arena, integral.meanRainRateMs, dtUsed, {
          ledger: this.ledger, subsurfaceCarry: this.subsurfaceCarry, canopyCarry: this.canopyCarry,
          activateTilesOnThroughfall: true, reconcileLedger: false,
        });
        this.cumInterceptionM3 += res.interceptedVolumeM3;
        this.cumThroughfallM3 += res.throughfallVolumeM3;
      } else {
        this.cumThroughfallM3 += applyDirectRainfall(this.arena, integral.rainDepthM, this.subsurfaceCarry, this.ledger);
      }
    }

    this.subAccumSec += dtUsed;
    this.slowAccumSec += dtUsed;
    this.slowTempWeightedSum += integral.meanTempC * dtUsed;
    if (this.subAccumSec >= (this.cfg.dtSubSec ?? 2) - 1e-9) this.flushSubsurface();
    if (this.slowAccumSec >= (this.cfg.dtSlowSec ?? 20) - 1e-9) this.flushSlowProcesses();

    this.simTimeSec = t0 + dtUsed;
    this.lastDtSweSec = dtUsed;
    this.lastRainMmPerHr = integral.meanIntensityMmPerHr;
    this.lastOutflowM3s = dtUsed > 0 ? outflowM3 / dtUsed : 0;
    this.lastGaugeReadings = sampleGauges(this.arena, this.compiledGauges, this.fluxOut);
    for (let i = 0; i < this.lastGaugeReadings.length; i++) {
      updateGaugeHydrographStats(this.gaugeStats[i]!, this.lastGaugeReadings[i]!, this.simTimeSec, dtUsed);
    }
    if (reconcileNow) reconcileArenaMassBalance(this.ledger, this.arena);
    return { dtUsedSec: dtUsed, simTimeSec: this.simTimeSec, maxVel, rainMmPerHr: this.lastRainMmPerHr, dryFastForward, gauges: this.lastGaugeReadings };
  }

  step(dtMaxSec = this.cfg.dtSweMaxSec ?? 1): SimStepResult { return this.runStepInternal(dtMaxSec, true); }

  advance(durationSec: number, options: { readonly flushSubRates?: boolean } = {}): number {
    if (!Number.isFinite(durationSec) || durationSec < 0) throw new RangeError(`durationSec must be >= 0, got ${durationSec}.`);
    const target = this.simTimeSec + durationSec;
    let steps = 0;
    while (this.simTimeSec < target - 1e-9) {
      const res = this.runStepInternal(target - this.simTimeSec, false);
      steps++;
      if (res.dtUsedSec <= 0) break;
    }
    if (options.flushSubRates ?? true) { this.flushSubsurface(); this.flushSlowProcesses(); }
    reconcileArenaMassBalance(this.ledger, this.arena);
    return steps;
  }

  getTelemetry(stepMs = 0): TelemetrySnapshot {
    reconcileArenaMassBalance(this.ledger, this.arena);
    return {
      simTimeSec: this.simTimeSec, dtSweSec: this.lastDtSweSec, rainMmPerHr: this.lastRainMmPerHr,
      totalOutflowM3s: this.lastOutflowM3s, gauges: this.lastGaugeReadings,
      massBalance: cloneMassBalanceLedger(this.ledger), stepMs,
    };
  }

  getHydroDiagnostics(): SimHydroDiagnostics {
    const storage = computeArenaStorage(this.arena);
    reconcileArenaMassBalance(this.ledger, this.arena);
    return {
      simTimeSec: this.simTimeSec, cumInterceptionM3: this.cumInterceptionM3,
      cumThroughfallM3: this.cumThroughfallM3, cumInfiltrationM3: this.cumInfiltrationM3,
      cumExfiltrationM3: this.cumExfiltrationM3, storage, massBalance: cloneMassBalanceLedger(this.ledger),
    };
  }

  dispose(): void { this.cfg.backend?.dispose?.(); }
}
