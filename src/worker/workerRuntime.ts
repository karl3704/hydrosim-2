import { type BoundarySpec } from '../core/engine/computeBackend';
import { SimEngine } from '../core/engine/simEngine';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { CpuTsBackend } from '../core/swe/stepSwe';
import { type DefenceSystem } from '../core/v2/defences';
import { hydrateScenarioToArena, validateScenarioFileV1, type ScenarioFileV1 } from '../io/scenarioCodec';
import { applyEditorBrush } from './brushApplier';
import { buildInitialChannelMask, markCarvedChannelCells } from './channelMaskPacker';
import {
  DOUBLE_BUFFER_SLOTS, FrameBufferPool, collectFrameTransferables, packRenderFrame, type FramePoolStats,
} from './framePacker';
import { type WorkerCommand, type WorkerEvent } from './protocol';
import { V2WorkerState } from './v2WorkerState';

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface WorkerRuntimeHost {
  readonly postEvent: (event: WorkerEvent, transfer: Transferable[]) => void;
  readonly nowMs?: () => number;
  readonly setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  readonly clearIntervalFn?: (handle: TimerHandle) => void;
  readonly tickIntervalMs?: number;
  readonly maxWallMsPerTick?: number;
}

const MIN_SPEED_MULTIPLIER = 0.1;
const MAX_SPEED_MULTIPLIER = 3600;
const DEFAULT_TICK_INTERVAL_MS = 33;
const DEFAULT_MAX_WALL_MS = 28;
const MAX_SIM_BUDGET_PER_TICK_SEC = 180;
const FRAME_EMIT_MIN_INTERVAL_MS = 32;
const HIGH_DUTY_SLICE_MS = 16;

/**
 * Headless Worker controller owning SimEngine, V2WorkerState & Double-Buffered FrameBufferPool.
 * Decoupled from browser globals via WorkerRuntimeHost for 100% Node unit-testability.
 */
export class SimWorkerRuntime {
  private readonly postEvent: (event: WorkerEvent, transfer: Transferable[]) => void;
  private readonly nowMs: () => number;
  private readonly setIntervalFn: ((cb: () => void, ms: number) => TimerHandle) | null;
  private readonly clearIntervalFn: ((handle: TimerHandle) => void) | null;
  private readonly tickIntervalMs: number;
  private readonly maxWallMsPerTick: number;

  private activeScenario: ScenarioFileV1 | null = null;
  private engine: SimEngine | null = null;
  private v2State: V2WorkerState | null = null;
  private pool: FrameBufferPool | null = null;
  private boundaries: BoundarySpec[] = [];
  private gauges: GaugeStationSpec[] = [];
  private channelMaskState: Uint8Array | null = null;
  private loadEpoch = 0;
  private terrainRevision = 0;
  private lastSentTerrainRevision = -1;
  private running = false;
  private speedMultiplier = 1;
  private timerHandle: TimerHandle | null = null;
  private loopTimeoutHandle: TimerHandle | null = null;
  private yieldChannel: MessageChannel | null = null;
  private yieldPending = false;
  private lastLoopWallMs = 0;
  private lastFrameEmitWallMs = 0;
  private pendingSimDebtSec = 0;

  constructor(host: WorkerRuntimeHost) {
    this.postEvent = host.postEvent;
    this.nowMs = host.nowMs ?? (() => performance.now());
    this.setIntervalFn = host.setIntervalFn ?? null;
    this.clearIntervalFn = host.clearIntervalFn ?? null;
    this.tickIntervalMs = host.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.maxWallMsPerTick = host.maxWallMsPerTick ?? DEFAULT_MAX_WALL_MS;
  }

  getLoadEpoch(): number { return this.loadEpoch; }
  getTerrainRevision(): number { return this.terrainRevision; }
  getPoolStats(): FramePoolStats | null { return this.pool ? this.pool.getStats() : null; }
  getDefenceSystem(): DefenceSystem | null { return this.v2State?.defenceSystem ?? null; }
  isRunning(): boolean { return this.running; }

