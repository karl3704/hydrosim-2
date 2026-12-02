export const DEFAULT_HYDROGRAPH_MAX_SAMPLES = 240;
export const DEFAULT_MIN_INTER_EVENT_SEC = 6 * 3600;
export const HYDROGRAPH_SIGNIFICANT_Q_EPS = 1e-4;
export const HYDROGRAPH_RAIN_EQ_EPS = 1e-4;

export interface HydrographRainEvent {
  readonly index: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly windowEndSec: number;
  readonly peakRainMmPerHr: number;
  readonly peakPlateauStartSec: number;
  readonly peakPlateauEndSec: number;
  readonly peakPlateauMidSec: number;
}

export interface HydrographEventPeak {
  readonly peakDischargeM3s: number;
  readonly timeToPeakSec: number;
}

export interface HydrographGaugeSample {
  readonly dischargeM3s: number;
  readonly maxDepthM: number;
}

export interface HydrographSample {
  readonly simTimeSec: number;
  readonly rainMmPerHr: number;
  readonly gauges: Readonly<Record<string, HydrographGaugeSample>>;
}

export interface HydrographGaugeTracker {
  readonly id: string;
  readonly firstSampleTimeSec: number;
  readonly initialDischargeM3s: number;
  readonly lastDischargeM3s: number;
  readonly lastMaxDepthM: number;
  readonly peakDischargeM3s: number;
  readonly timeToPeakSec: number;
  readonly maxDepthEverM: number;
  readonly cumVolumeM3: number;
  readonly eventPeaks: readonly HydrographEventPeak[];
}

export interface HydrographBufferState {
  readonly maxSamples: number;
  readonly minInterEventSec: number;
  readonly rainEvents: readonly HydrographRainEvent[];
  readonly samples: readonly HydrographSample[];
  readonly totalSamplesIngested: number;
  readonly compactionCount: number;
  readonly minIntervalSec: number;
  readonly lastTimeSec: number;
  readonly peakRainMmPerHr: number;
  readonly peakRainStartSec: number | null;
  readonly peakRainEndSec: number | null;
  readonly peakRainTimeSec: number | null;
  readonly inPeakRainPlateau: boolean;
  readonly trackers: Readonly<Record<string, HydrographGaugeTracker>>;
}
