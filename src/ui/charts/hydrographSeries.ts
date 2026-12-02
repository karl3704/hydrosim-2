import { type TelemetrySnapshot } from '../../core/engine/multiRateScheduler';
import {
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographBufferState,
  type HydrographGaugeSample,
  type HydrographGaugeTracker,
  type HydrographSample,
} from './hydrographTypes';

export {
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographBufferState,
  type HydrographGaugeSample,
  type HydrographGaugeTracker,
  type HydrographSample,
};

export function createHydrographBuffer(maxSamples = DEFAULT_HYDROGRAPH_MAX_SAMPLES): HydrographBufferState {
  const safeMax = Math.max(16, Math.floor(Number.isFinite(maxSamples) ? maxSamples : DEFAULT_HYDROGRAPH_MAX_SAMPLES));
  return {
    maxSamples: safeMax,
    samples: [],
    totalSamplesIngested: 0,
    compactionCount: 0,
    minIntervalSec: 0,
    lastTimeSec: 0,
    peakRainMmPerHr: 0,
    peakRainStartSec: null,
    peakRainEndSec: null,
    peakRainTimeSec: null,
    inPeakRainPlateau: false,
    trackers: {},
  };
}

function sampleMaxDischarge(sample: HydrographSample): number {
  let maxQ = 0;
  for (const reading of Object.values(sample.gauges)) {
    if (reading.dischargeM3s > maxQ) maxQ = reading.dischargeM3s;
  }
  return maxQ;
}

function collectPinnedTimes(
  trackers: Readonly<Record<string, HydrographGaugeTracker>>,
  peakRainStartSec: number | null,
  peakRainEndSec: number | null,
): Set<number> {
  const pinned = new Set<number>();
  if (peakRainStartSec !== null) pinned.add(peakRainStartSec);
  if (peakRainEndSec !== null) pinned.add(peakRainEndSec);
  for (const tr of Object.values(trackers)) {
    if (tr.peakDischargeM3s > HYDROGRAPH_SIGNIFICANT_Q_EPS) pinned.add(tr.timeToPeakSec);
  }
  return pinned;
}

/**
 * Peak-preserving 2:1 compaction keeping memory strictly <= maxSamples over multi-day runs
 * while preserving endpoints and exact rainfall/discharge peaks.
 */
function compactSamples(
  samples: readonly HydrographSample[],
  pinnedTimes: ReadonlySet<number>,
): HydrographSample[] {
  if (samples.length <= 4) return [...samples];
  const out: HydrographSample[] = [samples[0]!];
  const lastIdx = samples.length - 1;

  for (let i = 1; i < lastIdx; i += 2) {
    const a = samples[i]!;
    if (i + 1 >= lastIdx) {
      out.push(a);
      break;
    }
    const b = samples[i + 1]!;
    const aPinned = pinnedTimes.has(a.simTimeSec);
    const bPinned = pinnedTimes.has(b.simTimeSec);
    if (aPinned && bPinned) out.push(a, b);
    else if (aPinned) out.push(a);
    else if (bPinned) out.push(b);
    else {
      const aQ = sampleMaxDischarge(a);
      const bQ = sampleMaxDischarge(b);
      out.push(bQ > aQ + 1e-9 || (Math.abs(bQ - aQ) <= 1e-9 && b.rainMmPerHr > a.rainMmPerHr) ? b : a);
    }
  }
  out.push(samples[lastIdx]!);
  return out;
}

/**
 * Appends a worker TelemetrySnapshot into the bounded hydrograph store, updating exact
 * full-resolution rainfall/discharge peak trackers and compacting adaptively when full.
 */
