import { type TelemetrySnapshot } from '../../core/engine/multiRateScheduler';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { compactHydrographSamples, isTailRedundant, type DischargeScales } from './hydrographDecimation';
import {
  collectHydrographPinnedTimes,
  extractRainEventsFromHyetograph,
  findRainEventIndexAtTime,
  rebuildEventPeaksFromSamples,
  updateTrackerEventPeaks,
} from './hydrographEvents';
import {
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  DEFAULT_MIN_INTER_EVENT_SEC,
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographBufferState,
  type HydrographEventPeak,
  type HydrographGaugeSample,
  type HydrographGaugeTracker,
  type HydrographRainEvent,
  type HydrographSample,
} from './hydrographTypes';

export {
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  DEFAULT_MIN_INTER_EVENT_SEC,
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  extractRainEventsFromHyetograph,
  findRainEventIndexAtTime,
  type HydrographBufferState,
  type HydrographEventPeak,
  type HydrographGaugeSample,
  type HydrographGaugeTracker,
  type HydrographRainEvent,
  type HydrographSample,
};

export function createHydrographBuffer(
  maxSamples = DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  hyetograph?: StormHyetograph | null,
  minInterEventSec = DEFAULT_MIN_INTER_EVENT_SEC,
): HydrographBufferState {
  const safeMax = Math.max(16, Math.floor(Number.isFinite(maxSamples) ? maxSamples : DEFAULT_HYDROGRAPH_MAX_SAMPLES));
  const safeGap = Number.isFinite(minInterEventSec) && minInterEventSec > 0 ? minInterEventSec : DEFAULT_MIN_INTER_EVENT_SEC;
  return {
    maxSamples: safeMax,
    minInterEventSec: safeGap,
    rainEvents: extractRainEventsFromHyetograph(hyetograph, safeGap),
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

/**
 * Rebinds a live HydrographBufferState after SET_HYETOGRAPH mid-run so rain events
 * and per-event gauge peak trackers stay consistent with the active StormHyetograph.
 */
export function rebindHydrographHyetograph(
  state: HydrographBufferState,
  hyetograph: StormHyetograph | null | undefined,
  minInterEventSec = state.minInterEventSec,
): HydrographBufferState {
  const safeGap = Number.isFinite(minInterEventSec) && minInterEventSec > 0 ? minInterEventSec : state.minInterEventSec;
  const rainEvents = extractRainEventsFromHyetograph(hyetograph, safeGap);
  const nextTrackers: Record<string, HydrographGaugeTracker> = {};
  for (const [id, tr] of Object.entries(state.trackers)) {
    nextTrackers[id] = { ...tr, eventPeaks: rebuildEventPeaksFromSamples(state.samples, rainEvents, id) };
  }
  return { ...state, minInterEventSec: safeGap, rainEvents, inPeakRainPlateau: false, trackers: nextTrackers };
}

/**
 * Appends a worker TelemetrySnapshot into the bounded hydrograph store, updating exact
 * full-resolution rainfall/discharge & per-event peak trackers and compacting adaptively.
 */
export function recordHydrographTelemetry(
  prevState: HydrographBufferState,
  telemetry: TelemetrySnapshot,
): HydrographBufferState {
  const simTimeSec = Number.isFinite(telemetry.simTimeSec) && telemetry.simTimeSec >= 0 ? telemetry.simTimeSec : 0;
  const rainMmPerHr = Number.isFinite(telemetry.rainMmPerHr) && telemetry.rainMmPerHr > 0 ? telemetry.rainMmPerHr : 0;
  const state: HydrographBufferState =
    prevState.totalSamplesIngested > 0 && simTimeSec < prevState.lastTimeSec - 1e-6
      ? { ...createHydrographBuffer(prevState.maxSamples, null, prevState.minInterEventSec), rainEvents: prevState.rainEvents }
      : prevState;
  const dtSec = state.totalSamplesIngested > 0 ? Math.max(0, simTimeSec - state.lastTimeSec) : 0;

  let peakRainMmPerHr = state.peakRainMmPerHr;
  let peakRainStartSec = state.peakRainStartSec;
  let peakRainEndSec = state.peakRainEndSec;
  let inPeakRainPlateau = state.inPeakRainPlateau;

  if (rainMmPerHr > peakRainMmPerHr + HYDROGRAPH_RAIN_EQ_EPS) {
    peakRainMmPerHr = rainMmPerHr;
    peakRainStartSec = simTimeSec;
    peakRainEndSec = simTimeSec;
    inPeakRainPlateau = true;
  } else if (inPeakRainPlateau && peakRainMmPerHr > 0 && Math.abs(rainMmPerHr - peakRainMmPerHr) <= HYDROGRAPH_RAIN_EQ_EPS) {
    peakRainEndSec = simTimeSec;
  } else {
    inPeakRainPlateau = false;
  }
  const peakRainTimeSec =
    peakRainStartSec !== null && peakRainEndSec !== null ? 0.5 * (peakRainStartSec + peakRainEndSec) : null;

  const evIdx = findRainEventIndexAtTime(state.rainEvents, simTimeSec);
  const eventCount = state.rainEvents.length;
  const gauges: Record<string, HydrographGaugeSample> = {};
  const trackers: Record<string, HydrographGaugeTracker> = { ...state.trackers };

  for (const reading of telemetry.gauges) {
    const absQ = Number.isFinite(reading.dischargeM3s) ? Math.abs(reading.dischargeM3s) : 0;
    const depthM = Number.isFinite(reading.maxDepthM) && reading.maxDepthM > 0 ? reading.maxDepthM : 0;
    gauges[reading.id] = { dischargeM3s: absQ, maxDepthM: depthM };

    const prev = trackers[reading.id];
    const evUpd = updateTrackerEventPeaks(prev?.eventPeaks ?? [], eventCount, evIdx, absQ, simTimeSec);

    if (!prev) {
      trackers[reading.id] = {
        id: reading.id, firstSampleTimeSec: simTimeSec, initialDischargeM3s: absQ,
        lastDischargeM3s: absQ, lastMaxDepthM: depthM, peakDischargeM3s: absQ,
        timeToPeakSec: simTimeSec, maxDepthEverM: depthM, cumVolumeM3: 0, eventPeaks: evUpd.eventPeaks,
      };
    } else {
      const beatPeak = absQ > prev.peakDischargeM3s + 1e-9;
      trackers[reading.id] = {
        ...prev, lastDischargeM3s: absQ, lastMaxDepthM: depthM,
        peakDischargeM3s: beatPeak ? absQ : prev.peakDischargeM3s,
        timeToPeakSec: beatPeak ? simTimeSec : prev.timeToPeakSec,
        maxDepthEverM: Math.max(prev.maxDepthEverM, depthM),
        cumVolumeM3: prev.cumVolumeM3 + 0.5 * (prev.lastDischargeM3s + absQ) * dtSec,
        eventPeaks: evUpd.eventPeaks,
      };
    }
  }

  const sample: HydrographSample = { simTimeSec, rainMmPerHr, gauges };
  const pinnedTimes = collectHydrographPinnedTimes(trackers, peakRainStartSec, peakRainEndSec);
  let nextSamples = [...state.samples];
  let compactionCount = state.compactionCount;
  let minIntervalSec = state.minIntervalSec;

  const last = nextSamples[nextSamples.length - 1];
  if (!last) nextSamples.push(sample);
  else if (Math.abs(simTimeSec - last.simTimeSec) <= 1e-6) nextSamples[nextSamples.length - 1] = sample;
  else {
    const prevAnchor = nextSamples.length >= 2 ? nextSamples[nextSamples.length - 2] : undefined;
    // Rising limbs no longer bypass decimation; instead a tail is only merged when it carries no
    // visible shape (corner, dip, rain transition), so the live store never collapses into ramps.
    const canCoalesceTail =
      minIntervalSec > 0 && prevAnchor !== undefined &&
      !pinnedTimes.has(last.simTimeSec) && simTimeSec - prevAnchor.simTimeSec < minIntervalSec &&
      isTailRedundant(prevAnchor, last, sample, trackerDischargeScales(trackers));
    if (canCoalesceTail) nextSamples[nextSamples.length - 1] = sample;
    else nextSamples.push(sample);
  }

  while (nextSamples.length > state.maxSamples) {
    const compacted = compactHydrographSamples(nextSamples, pinnedTimes);
    compactionCount += 1;
    const span = Math.max(1, compacted[compacted.length - 1]!.simTimeSec - compacted[0]!.simTimeSec);
    minIntervalSec = Math.max(minIntervalSec, span / (state.maxSamples * 0.6));
    if (compacted.length >= nextSamples.length) break;
    nextSamples = compacted;
  }

  return {
    maxSamples: state.maxSamples, minInterEventSec: state.minInterEventSec, rainEvents: state.rainEvents,
    samples: nextSamples, totalSamplesIngested: state.totalSamplesIngested + 1,
    compactionCount, minIntervalSec, lastTimeSec: simTimeSec, peakRainMmPerHr,
    peakRainStartSec, peakRainEndSec, peakRainTimeSec, inPeakRainPlateau, trackers,
  };
}

function trackerDischargeScales(trackers: Readonly<Record<string, HydrographGaugeTracker>>): DischargeScales {
  const scales: Record<string, number> = {};
  for (const [id, tr] of Object.entries(trackers)) scales[id] = Math.max(1e-3, tr.peakDischargeM3s);
  return scales;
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
