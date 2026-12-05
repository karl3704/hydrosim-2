import { compileBoundaries, type CompiledBoundaries } from '../hydro/boundaries';
import {
  compileGauges, createGaugeHydrographStats, sampleGauges, updateGaugeHydrographStats,
  type CompiledGauge, type GaugeHydrographStats, type GaugeReading, type GaugeStationSpec,
} from '../hydro/gauges';
import {
  compileHyetograph, integrateHyetographInterval, sampleHyetograph,
  type CompiledHyetograph, type StormHyetograph,
} from '../hydro/hyetograph';
import { cloneMassBalanceLedger, type MassBalanceLedger } from '../hydro/massBalance';
import { UrbanDrainage } from '../hydro/urbanDrainage';
import { type SimStateArena } from '../state/arena';
import { createSubsurfaceCarryState, resetSubsurfaceCarryState, type SubsurfaceCarryState } from '../subsurface/infiltration';
import { createLateralFlowWorkspace, type LateralFlowWorkspace } from '../subsurface/lateralFlow';
import { createFaceFluxOut, type FaceFluxOut } from '../swe/hllFlux';
import { stepSwe } from '../swe/stepSwe';
import {
  addBuildingToSystem, clearBuildingSystem, createBuildingSystem, getTotalCellarVolumeM3,
  removeBuildingFromSystem, stepBuildings, validateBuildingSpecs,
  type BuildingSpec, type BuildingState, type BuildingSystem,
} from '../v2/buildings';
import { createSnowCarryState, resetSnowCarryState, type SnowCarryState } from '../v2/snow';
import {
  createCanopyCarryState, resetCanopyCarryState, syncVegetationSeason,
  type CanopyCarryState, type Season,
} from '../vegetation/interception';
import { type BoundarySpec, type ComputeBackend } from './computeBackend';
import {
  applyRainfallInterval, createEngineMassLedger, planStepWindow, reconcileEngineMassBalance,
  runSlowFlush, runSubsurfaceFlush,
  type SimEngineConfig, type SimHydroDiagnostics, type SimStepResult, type TelemetrySnapshot,
} from './multiRateScheduler';

export type { SimEngineConfig, SimHydroDiagnostics, SimStepResult, TelemetrySnapshot };

const EMPTY_HYETOGRAPH: StormHyetograph = { segments: [] };

/** Multi-rate headless engine conservatively coupling 2D SWE, subsurface, vegetation/ET, BCs & gauges. */
export class SimEngine {
  readonly arena: SimStateArena;
  private readonly cfg: SimEngineConfig;
  private readonly subsurfaceCarry: SubsurfaceCarryState;
  private readonly canopyCarry: CanopyCarryState;
  private readonly snowCarry: SnowCarryState;
  private readonly lateralWorkspace: LateralFlowWorkspace;
  private readonly fluxOut: FaceFluxOut = createFaceFluxOut();
  private compiledBoundaries: CompiledBoundaries;
  private compiledGauges: CompiledGauge[] = [];
  private gaugeStats: GaugeHydrographStats[] = [];
  private lastGaugeReadings: GaugeReading[] = [];
  private compiledHyetograph: CompiledHyetograph;
  private buildingSystem: BuildingSystem | null = null;
  private drainage: UrbanDrainage | null = null;
  private ledger: MassBalanceLedger;
  private season: Season;
  private simTimeSec = 0; private subAccumSec = 0; private slowAccumSec = 0; private slowTempWeightedSum = 0;
  private lastDtSweSec = 0; private lastRainMmPerHr = 0; private lastOutflowM3s = 0;
  private cumInterceptionM3 = 0; private cumThroughfallM3 = 0;
  private cumInfiltrationM3 = 0; private cumExfiltrationM3 = 0;
  private cumCellarSeepageM3 = 0; private cumCellarReleaseM3 = 0;
  private cumSnowfallM3 = 0; private cumSnowmeltM3 = 0;

  constructor(config: SimEngineConfig) {
    this.cfg = config; this.arena = config.arena; this.season = config.season ?? 'summer';
    this.subsurfaceCarry = createSubsurfaceCarryState(this.arena);
    this.canopyCarry = createCanopyCarryState(this.arena);
    this.snowCarry = createSnowCarryState(this.arena);
    this.lateralWorkspace = createLateralFlowWorkspace(this.arena);
    if (config.syncVegetationOnInit) {
      syncVegetationSeason(this.arena, this.season, { subsurfaceCarry: this.subsurfaceCarry, canopyCarry: this.canopyCarry });
    }
    if (config.buildings && config.buildings.length > 0) this.buildingSystem = createBuildingSystem(this.arena, config.buildings);
    if (config.drainage) this.drainage = new UrbanDrainage(config.drainage);
    this.ledger = createEngineMassLedger(this.arena, this.buildingSystem);
    this.compiledBoundaries = compileBoundaries(this.arena.config, config.boundaries ?? [], this.arena.domain.state?.mask);
    if (config.backend) this.initBackend(config.backend, config.boundaries ?? []);
    this.compiledHyetograph = compileHyetograph(config.hyetograph ?? EMPTY_HYETOGRAPH, config.defaultTempC ?? 18);
    this.setGauges(config.gauges ?? []);
  }

