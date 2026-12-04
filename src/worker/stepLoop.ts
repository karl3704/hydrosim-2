import { PaceMeter } from './paceMeter';
import { type SimPaceSnapshot } from './protocolFrame';

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface StepLoopHost {
  readonly nowMs: () => number;
  /** True while a scenario/engine is loaded. */
  readonly canStep: () => boolean;
  /** Runs ONE coupled physics step (SWE + due subsurface/slow flushes); returns the dt used [s]. */
  readonly stepPhysics: (dtMaxSec: number) => number;
  /** Packs & posts one frame (or telemetry-only when both ping-pong buffers are in flight). */
  readonly emit: (stepMs: number) => void;
  /** Deterministic interval mode (Node tests): when given, ticks are driven by this timer. */
  readonly setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  readonly clearIntervalFn?: (handle: TimerHandle) => void;
  readonly tickIntervalMs?: number;
  readonly maxWallMsPerTick?: number;
}

export const MIN_SPEED_MULTIPLIER = 0.1;
export const MAX_SPEED_MULTIPLIER = 3600;
const DEFAULT_TICK_INTERVAL_MS = 33;
const DEFAULT_MAX_WALL_MS = 28;
const MAX_SIM_DEBT_SEC = 180;
/** Frame cadence while the Worker keeps up (~30 Hz). */
export const FRAME_EMIT_INTERVAL_MS = 32;
/** Frame cadence while compute-limited (~20 Hz): frees Worker time for physics steps. */
export const LIMITED_FRAME_EMIT_INTERVAL_MS = 50;
/** Max wall time of one cooperative compute slice before yielding to incoming commands. */
const HIGH_DUTY_SLICE_MS = 16;

export function clampSpeedMultiplier(speed: number): number {
  return Number.isFinite(speed) ? Math.max(MIN_SPEED_MULTIPLIER, Math.min(MAX_SPEED_MULTIPLIER, speed)) : 1;
}

/** Simulated-time backlog the loop may carry; bounded so a slow device never "catches up" in bursts. */
export function maxSimDebtSec(speed: number): number {
  return Math.min(MAX_SIM_DEBT_SEC, Math.max(0.5, 0.25 * speed));
}

/**
 * Worker real-time step loop, decoupled from requestAnimationFrame: runs as many physics steps as fit
 * into ~16 ms slices (several SWE/subsurface steps per transferred frame), emits frames at 30 Hz
 * (20 Hz when compute-limited), yields via MessageChannel for command responsiveness, and reports
 * the honest achieved speed through a PaceMeter. Physics numerics are untouched.
 */
export class WorkerStepLoop {
  private readonly host: StepLoopHost;
  private readonly tickIntervalMs: number;
  private readonly maxWallMsPerTick: number;
  private readonly pace = new PaceMeter();
  private running = false;
  private speed = 1;
  private intervalHandle: TimerHandle | null = null;
  private timeoutHandle: TimerHandle | null = null;
  private yieldChannel: MessageChannel | null = null;
  private yieldPending = false;
  private lastLoopWallMs = 0;
  private lastFrameEmitWallMs = 0;
  private pendingSimDebtSec = 0;

  constructor(host: StepLoopHost) {
    this.host = host;
    this.tickIntervalMs = host.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.maxWallMsPerTick = host.maxWallMsPerTick ?? DEFAULT_MAX_WALL_MS;
  }

  isRunning(): boolean { return this.running; }
  getSpeed(): number { return this.speed; }
  getPendingSimDebtSec(): number { return this.pendingSimDebtSec; }
  getPace(): SimPaceSnapshot { return this.pace.snapshot(); }

  /** Frame cadence currently in use [ms]. */
  getFrameIntervalMs(): number {
    return this.pace.isComputeLimited() ? LIMITED_FRAME_EMIT_INTERVAL_MS : FRAME_EMIT_INTERVAL_MS;
  }

  /** Applies play/pause + speed; returns the effective (clamped) running flag and speed. */
  setRunState(running: boolean, speed: number): { running: boolean; speed: number } {
    const nextSpeed = clampSpeedMultiplier(speed);
    const speedChanged = nextSpeed !== this.speed;
    this.speed = nextSpeed;
    this.running = running && this.host.canStep();
    if (this.running) {
      if (speedChanged) {
        // Never carry a backlog accumulated at a higher speed into a lower one.
        this.pendingSimDebtSec = Math.min(this.pendingSimDebtSec, maxSimDebtSec(nextSpeed));
        this.pace.reset(this.host.nowMs(), nextSpeed);
      }
      this.start();
    } else {
      this.stop();
    }
    return { running: this.running, speed: this.speed };
  }