  handleCommand(cmd: WorkerCommand): void {
    try {
      switch (cmd.type) {
        case 'LOAD_SCENARIO': this.loadScenario(cmd.scenario); break;
        case 'RESET_SCENARIO':
          if (!this.activeScenario) throw new Error('No active scenario loaded to reset.');
          this.loadScenario(this.activeScenario); break;
        case 'SET_RUN_STATE': this.setRunState(cmd.running, cmd.speedMultiplier); break;
        case 'STEP_ONCE': this.stepOnce(cmd.dtMaxSec); break;
        case 'SET_SEASON': this.requireEngine().setSeason(cmd.season, true); this.emitFrameOrTelemetry(0, true); break;
        case 'SET_HYETOGRAPH': this.requireEngine().setHyetograph(cmd.hyetograph); this.emitFrameOrTelemetry(0, true); break;
        case 'SET_BUDGET_CAP': this.requireV2().setBudgetCap(cmd.budgetCapEur); this.emitFrameOrTelemetry(0, true); break;
        case 'SET_SNOW_INIT': this.requireV2().setSnowInit(this.requireEngine(), cmd.snowInitMm); this.emitFrameOrTelemetry(0, true); break;
        case 'SET_ROI_CONFIG': this.requireV2().setRoiConfig(cmd.baseline, cmd.returnPeriodMode); this.emitFrameOrTelemetry(0, true); break;
        case 'APPLY_BRUSH': this.handleBrush(cmd.brush); break;
        case 'RETURN_FRAME_BUFFER': this.pool?.release(cmd.buffers); break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postEvent({ type: 'ERROR', loadEpoch: this.loadEpoch, message, commandType: cmd.type }, []);
    }
  }

  private requireEngine(): SimEngine {
    if (!this.engine) throw new Error('No scenario loaded in simulation worker.');
    return this.engine;
  }

  private requireV2(): V2WorkerState {
    if (!this.v2State) throw new Error('No scenario loaded in simulation worker.');
    return this.v2State;
  }

  private loadScenario(raw: ScenarioFileV1): void {
    this.stopTimer();
    this.running = false;
    const scenario = validateScenarioFileV1(raw);
    this.engine?.dispose();

    const { arena } = hydrateScenarioToArena(scenario);
    this.boundaries = [...scenario.boundaries];
    this.gauges = [...scenario.gauges];

    const v2 = new V2WorkerState(arena, scenario);
    const snowRefElev = scenario.v2Data?.snowRefElevationM;
    this.engine = new SimEngine({
      arena,
      boundaries: this.boundaries,
      gauges: this.gauges,
      hyetograph: scenario.hyetograph,
      season: scenario.season,
      buildings: v2.getBuildingSpecs(),
      ...(snowRefElev !== undefined ? { snowParams: { refElevationM: snowRefElev } } : {}),
      backend: new CpuTsBackend(),
      syncVegetationOnInit: false,
    });
    this.activeScenario = scenario;
    this.v2State = v2;
    this.channelMaskState = buildInitialChannelMask(arena, scenario.id);
    this.loadEpoch++;
    this.pool = new FrameBufferPool(arena.config, DOUBLE_BUFFER_SLOTS, this.loadEpoch);
    this.terrainRevision++;
    this.lastSentTerrainRevision = -1;

    const telemetry = this.engine.getTelemetry(0);
    const v2Snap = v2.buildSnapshot(arena, this.engine, { forceDamage: true, nowMs: this.nowMs() });
    this.postEvent(
      { type: 'SCENARIO_LOADED', loadEpoch: this.loadEpoch, scenarioId: scenario.id, grid: arena.config, terrainRevision: this.terrainRevision, telemetry, v2: v2Snap },
      [],
    );
    this.emitFrameOrTelemetry(0, true);
  }

  private setRunState(running: boolean, speedMultiplier: number): void {
    const clampedSpeed = Number.isFinite(speedMultiplier)
      ? Math.max(MIN_SPEED_MULTIPLIER, Math.min(MAX_SPEED_MULTIPLIER, speedMultiplier))
      : 1;
    this.speedMultiplier = clampedSpeed;
    this.running = running && this.engine !== null;
    if (this.running) this.startTimer();
    else this.stopTimer();
    this.postEvent({ type: 'RUN_STATE', loadEpoch: this.loadEpoch, running: this.running, speedMultiplier: this.speedMultiplier }, []);
  }

  private stepOnce(dtMaxSec?: number): void {
    const engine = this.requireEngine();
    const t0 = this.nowMs();
    const res = engine.step(dtMaxSec);
    if (res.terrainChanged) this.terrainRevision++;
    this.v2State?.recordStep(engine.arena, engine, res.dtUsedSec);
    this.emitFrameOrTelemetry(Math.max(0, this.nowMs() - t0), true);
  }

  private handleBrush(brush: Extract<WorkerCommand, { type: 'APPLY_BRUSH' }>['brush']): void {
    const engine = this.requireEngine();
    if (brush.kind === 'place_source') {
      const next = [...this.boundaries, brush.boundary];
      engine.setBoundaries(next);
      this.boundaries = next;
      this.emitFrameOrTelemetry(0);
      return;
    }
    if (brush.kind === 'place_gauge') {
      const next = [...this.gauges, brush.gauge];
      engine.setGauges(next);
      this.gauges = next;
      this.emitFrameOrTelemetry(0);
      return;
    }
    if (brush.kind === 'place_building') {
      this.requireV2().placeBuilding(engine, brush);
      this.terrainRevision++;
      this.emitFrameOrTelemetry(0, true);
      return;
    }
    if (brush.kind === 'remove_building') {
      if (this.requireV2().removeBuilding(engine, brush.buildingId)) this.terrainRevision++;
      this.emitFrameOrTelemetry(0, true);
      return;
    }
    const res = applyEditorBrush(engine, brush, this.v2State?.defenceSystem);
    if (brush.kind === 'carve_river' && this.channelMaskState) {
      markCarvedChannelCells(this.channelMaskState, engine.arena.config.nx, engine.arena.config.ny, brush.centerX, brush.centerY, brush.radiusCells);
    }
    this.v2State?.invalidateDamageCache();
    if (res.massResetNeeded) engine.resetMassLedger();
    if (res.terrainChanged) this.terrainRevision++;
    this.emitFrameOrTelemetry(0, true);
  }

  /** Executes one scheduled simulation tick (public so deterministic tests can drive ticks directly). */
  tick(): void {
    if (!this.running || !this.engine) return;
    const simBudgetSec = Math.min(MAX_SIM_BUDGET_PER_TICK_SEC, (this.tickIntervalMs / 1000) * this.speedMultiplier);
    const wallStart = this.nowMs();
    let elapsedSim = 0;
    while (elapsedSim < simBudgetSec - 1e-9) {
      const res = this.engine.step(simBudgetSec - elapsedSim, { reconcileMassBalance: false });
      if (res.terrainChanged) this.terrainRevision++;
      this.v2State?.recordStep(this.engine.arena, this.engine, res.dtUsedSec);
      elapsedSim += res.dtUsedSec;
      if (res.dtUsedSec <= 0 || this.nowMs() - wallStart >= this.maxWallMsPerTick) break;
    }
    this.emitFrameOrTelemetry(Math.max(0, this.nowMs() - wallStart), false);
  }

  /** High-duty-cycle cooperative Worker slice: runs continuously with 16 ms command yields & 30 Hz frames. */
  private runLoopSlice(): void {
    this.loopTimeoutHandle = null;
    if (!this.running || !this.engine) return;
    const now = this.nowMs();
    const wallDeltaSec = Math.max(0.001, Math.min(0.25, (now - this.lastLoopWallMs) / 1000));
    this.lastLoopWallMs = now;
    const maxDebt = Math.min(MAX_SIM_BUDGET_PER_TICK_SEC, Math.max(0.5, 0.25 * this.speedMultiplier));
    this.pendingSimDebtSec = Math.min(maxDebt, this.pendingSimDebtSec + wallDeltaSec * this.speedMultiplier);

    const sliceStart = now;
    let stepsRun = 0;
    let elapsedSim = 0;
    while (this.pendingSimDebtSec > 1e-6) {
      const res = this.engine.step(this.pendingSimDebtSec, { reconcileMassBalance: false });
      if (res.terrainChanged) this.terrainRevision++;
      this.v2State?.recordStep(this.engine.arena, this.engine, res.dtUsedSec);
      elapsedSim += res.dtUsedSec;
      this.pendingSimDebtSec = Math.max(0, this.pendingSimDebtSec - res.dtUsedSec);
      stepsRun++;
      if (res.dtUsedSec <= 0 || this.nowMs() - sliceStart >= HIGH_DUTY_SLICE_MS) break;
    }

    const sliceEnd = this.nowMs();
    const sliceWallMs = Math.max(0, sliceEnd - sliceStart);
    if (sliceEnd - this.lastFrameEmitWallMs >= FRAME_EMIT_MIN_INTERVAL_MS) {
      this.lastFrameEmitWallMs = sliceEnd;
      const meanStepMs = stepsRun > 0 ? sliceWallMs / stepsRun : sliceWallMs;
      this.emitFrameOrTelemetry(meanStepMs, false);
    }

    if (!this.running) return;
    const hitBudget = this.pendingSimDebtSec > 1e-4 && elapsedSim > 0;
    if (hitBudget && typeof MessageChannel !== 'undefined') {
      if (!this.yieldChannel) {
        this.yieldChannel = new MessageChannel();
        this.yieldChannel.port1.onmessage = () => {
          this.yieldPending = false;
          this.runLoopSlice();
        };
      }
      if (!this.yieldPending) {
        this.yieldPending = true;
        this.yieldChannel.port2.postMessage(null);
      }
      return;
    }
    const nextDelayMs = hitBudget ? 0 : Math.min(16, Math.max(2, Math.floor(1000 / Math.max(30, this.speedMultiplier * 4))));
    this.loopTimeoutHandle = setTimeout(() => this.runLoopSlice(), nextDelayMs);
  }

  private emitFrameOrTelemetry(stepMs: number, forceDamage = false): void {
    if (!this.engine || !this.pool) return;
    const telemetry = this.engine.getTelemetry(stepMs);
    const v2 = this.v2State?.buildSnapshot(this.engine.arena, this.engine, { forceDamage, nowMs: this.nowMs() });
    const slot = this.pool.acquire();
    if (!slot) {
      this.postEvent({ type: 'TELEMETRY', loadEpoch: this.loadEpoch, telemetry, v2 }, []);
      return;
    }
    const includeTerrain = this.terrainRevision !== this.lastSentTerrainRevision;
    const frame = packRenderFrame(this.engine.arena, slot, {
      loadEpoch: this.loadEpoch, simTimeSec: this.engine.getSimTimeSec(),
      terrainRevision: this.terrainRevision, includeTerrain,
      channelMask: this.channelMaskState, scenarioId: this.activeScenario?.id,
      ...this.engine.getWeatherState(),
    });
    if (includeTerrain) this.lastSentTerrainRevision = this.terrainRevision;
    const transfer = collectFrameTransferables(frame);
    this.postEvent({ type: 'FRAME', loadEpoch: this.loadEpoch, frame, telemetry, v2 }, transfer);
  }

  private startTimer(): void {
    if (this.setIntervalFn) {
      if (this.timerHandle === null) this.timerHandle = this.setIntervalFn(() => this.tick(), this.tickIntervalMs);
      return;
    }
    if (this.loopTimeoutHandle === null) {
      const now = this.nowMs();
      this.lastLoopWallMs = now;
      this.lastFrameEmitWallMs = now - FRAME_EMIT_MIN_INTERVAL_MS;
      this.pendingSimDebtSec = 0;
      this.loopTimeoutHandle = setTimeout(() => this.runLoopSlice(), 0);
    }
  }

  private stopTimer(): void {
    if (this.timerHandle !== null) {
      if (this.clearIntervalFn) this.clearIntervalFn(this.timerHandle);
      else clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
    if (this.loopTimeoutHandle !== null) {
      clearTimeout(this.loopTimeoutHandle);
      this.loopTimeoutHandle = null;
    }
    if (this.yieldChannel) {
      this.yieldChannel.port1.onmessage = null;
      this.yieldChannel.port1.close();
      this.yieldChannel.port2.close();
      this.yieldChannel = null;
    }
    this.yieldPending = false;
    this.pendingSimDebtSec = 0;
  }

  dispose(): void {
    this.stopTimer();
    this.running = false;
    this.engine?.dispose();
    this.engine = null; this.v2State = null; this.pool = null; this.activeScenario = null; this.channelMaskState = null;
  }
}
