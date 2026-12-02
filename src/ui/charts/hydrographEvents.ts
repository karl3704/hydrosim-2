import { type StormHyetograph } from '../../core/hydro/hyetograph';
import {
  DEFAULT_MIN_INTER_EVENT_SEC,
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographEventPeak,
  type HydrographGaugeTracker,
  type HydrographRainEvent,
  type HydrographSample,
} from './hydrographTypes';

interface WetSpan {
  readonly startSec: number;
  readonly endSec: number;
  readonly intensityMmPerHr: number;
}

interface RawEventBuilder {
  startSec: number;
  endSec: number;
  readonly spans: WetSpan[];
}

/**
 * Extracts distinct rainfall events directly from a StormHyetograph.
 * Consecutive wet blocks separated by a dry gap >= minInterEventSec (default 6 h) form separate events.
 * Within each event, peakPlateauMidSec is the midpoint of its contiguous maximum-intensity plateau.
 */
export function extractRainEventsFromHyetograph(
  hyetograph: StormHyetograph | null | undefined,
  minInterEventSec = DEFAULT_MIN_INTER_EVENT_SEC,
): HydrographRainEvent[] {
  if (!hyetograph || !Array.isArray(hyetograph.segments) || hyetograph.segments.length === 0) {
    return [];
  }
  const safeGapSec = Number.isFinite(minInterEventSec) && minInterEventSec > 0
    ? minInterEventSec
    : DEFAULT_MIN_INTER_EVENT_SEC;

  const rawEvents: RawEventBuilder[] = [];
  let cursor = 0;

  for (const seg of hyetograph.segments) {
    const dur = Number.isFinite(seg.durationSec) && seg.durationSec > 0 ? seg.durationSec : 0;
    const segStart = cursor;
    const segEnd = cursor + dur;
    cursor = segEnd;
    if (dur <= 0) continue;

    const rain = Number.isFinite(seg.intensityMmPerHr) ? seg.intensityMmPerHr : 0;
    if (rain <= HYDROGRAPH_RAIN_EQ_EPS) continue;

    const span: WetSpan = { startSec: segStart, endSec: segEnd, intensityMmPerHr: rain };
    const current = rawEvents[rawEvents.length - 1];
    if (!current || segStart - current.endSec >= safeGapSec - 1e-6) {
      rawEvents.push({ startSec: segStart, endSec: segEnd, spans: [span] });
    } else {
      current.endSec = segEnd;
      current.spans.push(span);
    }
  }

  return rawEvents.map((ev, index) => {
    let peakRain = 0;
    for (const s of ev.spans) {
      if (s.intensityMmPerHr > peakRain) peakRain = s.intensityMmPerHr;
    }

    let plateauStart = ev.startSec;
    let plateauEnd = ev.endSec;
    let foundPlateau = false;
    for (const s of ev.spans) {
      const isPeak = Math.abs(s.intensityMmPerHr - peakRain) <= HYDROGRAPH_RAIN_EQ_EPS;
      if (!foundPlateau) {
        if (isPeak) {
          plateauStart = s.startSec;
          plateauEnd = s.endSec;
          foundPlateau = true;
        }
      } else if (isPeak && Math.abs(s.startSec - plateauEnd) <= 1e-6) {
        plateauEnd = s.endSec;
      } else {
        break;
      }
    }

    const nextStart = index + 1 < rawEvents.length ? rawEvents[index + 1]!.startSec : Number.POSITIVE_INFINITY;
    return {
      index,
      startSec: ev.startSec,
      endSec: ev.endSec,
      windowEndSec: nextStart,
      peakRainMmPerHr: peakRain,
      peakPlateauStartSec: plateauStart,
      peakPlateauEndSec: plateauEnd,
      peakPlateauMidSec: 0.5 * (plateauStart + plateauEnd),
    };
  });
}

/** Finds the rainfall event index whose response window [startSec, windowEndSec) contains simTimeSec. */
export function findRainEventIndexAtTime(
  events: readonly HydrographRainEvent[],
  simTimeSec: number,
): number {
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (simTimeSec >= ev.startSec - 1e-6 && simTimeSec < ev.windowEndSec - 1e-6) {
      return i;
    }
  }
  return -1;
}

