import { type BoundarySpec } from '../core/engine/computeBackend';
import { SimEngine } from '../core/engine/simEngine';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type DefenceSystem } from '../core/v2/defences';
import { hydrateScenarioToArena, validateScenarioFileV1, type ScenarioFileV1 } from '../io/scenarioCodec';
import { buildInitialChannelMask } from './channelMaskPacker';
import {
  isComputeBackendPreference, selectComputeBackend, type ComputeBackendPreference, type ComputeEngineInfo,
} from './computeBackendSelect';
import {
  DOUBLE_BUFFER_SLOTS, FrameBufferPool, collectFrameTransferables, packRenderFrame, type FramePoolStats,
} from './framePacker';
import { InspectionWorkerState } from './inspectionState';
import { type WorkerCommand, type WorkerEvent } from './protocol';
import { type SimPaceSnapshot } from './protocolFrame';
import { WorkerStepLoop, type TimerHandle } from './stepLoop';
import { V2WorkerState } from './v2WorkerState';
import { routeWorkerCommand, type WorkerCommandRouterHost } from './workerCommandRouter';

export type { TimerHandle } from './stepLoop';

export interface WorkerRuntimeHost {
  readonly postEvent: (event: WorkerEvent, transfer: Transferable[]) => void;
  readonly nowMs?: () => number;
  readonly setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  readonly clearIntervalFn?: (handle: TimerHandle) => void;
  readonly tickIntervalMs?: number;
  readonly maxWallMsPerTick?: number;
}

/**
 * Headless Worker controller owning SimEngine, V2WorkerState, InspectionWorkerState & FrameBufferPool.
 * Decoupled from browser globals via WorkerRuntimeHost for 100% Node unit-testability.
 */
export class SimWorkerRuntime {
  private readonly postEvent: (event: WorkerEvent, transfer: Transferable[]) => void;
  private readonly nowMs: () => number;
  private readonly loop: WorkerStepLoop;
  private readonly inspection = new InspectionWorkerState();
  private readonly routerHost: WorkerCommandRouterHost;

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
  private computePreference: ComputeBackendPreference = 'auto';
  private computeEngine: ComputeEngineInfo | null = null;

  constructor(host: WorkerRuntimeHost) {
    this.postEvent = host.postEvent;
    this.nowMs = host.nowMs ?? (() => performance.now());
    this.loop = new WorkerStepLoop({
      nowMs: this.nowMs,
      canStep: () => this.engine !== null,
      stepPhysics: (dtMaxSec) => this.stepPhysics(dtMaxSec),
      emit: (stepMs) => this.emitFrameOrTelemetry(stepMs, false),
      ...(host.setIntervalFn ? { setIntervalFn: host.setIntervalFn } : {}),
      ...(host.clearIntervalFn ? { clearIntervalFn: host.clearIntervalFn } : {}),
      ...(host.tickIntervalMs !== undefined ? { tickIntervalMs: host.tickIntervalMs } : {}),
      ...(host.maxWallMsPerTick !== undefined ? { maxWallMsPerTick: host.maxWallMsPerTick } : {}),
    });
    this.routerHost = {
      inspection: this.inspection,
      getActiveScenario: () => this.activeScenario,
      getEngine: () => this.engine,
      requireEngine: () => this.requireEngine(),
      requireV2: () => this.requireV2(),
      getPool: () => this.pool,
      getBoundaries: () => this.boundaries,
      setBoundaries: (next) => { this.boundaries = next; },
      getGauges: () => this.gauges,
      setGauges: (next) => { this.gauges = next; },
      getChannelMask: () => this.channelMaskState,
      incrementTerrainRevision: () => { this.terrainRevision++; },
      loadScenario: (raw, isReset) => this.loadScenario(raw, isReset),
      setComputePreference: (pref) => {
        if (!isComputeBackendPreference(pref)) throw new RangeError(`Unknown compute backend preference: ${String(pref)}`);
        this.computePreference = pref;
      },
      setRunState: (running, speed) => this.setRunState(running, speed),
      stepOnce: (dtMaxSec) => this.stepOnce(dtMaxSec),
      emitFrameOrTelemetry: (stepMs, force) => this.emitFrameOrTelemetry(stepMs, force),
      emitInspectionImmediate: () => this.emitInspectionImmediate(),
    };
  }

