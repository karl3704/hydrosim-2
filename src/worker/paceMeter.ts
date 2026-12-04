import { type SimPaceSnapshot } from './protocolFrame';

/** Length of one pacing measurement window [ms]. */
export const PACE_WINDOW_MS = 1000;
/** Smoothing weight of the newest window in the achieved-speed EMA. */
const PACE_EMA_NEW_WEIGHT = 0.4;
/** Enter "compute-limited" below this share of the target speed (with a saturated Worker). */
const LIMIT_ENTER_RATIO = 0.85;
/** Leave "compute-limited" once the target is (almost) reached again. */
const LIMIT_EXIT_RATIO = 0.95;
/** Worker busy share at which the device counts as saturated. */
const BUSY_ENTER_FRACTION = 0.8;
/** Busy share below which the Worker clearly has headroom again. */
const BUSY_EXIT_FRACTION = 0.6;

/**
 * Measures the honest real-time factor the Worker reaches (simulated s per wall-clock s) and its busy
 * share over ~1 s windows. Pure bookkeeping: never touches physics state, testable in Node.
 */
export class PaceMeter {
  private targetSpeed: number;
  private windowStartMs: number | null = null;
  private windowSimSec = 0;
  private windowBusyMs = 0;
  private achievedSpeed: number | null = null;
  private busyFraction = 0;
  private computeLimited = false;

  constructor(targetSpeed = 1) {
    this.targetSpeed = targetSpeed;
  }

  /** Starts a fresh measurement (play, speed change, scenario load). */
  reset(nowMs: number | null, targetSpeed: number = this.targetSpeed): void {
    this.targetSpeed = targetSpeed;
    this.windowStartMs = nowMs;
    this.windowSimSec = 0;
    this.windowBusyMs = 0;
    this.achievedSpeed = null;
    this.busyFraction = 0;
    this.computeLimited = false;
  }

  /** Records simulated seconds advanced and wall-clock ms spent computing since the last call. */
  record(nowMs: number, simSec: number, busyMs: number): void {
    if (this.windowStartMs === null) this.windowStartMs = nowMs;
    if (Number.isFinite(simSec) && simSec > 0) this.windowSimSec += simSec;
    if (Number.isFinite(busyMs) && busyMs > 0) this.windowBusyMs += busyMs;
    const windowMs = nowMs - this.windowStartMs;
    if (windowMs < PACE_WINDOW_MS) return;

    const instant = this.windowSimSec / (windowMs / 1000);
    this.achievedSpeed = this.achievedSpeed === null
      ? instant
      : this.achievedSpeed * (1 - PACE_EMA_NEW_WEIGHT) + instant * PACE_EMA_NEW_WEIGHT;
    this.busyFraction = Math.min(1, this.windowBusyMs / windowMs);
    const ratio = this.targetSpeed > 0 ? this.achievedSpeed / this.targetSpeed : 1;
    if (this.computeLimited) {
      if (ratio >= LIMIT_EXIT_RATIO || this.busyFraction < BUSY_EXIT_FRACTION) this.computeLimited = false;
    } else if (ratio < LIMIT_ENTER_RATIO && this.busyFraction >= BUSY_ENTER_FRACTION) {
      this.computeLimited = true;
    }
    this.windowStartMs = nowMs;
    this.windowSimSec = 0;
    this.windowBusyMs = 0;
  }

  isComputeLimited(): boolean {
    return this.computeLimited;
  }

  snapshot(): SimPaceSnapshot {
    return {
      targetSpeed: this.targetSpeed,
      achievedSpeed: this.achievedSpeed,
      busyFraction: this.busyFraction,
      computeLimited: this.computeLimited,
    };
  }
}