  private initBackend(backend: ComputeBackend, boundaries: readonly BoundarySpec[]): void {
    backend.init(this.arena, boundaries);
    backend.attachDepthCarry?.(this.subsurfaceCarry.hCarry, this.subsurfaceCarry.hPrev);
    backend.attachMassLedger?.(this.ledger);
    backend.setSimTimeSec?.(this.simTimeSec);
  }

  getSimTimeSec(): number { return this.simTimeSec; }
  getSeason(): Season { return this.season; }
  getWeatherState(): { readonly rainMmPerHr: number; readonly airTempC: number; readonly snowRefElevationM: number } {
    return {
      rainMmPerHr: this.lastRainMmPerHr,
      airTempC: sampleHyetograph(this.compiledHyetograph, this.simTimeSec).tempC,
      snowRefElevationM: this.cfg.snowParams?.refElevationM ?? 0,
    };
  }
  getGaugeStats(): readonly GaugeHydrographStats[] { return this.gaugeStats; }
  getBuildings(): readonly BuildingState[] { return this.buildingSystem?.buildings ?? []; }
  getDepthCarry(): { readonly hCarry: Float32Array; readonly hPrev: Float32Array } {
    return { hCarry: this.subsurfaceCarry.hCarry, hPrev: this.subsurfaceCarry.hPrev };
  }

  /** Transactionally replaces all buildings (validates before mutating existing state). */
  setBuildings(specs: readonly BuildingSpec[]): void {
    if (specs.length > 0) {
      validateBuildingSpecs(this.arena, specs, { ignoreExistingArenaBuildings: true });
    }
    if (this.buildingSystem) clearBuildingSystem(this.arena, this.buildingSystem);
    this.buildingSystem = specs.length > 0 ? createBuildingSystem(this.arena, specs) : null;
    this.drainage?.markCellsDirty();
  }

  /** Incrementally adds one building without disturbing existing buildings or cellar volumes (P0-1/P0-2). */
  addBuilding(spec: BuildingSpec): BuildingState {
    if (!this.buildingSystem) this.buildingSystem = createBuildingSystem(this.arena, []);
    const state = addBuildingToSystem(this.arena, this.buildingSystem, spec);
    this.drainage?.markCellsDirty();
    if (state.initialCellarVolumeM3 > 0) this.resetMassLedger();
    else reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    return state;
  }

  /** Incrementally removes one building, conservatively releasing its cellar water into surface h. */
  removeBuilding(buildingId: number): boolean {
    if (!this.buildingSystem) return false;
    const res = removeBuildingFromSystem(this.arena, this.buildingSystem, buildingId, {
      hCarry: this.subsurfaceCarry.hCarry, hPrev: this.subsurfaceCarry.hPrev,
    });
    if (!res.removed) return false;
    this.drainage?.markCellsDirty();
    this.cumCellarReleaseM3 += res.releasedCellarM3;
    reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    return true;
  }

  /** Urban sewer capacity [mm/h] over sealed town cells and roofs; 0 switches it off (Session 28.1). */
  setDrainageCapacity(capacityMmPerHr: number): void {
    if (this.drainage) this.drainage.setCapacityMmPerHr(capacityMmPerHr);
    else if (capacityMmPerHr > 0) this.drainage = new UrbanDrainage({ capacityMmPerHr });
  }
  /** Call after land-cover edits so the sewer collects its connected cells again. */
  markDrainageCellsDirty(): void { this.drainage?.markCellsDirty(); }
  getDrainageState(): { readonly capacityMmPerHr: number; readonly connectedCells: number; readonly cumDrainedM3: number } {
    const d = this.drainage;
    return d ? { capacityMmPerHr: d.getCapacityMmPerHr(), connectedCells: d.getConnectedCellCount(this.arena), cumDrainedM3: d.getCumDrainedM3() }
      : { capacityMmPerHr: 0, connectedCells: 0, cumDrainedM3: 0 };
  }

