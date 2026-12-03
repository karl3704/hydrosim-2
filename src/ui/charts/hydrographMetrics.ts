import {
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographBufferState,
} from './hydrographSeries';

const RISING_THRESHOLD_FRACTION = 0.05;
const FALLING_PEAK_RATIO = 0.97;

/** Minimum stable duration (in simulation seconds) before transitioning out of rising or peak phase. */
export const HYDROGRAPH_PHASE_HYSTERESIS_SEC = 60;

export type HydrographLimbPhase = 'baseflow' | 'rising' | 'peak' | 'falling';

export interface HydrographEventMetrics {
  readonly eventIndex: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly windowEndSec: number;
  readonly peakRainMmPerHr: number;
  readonly peakRainTimeSec: number;
  readonly peakDischargeM3s: number;
  readonly timeToPeakSec: number | null;
  readonly lagTimeSec: number | null;
}

export interface HydrographGaugeMetrics {
  readonly id: string;
  readonly currentDischargeM3s: number;
  readonly currentDepthM: number;
  readonly peakDischargeM3s: number;
  readonly timeToPeakSec: number | null;
  readonly maxDepthEverM: number;
  readonly cumVolumeM3: number;
  readonly lagTimeSec: number | null;
  readonly lagPeakRainTimeSec: number | null;
  readonly lagPeakQTimeSec: number | null;
  readonly activeEventIndex: number | null;
  readonly eventMetrics: readonly HydrographEventMetrics[];
  readonly risingStartSec: number | null;
  readonly risingLimbSec: number | null;
  readonly fallingLimbSec: number | null;
  readonly phase: HydrographLimbPhase;
}

/**
 * Computes textbook Storm Hydrograph metrics for a virtual gauging station:
 * - Peak Discharge Q_peak & Time-to-Peak
 * - Per-event Lag Time (Q-peak in [eventStart, nextEventStart) minus event peak-rain plateau midpoint)
 * - Rising Limb & Falling Limb durations + live phase classification
 */
