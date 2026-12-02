export const DEFAULT_HYDROGRAPH_MAX_SAMPLES = 240;
export const HYDROGRAPH_SIGNIFICANT_Q_EPS = 1e-4;
export const HYDROGRAPH_RAIN_EQ_EPS = 1e-4;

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
}

export interface HydrographBufferState {
  readonly maxSamples: number;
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