  setHyetograph(hyetograph: StormHyetograph): void {
    this.compiledHyetograph = compileHyetograph(hyetograph, this.cfg.defaultTempC ?? 18);
    this.lastRainMmPerHr = sampleHyetograph(this.compiledHyetograph, this.simTimeSec).intensityMmPerHr;
  }
  resetGaugeStats(): void { this.gaugeStats = this.compiledGauges.map((g) => createGaugeHydrographStats(g.id)); }

  setBoundaries(boundaries: readonly BoundarySpec[]): void {
    this.compiledBoundaries = compileBoundaries(this.arena.config, boundaries, this.arena.domain.state?.mask);
    if (this.cfg.backend) this.initBackend(this.cfg.backend, boundaries);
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
    resetSnowCarryState(this.snowCarry, this.arena);
    this.ledger = createEngineMassLedger(this.arena, this.buildingSystem);
    this.cfg.backend?.attachMassLedger?.(this.ledger);
  }

  private flushSubsurface(): void {
    if (this.subAccumSec <= 0) return;
    if (this.cfg.enableSubsurface ?? true) {
      const res = runSubsurfaceFlush(
        this.arena, this.subAccumSec, this.subsurfaceCarry, this.cfg.infiltrationParams, this.cfg.percolationParams,
      );
      this.cumInfiltrationM3 += res.infiltratedM3; this.cumExfiltrationM3 += res.exfiltratedM3;
    }
    this.subAccumSec = 0;
  }

  private flushSlowProcesses(): void {
    if (this.slowAccumSec <= 0) return;
    const meanTempC = this.slowTempWeightedSum / this.slowAccumSec;
    this.cumExfiltrationM3 += runSlowFlush(
      this.arena, this.slowAccumSec, meanTempC, this.season,
      (this.cfg.enableSubsurface ?? true) && (this.cfg.enableLateralFlow ?? true), this.cfg.enableEt ?? true,
      this.ledger, this.subsurfaceCarry, this.canopyCarry, this.lateralWorkspace,
      this.cfg.lateralFlowParams, this.cfg.etParams, this.cfg.snowParams, this.cfg.backend?.getHydroKernels?.(),
    );
    this.slowAccumSec = 0; this.slowTempWeightedSum = 0;
  }