  /** Stops scheduling (load/reset/dispose). */
  halt(): void {
    this.running = false;
    this.stop();
  }

  /** Executes one interval-driven tick (public so deterministic Node tests can drive ticks directly). */
  tick(): void {
    if (!this.running || !this.host.canStep()) return;
    const simBudgetSec = Math.min(MAX_SIM_DEBT_SEC, (this.tickIntervalMs / 1000) * this.speed);
    const wallStart = this.host.nowMs();
    let elapsedSim = 0;
    while (elapsedSim < simBudgetSec - 1e-9) {
      const dtUsed = this.host.stepPhysics(simBudgetSec - elapsedSim);
      elapsedSim += dtUsed;
      if (dtUsed <= 0 || this.host.nowMs() - wallStart >= this.maxWallMsPerTick) break;
    }
    this.host.emit(Math.max(0, this.host.nowMs() - wallStart));
    const end = this.host.nowMs();
    this.pace.record(end, elapsedSim, end - wallStart);
  }

  private runSlice(): void {
    this.timeoutHandle = null;
    if (!this.running || !this.host.canStep()) return;
    const sliceStart = this.host.nowMs();
    const wallDeltaSec = Math.max(0.001, Math.min(0.25, (sliceStart - this.lastLoopWallMs) / 1000));
    this.lastLoopWallMs = sliceStart;
    this.pendingSimDebtSec = Math.min(maxSimDebtSec(this.speed), this.pendingSimDebtSec + wallDeltaSec * this.speed);

    let stepsRun = 0;
    let elapsedSim = 0;
    while (this.pendingSimDebtSec > 1e-6) {
      const dtUsed = this.host.stepPhysics(this.pendingSimDebtSec);
      elapsedSim += dtUsed;
      this.pendingSimDebtSec = Math.max(0, this.pendingSimDebtSec - dtUsed);
      stepsRun++;
      if (dtUsed <= 0 || this.host.nowMs() - sliceStart >= HIGH_DUTY_SLICE_MS) break;
    }

    const sliceEnd = this.host.nowMs();
    if (sliceEnd - this.lastFrameEmitWallMs >= this.getFrameIntervalMs()) {
      this.lastFrameEmitWallMs = sliceEnd;
      const sliceWallMs = Math.max(0, sliceEnd - sliceStart);
      this.host.emit(stepsRun > 0 ? sliceWallMs / stepsRun : sliceWallMs);
    }
    const busyEnd = this.host.nowMs();
    this.pace.record(busyEnd, elapsedSim, busyEnd - sliceStart);

    if (!this.running) return;
    const hitBudget = this.pendingSimDebtSec > 1e-4 && elapsedSim > 0;
    if (hitBudget && typeof MessageChannel !== 'undefined') {
      if (!this.yieldChannel) {
        this.yieldChannel = new MessageChannel();
        this.yieldChannel.port1.onmessage = () => { this.yieldPending = false; this.runSlice(); };
      }
      if (!this.yieldPending) { this.yieldPending = true; this.yieldChannel.port2.postMessage(null); }
      return;
    }
    const nextDelayMs = hitBudget ? 0 : Math.min(16, Math.max(2, Math.floor(1000 / Math.max(30, this.speed * 4))));
    this.timeoutHandle = setTimeout(() => this.runSlice(), nextDelayMs);
  }

  private start(): void {
    if (this.host.setIntervalFn) {
      if (this.intervalHandle === null) {
        this.pace.reset(this.host.nowMs(), this.speed);
        this.intervalHandle = this.host.setIntervalFn(() => this.tick(), this.tickIntervalMs);
      }
      return;
    }
    if (this.timeoutHandle === null && !this.yieldPending) {
      const now = this.host.nowMs();
      this.lastLoopWallMs = now;
      this.lastFrameEmitWallMs = now - FRAME_EMIT_INTERVAL_MS;
      this.pendingSimDebtSec = 0;
      this.pace.reset(now, this.speed);
      this.timeoutHandle = setTimeout(() => this.runSlice(), 0);
    }
  }

  private stop(): void {
    if (this.intervalHandle !== null) {
      if (this.host.clearIntervalFn) this.host.clearIntervalFn(this.intervalHandle);
      else clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.timeoutHandle !== null) { clearTimeout(this.timeoutHandle); this.timeoutHandle = null; }
    if (this.yieldChannel) {
      this.yieldChannel.port1.onmessage = null;
      this.yieldChannel.port1.close(); this.yieldChannel.port2.close();
      this.yieldChannel = null;
    }
    this.yieldPending = false;
    this.pendingSimDebtSec = 0;
  }
}