export function recordHydrographTelemetry(
  prevState: HydrographBufferState,
  telemetry: TelemetrySnapshot,
): HydrographBufferState {
  const simTimeSec = Number.isFinite(telemetry.simTimeSec) && telemetry.simTimeSec >= 0 ? telemetry.simTimeSec : 0;
  const rainMmPerHr = Number.isFinite(telemetry.rainMmPerHr) && telemetry.rainMmPerHr > 0 ? telemetry.rainMmPerHr : 0;
  const state =
    prevState.totalSamplesIngested > 0 && simTimeSec < prevState.lastTimeSec - 1e-6
      ? createHydrographBuffer(prevState.maxSamples)
      : prevState;
  const dtSec = state.totalSamplesIngested > 0 ? Math.max(0, simTimeSec - state.lastTimeSec) : 0;

  let peakRainMmPerHr = state.peakRainMmPerHr;
  let peakRainStartSec = state.peakRainStartSec;
  let peakRainEndSec = state.peakRainEndSec;
  let inPeakRainPlateau = state.inPeakRainPlateau;
  let isNewPeak = false;

  if (rainMmPerHr > peakRainMmPerHr + HYDROGRAPH_RAIN_EQ_EPS) {
    peakRainMmPerHr = rainMmPerHr;
    peakRainStartSec = simTimeSec;
    peakRainEndSec = simTimeSec;
    inPeakRainPlateau = true;
    isNewPeak = true;
  } else if (inPeakRainPlateau && peakRainMmPerHr > 0 && Math.abs(rainMmPerHr - peakRainMmPerHr) <= HYDROGRAPH_RAIN_EQ_EPS) {
    peakRainEndSec = simTimeSec;
  } else {
    inPeakRainPlateau = false;
  }
  const peakRainTimeSec =
    peakRainStartSec !== null && peakRainEndSec !== null ? 0.5 * (peakRainStartSec + peakRainEndSec) : null;

  const gauges: Record<string, HydrographGaugeSample> = {};
  const trackers: Record<string, HydrographGaugeTracker> = { ...state.trackers };

  for (const reading of telemetry.gauges) {
    const absQ = Number.isFinite(reading.dischargeM3s) ? Math.abs(reading.dischargeM3s) : 0;
    const depthM = Number.isFinite(reading.maxDepthM) && reading.maxDepthM > 0 ? reading.maxDepthM : 0;
    gauges[reading.id] = { dischargeM3s: absQ, maxDepthM: depthM };

    const prev = trackers[reading.id];
    if (!prev) {
      if (absQ > HYDROGRAPH_SIGNIFICANT_Q_EPS) isNewPeak = true;
      trackers[reading.id] = {
        id: reading.id, firstSampleTimeSec: simTimeSec, initialDischargeM3s: absQ,
        lastDischargeM3s: absQ, lastMaxDepthM: depthM, peakDischargeM3s: absQ,
        timeToPeakSec: simTimeSec, maxDepthEverM: depthM, cumVolumeM3: 0,
      };
    } else {
      const beatPeak = absQ > prev.peakDischargeM3s + 1e-9;
      if (beatPeak) isNewPeak = true;
      trackers[reading.id] = {
        ...prev,
        lastDischargeM3s: absQ,
        lastMaxDepthM: depthM,
        peakDischargeM3s: beatPeak ? absQ : prev.peakDischargeM3s,
        timeToPeakSec: beatPeak ? simTimeSec : prev.timeToPeakSec,
        maxDepthEverM: Math.max(prev.maxDepthEverM, depthM),
        cumVolumeM3: prev.cumVolumeM3 + 0.5 * (prev.lastDischargeM3s + absQ) * dtSec,
      };
    }
  }

  const sample: HydrographSample = { simTimeSec, rainMmPerHr, gauges };
  const pinnedTimes = collectPinnedTimes(trackers, peakRainStartSec, peakRainEndSec);
  let nextSamples = [...state.samples];
  let compactionCount = state.compactionCount;
  let minIntervalSec = state.minIntervalSec;

  const last = nextSamples[nextSamples.length - 1];
  if (!last) {
    nextSamples.push(sample);
  } else if (Math.abs(simTimeSec - last.simTimeSec) <= 1e-6) {
    nextSamples[nextSamples.length - 1] = sample;
  } else {
    const prevAnchor = nextSamples.length >= 2 ? nextSamples[nextSamples.length - 2] : undefined;
    const canCoalesceTail =
      !isNewPeak && minIntervalSec > 0 && prevAnchor !== undefined &&
      !pinnedTimes.has(last.simTimeSec) && simTimeSec - prevAnchor.simTimeSec < minIntervalSec;
    if (canCoalesceTail) nextSamples[nextSamples.length - 1] = sample;
    else nextSamples.push(sample);
  }

  while (nextSamples.length > state.maxSamples) {
    const compacted = compactSamples(nextSamples, pinnedTimes);
    compactionCount += 1;
    const span = Math.max(1, compacted[compacted.length - 1]!.simTimeSec - compacted[0]!.simTimeSec);
    minIntervalSec = Math.max(minIntervalSec * 2, span / (state.maxSamples * 0.6));
    if (compacted.length >= nextSamples.length) break;
    nextSamples = compacted;
  }

  return {
    maxSamples: state.maxSamples, samples: nextSamples, totalSamplesIngested: state.totalSamplesIngested + 1,
    compactionCount, minIntervalSec, lastTimeSec: simTimeSec, peakRainMmPerHr,
    peakRainStartSec, peakRainEndSec, peakRainTimeSec, inPeakRainPlateau, trackers,
  };
}

/** Binary-searches the nearest recorded sample index for interactive chart hover scrubbing. */
export function findNearestSampleIndex(samples: readonly HydrographSample[], targetTimeSec: number): number {
  if (samples.length === 0) return -1;
  if (samples.length === 1 || targetTimeSec <= samples[0]!.simTimeSec) return 0;
  const lastIdx = samples.length - 1;
  if (targetTimeSec >= samples[lastIdx]!.simTimeSec) return lastIdx;
  let lo = 0;
  let hi = lastIdx;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.simTimeSec <= targetTimeSec) lo = mid;
    else hi = mid;
  }
  return Math.abs(samples[lo]!.simTimeSec - targetTimeSec) <= Math.abs(samples[hi]!.simTimeSec - targetTimeSec) ? lo : hi;
}