export function createEmptyEventPeaks(eventCount: number): HydrographEventPeak[] {
  return Array.from({ length: eventCount }, () => ({ peakDischargeM3s: 0, timeToPeakSec: 0 }));
}

/** Recomputes per-event discharge peaks for a gauge from retained samples after a hyetograph change. */
export function rebuildEventPeaksFromSamples(
  samples: readonly HydrographSample[],
  events: readonly HydrographRainEvent[],
  gaugeId: string,
): HydrographEventPeak[] {
  const peaks = createEmptyEventPeaks(events.length);
  if (events.length === 0) return peaks;
  for (const sample of samples) {
    const reading = sample.gauges[gaugeId];
    if (!reading) continue;
    const evIdx = findRainEventIndexAtTime(events, sample.simTimeSec);
    if (evIdx < 0) continue;
    const cur = peaks[evIdx]!;
    if (reading.dischargeM3s > cur.peakDischargeM3s + 1e-9) {
      peaks[evIdx] = { peakDischargeM3s: reading.dischargeM3s, timeToPeakSec: sample.simTimeSec };
    }
  }
  return peaks;
}

export function updateTrackerEventPeaks(
  prevPeaks: readonly HydrographEventPeak[],
  eventCount: number,
  evIdx: number,
  absQ: number,
  simTimeSec: number,
): { readonly eventPeaks: readonly HydrographEventPeak[]; readonly beatEventPeak: boolean } {
  if (eventCount === 0) return { eventPeaks: [], beatEventPeak: false };
  const base = prevPeaks.length === eventCount ? prevPeaks : createEmptyEventPeaks(eventCount);
  if (evIdx < 0 || evIdx >= eventCount) return { eventPeaks: base, beatEventPeak: false };
  const cur = base[evIdx]!;
  if (absQ <= cur.peakDischargeM3s + 1e-9) return { eventPeaks: base, beatEventPeak: false };
  const next = [...base];
  next[evIdx] = { peakDischargeM3s: absQ, timeToPeakSec: simTimeSec };
  return { eventPeaks: next, beatEventPeak: absQ > HYDROGRAPH_SIGNIFICANT_Q_EPS };
}

function sampleMaxDischarge(sample: HydrographSample): number {
  let maxQ = 0;
  for (const reading of Object.values(sample.gauges)) if (reading.dischargeM3s > maxQ) maxQ = reading.dischargeM3s;
  return maxQ;
}

export function collectHydrographPinnedTimes(
  trackers: Readonly<Record<string, HydrographGaugeTracker>>,
  peakRainStartSec: number | null,
  peakRainEndSec: number | null,
): Set<number> {
  const pinned = new Set<number>();
  if (peakRainStartSec !== null) pinned.add(peakRainStartSec);
  if (peakRainEndSec !== null) pinned.add(peakRainEndSec);
  for (const tr of Object.values(trackers)) {
    if (tr.peakDischargeM3s > HYDROGRAPH_SIGNIFICANT_Q_EPS) pinned.add(tr.timeToPeakSec);
    for (const ep of tr.eventPeaks) {
      if (ep.peakDischargeM3s > HYDROGRAPH_SIGNIFICANT_Q_EPS) pinned.add(ep.timeToPeakSec);
    }
  }
  return pinned;
}

/** Peak-preserving 2:1 compaction keeping memory strictly <= maxSamples over multi-day runs. */
export function compactHydrographSamples(
  samples: readonly HydrographSample[],
  pinnedTimes: ReadonlySet<number>,
): HydrographSample[] {
  if (samples.length <= 4) return [...samples];
  const out: HydrographSample[] = [samples[0]!];
  const lastIdx = samples.length - 1;
  for (let i = 1; i < lastIdx; i += 2) {
    const a = samples[i]!;
    if (i + 1 >= lastIdx) { out.push(a); break; }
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