export function computeGaugeHydrographMetrics(
  state: HydrographBufferState,
  gaugeId: string,
): HydrographGaugeMetrics {
  const tr = state.trackers[gaugeId];
  if (!tr) {
    return {
      id: gaugeId,
      currentDischargeM3s: 0,
      currentDepthM: 0,
      peakDischargeM3s: 0,
      timeToPeakSec: null,
      maxDepthEverM: 0,
      cumVolumeM3: 0,
      lagTimeSec: null,
      lagPeakRainTimeSec: null,
      lagPeakQTimeSec: null,
      activeEventIndex: null,
      eventMetrics: [],
      risingStartSec: null,
      risingLimbSec: null,
      fallingLimbSec: null,
      phase: 'baseflow',
    };
  }

  const hasPeak = tr.peakDischargeM3s > HYDROGRAPH_SIGNIFICANT_Q_EPS;
  const timeToPeakSec = hasPeak ? tr.timeToPeakSec : null;

  let minBeforePeak = tr.initialDischargeM3s;
  let peakIdx = -1;
  for (let i = 0; i < state.samples.length; i++) {
    const s = state.samples[i]!;
    if (s.simTimeSec <= tr.timeToPeakSec + 1e-6) {
      const q = s.gauges[gaugeId]?.dischargeM3s ?? 0;
      if (q < minBeforePeak) minBeforePeak = q;
      peakIdx = i;
    }
  }

  const riseAmplitude = tr.peakDischargeM3s - minBeforePeak;
  const hasStormRise =
    hasPeak && riseAmplitude > Math.max(HYDROGRAPH_SIGNIFICANT_Q_EPS, 0.05 * tr.peakDischargeM3s);

  let risingStartSec: number | null = null;
  if (hasStormRise && peakIdx >= 0) {
    const threshold = minBeforePeak + RISING_THRESHOLD_FRACTION * riseAmplitude;
    risingStartSec = state.samples[0]?.simTimeSec ?? tr.firstSampleTimeSec;
    for (let i = peakIdx; i >= 0; i--) {
      const s = state.samples[i]!;
      const q = s.gauges[gaugeId]?.dischargeM3s ?? 0;
      if (q <= threshold) {
        risingStartSec = s.simTimeSec;
        break;
      }
    }
  }

  const risingLimbSec =
    risingStartSec !== null && timeToPeakSec !== null
      ? Math.max(0, timeToPeakSec - risingStartSec)
      : null;

  let fallingLimbSec: number | null = null;
  let phase: HydrographLimbPhase = 'baseflow';
  if (hasPeak && hasStormRise && timeToPeakSec !== null) {
    const sincePeakSec = state.lastTimeSec - timeToPeakSec;
    if (sincePeakSec < HYDROGRAPH_PHASE_HYSTERESIS_SEC - 1e-6) {
      phase = 'rising';
    } else {
      const fallingThreshold = tr.peakDischargeM3s * FALLING_PEAK_RATIO;
      let lastHighTimeSec = timeToPeakSec;
      for (let i = state.samples.length - 1; i >= 0; i--) {
        const s = state.samples[i]!;
        if (s.simTimeSec < timeToPeakSec - 1e-6) break;
        const q = s.gauges[gaugeId]?.dischargeM3s ?? 0;
        if (q >= fallingThreshold) {
          lastHighTimeSec = s.simTimeSec;
          break;
        }
      }
      const stableBelowSec = state.lastTimeSec - lastHighTimeSec;
      if (tr.lastDischargeM3s < fallingThreshold && stableBelowSec >= HYDROGRAPH_PHASE_HYSTERESIS_SEC - 1e-6) {
        phase = 'falling';
        fallingLimbSec = sincePeakSec;
      } else {
        phase = 'peak';
      }
    }
  }

  // Per-event Lag Time strictly from hyetograph-derived rainEvents when present
  const eventMetrics: HydrographEventMetrics[] = state.rainEvents.map((ev, idx) => {
    const ep = tr.eventPeaks[idx];
    const hasEvPeak = Boolean(ep && ep.peakDischargeM3s > HYDROGRAPH_SIGNIFICANT_Q_EPS);
    const evPeakQ = hasEvPeak ? ep!.peakDischargeM3s : 0;
    const evTimeToPeak = hasEvPeak ? ep!.timeToPeakSec : null;
    const evLag =
      evTimeToPeak !== null && evTimeToPeak >= ev.peakPlateauMidSec - 1e-6
        ? Math.max(0, evTimeToPeak - ev.peakPlateauMidSec)
        : null;
    return {
      eventIndex: ev.index,
      startSec: ev.startSec,
      endSec: ev.endSec,
      windowEndSec: ev.windowEndSec,
      peakRainMmPerHr: ev.peakRainMmPerHr,
      peakRainTimeSec: ev.peakPlateauMidSec,
      peakDischargeM3s: evPeakQ,
      timeToPeakSec: evTimeToPeak,
      lagTimeSec: evLag,
    };
  });

  let lagTimeSec: number | null = null;
  let lagPeakRainTimeSec: number | null = null;
  let lagPeakQTimeSec: number | null = null;
  let activeEventIndex: number | null = null;

  if (eventMetrics.length > 0) {
    // Select the started event with the highest peak discharge Q (ties broken by latest event)
    let chosen: HydrographEventMetrics | null = null;
    for (const em of eventMetrics) {
      if (em.startSec > state.lastTimeSec + 1e-6) continue;
      if (em.lagTimeSec === null) continue;
      if (!chosen || em.peakDischargeM3s >= chosen.peakDischargeM3s - 1e-9) {
        chosen = em;
      }
    }
    if (chosen) {
      lagTimeSec = chosen.lagTimeSec;
      lagPeakRainTimeSec = chosen.peakRainTimeSec;
      lagPeakQTimeSec = chosen.timeToPeakSec;
      activeEventIndex = chosen.eventIndex;
    }
  } else if (
    hasPeak &&
    timeToPeakSec !== null &&
    state.peakRainMmPerHr > HYDROGRAPH_RAIN_EQ_EPS &&
    state.peakRainTimeSec !== null &&
    timeToPeakSec >= state.peakRainTimeSec - 1e-6
  ) {
    lagTimeSec = Math.max(0, timeToPeakSec - state.peakRainTimeSec);
    lagPeakRainTimeSec = state.peakRainTimeSec;
    lagPeakQTimeSec = timeToPeakSec;
  }

  return {
    id: gaugeId,
    currentDischargeM3s: tr.lastDischargeM3s,
    currentDepthM: tr.lastMaxDepthM,
    peakDischargeM3s: tr.peakDischargeM3s,
    timeToPeakSec,
    maxDepthEverM: tr.maxDepthEverM,
    cumVolumeM3: tr.cumVolumeM3,
    lagTimeSec,
    lagPeakRainTimeSec,
    lagPeakQTimeSec,
    activeEventIndex,
    eventMetrics,
    risingStartSec,
    risingLimbSec,
    fallingLimbSec,
    phase,
  };
}
