import {
  HYDROGRAPH_RAIN_EQ_EPS,
  HYDROGRAPH_SIGNIFICANT_Q_EPS,
  type HydrographBufferState,
} from './hydrographSeries';

const RISING_THRESHOLD_FRACTION = 0.05;
const FALLING_PEAK_RATIO = 0.97;

export type HydrographLimbPhase = 'baseflow' | 'rising' | 'peak' | 'falling';

export interface HydrographGaugeMetrics {
  readonly id: string;
  readonly currentDischargeM3s: number;
  readonly currentDepthM: number;
  readonly peakDischargeM3s: number;
  readonly timeToPeakSec: number | null;
  readonly maxDepthEverM: number;
  readonly cumVolumeM3: number;
  readonly lagTimeSec: number | null;
  readonly risingStartSec: number | null;
  readonly risingLimbSec: number | null;
  readonly fallingLimbSec: number | null;
  readonly phase: HydrographLimbPhase;
}

/**
 * Computes textbook Storm Hydrograph metrics for a virtual gauging station:
 * - Peak Discharge Q_peak & Time-to-Peak
 * - Lag Time (peak rainfall midpoint -> peak discharge)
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
  if (hasPeak && timeToPeakSec !== null) {
    if (state.lastTimeSec > timeToPeakSec + 1e-6) {
      fallingLimbSec = state.lastTimeSec - timeToPeakSec;
      phase = tr.lastDischargeM3s < tr.peakDischargeM3s * FALLING_PEAK_RATIO ? 'falling' : 'peak';
    } else if (hasStormRise) {
      phase = 'rising';
    }
  }

  const lagTimeSec =
    hasPeak &&
    timeToPeakSec !== null &&
    state.peakRainMmPerHr > HYDROGRAPH_RAIN_EQ_EPS &&
    state.peakRainTimeSec !== null &&
    timeToPeakSec >= state.peakRainTimeSec - 1e-6
      ? Math.max(0, timeToPeakSec - state.peakRainTimeSec)
      : null;

  return {
    id: gaugeId,
    currentDischargeM3s: tr.lastDischargeM3s,
    currentDepthM: tr.lastMaxDepthM,
    peakDischargeM3s: tr.peakDischargeM3s,
    timeToPeakSec,
    maxDepthEverM: tr.maxDepthEverM,
    cumVolumeM3: tr.cumVolumeM3,
    lagTimeSec,
    risingStartSec,
    risingLimbSec,
    fallingLimbSec,
    phase,
  };
}
