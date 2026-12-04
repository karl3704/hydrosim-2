import { type SimPaceSnapshot } from '../worker/protocol';
import { sampleAchievedSpeed, type AchievedSpeedTracker } from './simControllerState';

export interface SpeedPaceUpdate {
  readonly achievedSpeedMultiplier: number | null;
  /** True when the device's compute (not the chosen speed) limits the simulation. */
  readonly speedLimited: boolean;
}

/** Fallback heuristic when no Worker pace report is available: clearly below target. */
const UI_FALLBACK_LIMIT_RATIO = 0.85;

/**
 * Prefers the Worker's honest pace report (measured where the physics runs, incl. busy share);
 * falls back to the main-thread EMA of simulated time vs. wall-clock time.
 */
export function resolveSpeedPace(
  tracker: AchievedSpeedTracker,
  pace: SimPaceSnapshot | undefined,
  simTimeSec: number,
  nowMs: number,
  running: boolean,
  targetSpeed: number,
): SpeedPaceUpdate {
  const uiRate = sampleAchievedSpeed(tracker, simTimeSec, nowMs, running);
  if (!running) return { achievedSpeedMultiplier: null, speedLimited: false };
  if (pace && pace.achievedSpeed !== null) {
    return { achievedSpeedMultiplier: pace.achievedSpeed, speedLimited: pace.computeLimited };
  }
  const limited = uiRate !== null && targetSpeed > 1 && uiRate < targetSpeed * UI_FALLBACK_LIMIT_RATIO;
  return { achievedSpeedMultiplier: uiRate, speedLimited: limited };
}

/** Rounds an achieved speed for display: "14", "8.5", "0.6". */
export function formatAchievedSpeed(value: number): string {
  return value >= 10 ? Math.round(value).toString() : value.toFixed(1);
}