  getLoadEpoch(): number { return this.loadEpoch; }
  getTerrainRevision(): number { return this.terrainRevision; }
  getPoolStats(): FramePoolStats | null { return this.pool ? this.pool.getStats() : null; }
  getDefenceSystem(): DefenceSystem | null { return this.v2State?.defenceSystem ?? null; }
  isRunning(): boolean { return this.loop.isRunning(); }
  getPace(): SimPaceSnapshot { return this.loop.getPace(); }
  getFrameIntervalMs(): number { return this.loop.getFrameIntervalMs(); }
  getPendingSimDebtSec(): number { return this.loop.getPendingSimDebtSec(); }
  getComputeEngine(): ComputeEngineInfo | null { return this.computeEngine; }

  handleCommand(cmd: WorkerCommand): void {
    try {
      routeWorkerCommand(this.routerHost, cmd);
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

  private loadScenario(raw: ScenarioFileV1, isReset: boolean): void {
    this.loop.halt();
    const scenario = validateScenarioFileV1(raw);
    const sameId = this.activeScenario?.id === scenario.id;
    this.engine?.dispose();

    const compute = selectComputeBackend(scenario.grid, this.computePreference);
    const { arena } = hydrateScenarioToArena(scenario, compute.allocator ? { allocator: compute.allocator } : {});
    this.boundaries = [...scenario.boundaries];
    this.gauges = [...scenario.gauges];

    const v2 = new V2WorkerState(arena, scenario);
    const snowRefElev = scenario.v2Data?.snowRefElevationM;
    const drainageMmPerHr = scenario.v2Data?.drainage?.capacityMmPerHr ?? 0;
    this.engine = new SimEngine({
      arena, boundaries: this.boundaries, gauges: this.gauges,
      hyetograph: scenario.hyetograph, season: scenario.season,
      buildings: v2.getBuildingSpecs(),
      ...(snowRefElev !== undefined ? { snowParams: { refElevationM: snowRefElev } } : {}),
      ...(drainageMmPerHr > 0 ? { drainage: { capacityMmPerHr: drainageMmPerHr } } : {}),
      backend: compute.backend, syncVegetationOnInit: false,
    });
    this.activeScenario = scenario;
    this.computeEngine = compute.info;
    this.v2State = v2;
    this.channelMaskState = buildInitialChannelMask(arena, scenario.id);
    this.inspection.resetForScenario(!isReset && !sameId);
    this.loadEpoch++;
    this.pool = new FrameBufferPool(arena.config, DOUBLE_BUFFER_SLOTS, this.loadEpoch);
    this.terrainRevision++;
    this.lastSentTerrainRevision = -1;

    const telemetry = this.engine.getTelemetry(0);
    const v2Snap = v2.buildSnapshot(arena, this.engine, { forceDamage: true, nowMs: this.nowMs(), fullBuildings: true });
    this.postEvent(
      { type: 'SCENARIO_LOADED', loadEpoch: this.loadEpoch, scenarioId: scenario.id, grid: arena.config, terrainRevision: this.terrainRevision, telemetry, v2: v2Snap,
        computeEngine: compute.info },
      [],
    );
    this.emitFrameOrTelemetry(0, true);
  }

  private setRunState(running: boolean, speedMultiplier: number): void {
    const res = this.loop.setRunState(running, speedMultiplier);
    this.postEvent({ type: 'RUN_STATE', loadEpoch: this.loadEpoch, running: res.running, speedMultiplier: res.speed }, []);
  }

  private stepOnce(dtMaxSec?: number): void {
    const engine = this.requireEngine();
    const t0 = this.nowMs();
    const res = engine.step(dtMaxSec);
    if (res.terrainChanged) this.terrainRevision++;
    this.v2State?.recordStep(engine.arena, engine, res.dtUsedSec);
    this.emitFrameOrTelemetry(Math.max(0, this.nowMs() - t0), true);
  }

  /** One coupled playback step (mass-balance reconciliation deferred to telemetry emission). */
  private stepPhysics(dtMaxSec: number): number {
    const engine = this.requireEngine();
    const res = engine.step(dtMaxSec, { reconcileMassBalance: false });
    if (res.terrainChanged) this.terrainRevision++;
    this.v2State?.recordStep(engine.arena, engine, res.dtUsedSec);
    return res.dtUsedSec;
  }

  /** Executes one scheduled simulation tick (public so deterministic tests can drive ticks directly). */
  tick(): void { this.loop.tick(); }

  private emitInspectionImmediate(): void {
    if (!this.engine) return;
    const now = this.nowMs();
    const telemetry = this.engine.getTelemetry(0);
    const v2 = this.v2State?.buildSnapshot(this.engine.arena, this.engine, { forceDamage: false, nowMs: now });
    const inspection = this.inspection.getInspectRect()
      ? (this.inspection.maybeComputeInspection(this.engine.arena, now, true) ?? null)
      : null;
    this.postEvent({ type: 'TELEMETRY', loadEpoch: this.loadEpoch, telemetry, v2, inspection }, []);
  }

  private emitFrameOrTelemetry(stepMs: number, forceUpdates = false): void {
    if (!this.engine || !this.pool) return;
    const now = this.nowMs();
    const telemetry = this.engine.getTelemetry(stepMs);
    const v2 = this.v2State?.buildSnapshot(this.engine.arena, this.engine, { forceDamage: forceUpdates, nowMs: now });
    const inspection = this.inspection.maybeComputeInspection(this.engine.arena, now, forceUpdates);
    const pace = this.loop.isRunning() ? { pace: this.loop.getPace() } : {};
    const slot = this.pool.acquire();
    if (!slot) {
      this.postEvent(
        { type: 'TELEMETRY', loadEpoch: this.loadEpoch, telemetry, v2, ...(inspection ? { inspection } : {}), ...pace },
        [],
      );
      return;
    }
    const includeTerrain = this.terrainRevision !== this.lastSentTerrainRevision;
    const overlayKind = this.inspection.getActiveOverlayKind();
    const overlayBuffer = overlayKind ? this.pool.acquireOverlay() : null;
    const bedrockDepthM = this.inspection.takeOneShotBedrockDepth(this.engine.arena, this.terrainRevision);
    const frame = packRenderFrame(this.engine.arena, slot, {
      loadEpoch: this.loadEpoch, simTimeSec: this.engine.getSimTimeSec(),
      terrainRevision: this.terrainRevision, includeTerrain,
      channelMask: this.channelMaskState, scenarioId: this.activeScenario?.id,
      overlayKind, overlayBuffer,
      fillOverlay: overlayKind ? (out) => this.inspection.fillOverlayScalar(this.engine!.arena, overlayKind, out) : undefined,
      bedrockDepthM,
      ...this.engine.getWeatherState(),
    });
    if (includeTerrain) this.lastSentTerrainRevision = this.terrainRevision;
    const transfer = collectFrameTransferables(frame);
    this.postEvent(
      { type: 'FRAME', loadEpoch: this.loadEpoch, frame, telemetry, v2, ...(inspection ? { inspection } : {}), ...pace },
      transfer,
    );
  }

  dispose(): void {
    this.loop.halt();
    this.engine?.dispose();
    this.engine = null; this.v2State = null; this.pool = null; this.activeScenario = null; this.channelMaskState = null;
  }
}