  private runStepInternal(dtMaxSec: number, reconcileNow: boolean): SimStepResult {
    if (!Number.isFinite(dtMaxSec) || dtMaxSec <= 0) throw new RangeError(`dtMaxSec must be > 0, got ${dtMaxSec}.`);
    const t0 = this.simTimeSec;
    const enableSnow = this.cfg.enableSnow ?? true;
    const plan = planStepWindow({
      arena: this.arena, boundaries: this.compiledBoundaries, hyetograph: this.compiledHyetograph, t0, dtMaxSec,
      dtSweMaxSec: this.cfg.dtSweMaxSec ?? 1, dryFastForwardDtSec: this.cfg.dryFastForwardDtSec ?? 300,
      forceAllTiles: this.cfg.sweOptions?.forceAllTiles, enableSnow, snowParams: this.cfg.snowParams,
      wetScanner: this.cfg.backend?.getWetTileScanner?.(),
    });

    let dtUsed = plan.dtCap; let maxVel = 0; let outflowM3 = 0; let terrainChanged = false;
    if (!plan.dryFastForward) {
      if (this.cfg.backend) {
        this.cfg.backend.markTilesPrebuilt?.();
        const res = this.cfg.backend.stepSwe(this.arena, plan.dtCap);
        dtUsed = res.dtUsed; maxVel = res.maxVel;
        outflowM3 = res.outflowM3 ?? this.cfg.backend.getLastStepDetails?.().outflowM3 ?? 0;
      } else {
        const res = stepSwe(this.arena, this.compiledBoundaries, plan.dtCap, {
          simTimeSec: t0, cfl: this.cfg.sweOptions?.cfl, dtMin: this.cfg.sweOptions?.dtMin,
          forceAllTiles: this.cfg.sweOptions?.forceAllTiles, ledger: this.ledger, fluxOut: this.fluxOut,
          hCarry: this.subsurfaceCarry.hCarry, hPrev: this.subsurfaceCarry.hPrev, skipTileRebuild: true,
        });
        dtUsed = res.dtUsed; maxVel = res.maxVel; outflowM3 = res.outflowM3;
      }
      this.drainage?.step(this.arena, dtUsed, this.subsurfaceCarry, this.ledger); // roofs drain before gutter routing
      if (this.buildingSystem && (this.cfg.enableBuildings ?? true)) {
        const bRes = stepBuildings(this.arena, this.buildingSystem, dtUsed, {
          simTimeSec: t0 + dtUsed, hCarry: this.subsurfaceCarry.hCarry, hPrev: this.subsurfaceCarry.hPrev,
        });
        this.cumCellarSeepageM3 += bRes.seepedVolumeM3; this.cumCellarReleaseM3 += bRes.releasedVolumeM3;
        if (bRes.terrainChanged) terrainChanged = true;
      }
    } else {
      this.cfg.backend?.setSimTimeSec?.(t0 + dtUsed);
    }

    const integral = integrateHyetographInterval(this.compiledHyetograph, t0, t0 + dtUsed);
    const rainRes = applyRainfallInterval({
      arena: this.arena, rainDepthM: integral.rainDepthM, meanRainRateMs: integral.meanRainRateMs, dtUsed,
      meanTempC: integral.meanTempC, enableVegetation: this.cfg.enableVegetation ?? true, enableSnow,
      snowParams: this.cfg.snowParams, ledger: this.ledger, subsurfaceCarry: this.subsurfaceCarry,
      canopyCarry: this.canopyCarry, snowCarry: this.snowCarry, hydroKernels: this.cfg.backend?.getHydroKernels?.(),
    });
    this.cumInterceptionM3 += rainRes.interceptedM3; this.cumThroughfallM3 += rainRes.throughfallM3;
    this.cumSnowfallM3 += rainRes.snowfallM3; this.cumSnowmeltM3 += rainRes.snowmeltM3;

    this.subAccumSec += dtUsed; this.slowAccumSec += dtUsed; this.slowTempWeightedSum += integral.meanTempC * dtUsed;
    if (this.subAccumSec >= (this.cfg.dtSubSec ?? 2) - 1e-9) this.flushSubsurface();
    if (this.slowAccumSec >= (this.cfg.dtSlowSec ?? 20) - 1e-9) this.flushSlowProcesses();

    this.simTimeSec = t0 + dtUsed; this.lastDtSweSec = dtUsed;
    this.lastRainMmPerHr = integral.meanIntensityMmPerHr;
    this.lastOutflowM3s = dtUsed > 0 ? outflowM3 / dtUsed : 0;
    this.lastGaugeReadings = sampleGauges(this.arena, this.compiledGauges, this.fluxOut);
    for (let i = 0; i < this.lastGaugeReadings.length; i++) {
      updateGaugeHydrographStats(this.gaugeStats[i]!, this.lastGaugeReadings[i]!, this.simTimeSec, plan.dryFastForward ? 0 : dtUsed);
    }
    if (reconcileNow) reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    return {
      dtUsedSec: dtUsed, simTimeSec: this.simTimeSec, maxVel,
      rainMmPerHr: this.lastRainMmPerHr, dryFastForward: plan.dryFastForward, gauges: this.lastGaugeReadings,
      ...(terrainChanged ? { terrainChanged: true } : {}),
    };
  }

  step(dtMaxSec = this.cfg.dtSweMaxSec ?? 1, options?: { readonly reconcileMassBalance?: boolean }): SimStepResult {
    return this.runStepInternal(dtMaxSec, options?.reconcileMassBalance ?? true);
  }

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
    reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    return steps;
  }

  getTelemetry(stepMs = 0): TelemetrySnapshot {
    reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    return {
      simTimeSec: this.simTimeSec, dtSweSec: this.lastDtSweSec, rainMmPerHr: this.lastRainMmPerHr,
      totalOutflowM3s: this.lastOutflowM3s, gauges: this.lastGaugeReadings,
      massBalance: cloneMassBalanceLedger(this.ledger), stepMs,
    };
  }

  getHydroDiagnostics(): SimHydroDiagnostics {
    const storage = reconcileEngineMassBalance(this.ledger, this.arena, this.buildingSystem);
    const collapsedBuildingCount =
      this.buildingSystem?.buildings.filter((b) => b.structuralState === 'collapsed').length ?? 0;
    return {
      simTimeSec: this.simTimeSec, cumInterceptionM3: this.cumInterceptionM3, cumThroughfallM3: this.cumThroughfallM3,
      cumInfiltrationM3: this.cumInfiltrationM3, cumExfiltrationM3: this.cumExfiltrationM3,
      cumCellarSeepageM3: this.cumCellarSeepageM3, cumCellarReleaseM3: this.cumCellarReleaseM3,
      cumSnowfallM3: this.cumSnowfallM3, cumSnowmeltM3: this.cumSnowmeltM3,
      cellarStorageM3: getTotalCellarVolumeM3(this.buildingSystem), collapsedBuildingCount,
      storage, massBalance: cloneMassBalanceLedger(this.ledger),
    };
  }

  dispose(): void { this.cfg.backend?.dispose?.(); }
}
