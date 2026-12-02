import {
  compileHyetograph,
  type HyetographSegment,
  type StormHyetograph,
} from '../../core/hydro/hyetograph';

export type HyetographPresetId =
  | 'cloudburst'
  | 'steady_frontal'
  | 'three_day_double'
  | 'dry_recession';

export const HYETOGRAPH_PRESET_IDS: readonly HyetographPresetId[] = Object.freeze([
  'cloudburst',
  'steady_frontal',
  'three_day_double',
  'dry_recession',
]);

export interface HyetographSummary {
  readonly segmentCount: number;
  readonly totalDurationSec: number;
  readonly totalDepthMm: number;
  readonly peakIntensityMmPerHr: number;
  readonly meanTempC: number;
}

const MIN_DURATION_SEC = 60;
const MAX_DURATION_SEC = 7 * 86_400;
const MAX_INTENSITY_MM_HR = 300;
const MIN_TEMP_C = -40;
const MAX_TEMP_C = 50;

/** Clamps and validates a single hyetograph segment for safe UI editing. */
export function sanitizeHyetographSegment(segment: HyetographSegment): HyetographSegment {
  const durationSec = Number.isFinite(segment.durationSec)
    ? Math.max(MIN_DURATION_SEC, Math.min(MAX_DURATION_SEC, Math.round(segment.durationSec)))
    : 1800;
  const intensityMmPerHr = Number.isFinite(segment.intensityMmPerHr)
    ? Math.max(0, Math.min(MAX_INTENSITY_MM_HR, Math.round(segment.intensityMmPerHr * 10) / 10))
    : 0;
  const tempC = Number.isFinite(segment.tempC)
    ? Math.max(MIN_TEMP_C, Math.min(MAX_TEMP_C, Math.round(segment.tempC * 10) / 10))
    : 18;
  return { durationSec, intensityMmPerHr, tempC };
}

/** Builds curated single-event and multi-day StormHyetograph presets. */
export function buildHyetographPreset(presetId: HyetographPresetId): StormHyetograph {
  switch (presetId) {
    case 'cloudburst':
      // Intense convective summer thunderstorm (2 h total, peak 75 mm/h) + 2 h recession
      return {
        segments: [
          { durationSec: 1200, intensityMmPerHr: 18, tempC: 25 },
          { durationSec: 1200, intensityMmPerHr: 48, tempC: 24 },
          { durationSec: 1200, intensityMmPerHr: 75, tempC: 22 },
          { durationSec: 1200, intensityMmPerHr: 36, tempC: 21 },
          { durationSec: 1200, intensityMmPerHr: 12, tempC: 20 },
          { durationSec: 7200, intensityMmPerHr: 0, tempC: 22 },
        ],
      };

    case 'steady_frontal':
      // Classic 12-hour moderate frontal rain ("Landregen") + 12 h recession
      return {
        segments: [
          { durationSec: 7200, intensityMmPerHr: 6, tempC: 14 },
          { durationSec: 28800, intensityMmPerHr: 11, tempC: 13 },
          { durationSec: 7200, intensityMmPerHr: 5, tempC: 13 },
          { durationSec: 43200, intensityMmPerHr: 0, tempC: 15 },
        ],
      };

    case 'three_day_double':
      // 72-hour multi-day double storm with warm dry ET drying gap between Storm #1 and Storm #2
      return {
        segments: [
          { durationSec: 3600, intensityMmPerHr: 16, tempC: 18 },
          { durationSec: 7200, intensityMmPerHr: 32, tempC: 17 },
          { durationSec: 3600, intensityMmPerHr: 10, tempC: 17 },
          { durationSec: 129600, intensityMmPerHr: 0, tempC: 23 },
          { durationSec: 3600, intensityMmPerHr: 22, tempC: 19 },
          { durationSec: 7200, intensityMmPerHr: 42, tempC: 18 },
          { durationSec: 3600, intensityMmPerHr: 12, tempC: 17 },
          { durationSec: 100800, intensityMmPerHr: 0, tempC: 21 },
        ],
      };

    case 'dry_recession':
      // 24 h dry warm recession for baseflow & evapotranspiration experiments
      return {
        segments: [{ durationSec: 86400, intensityMmPerHr: 0, tempC: 22 }],
      };
  }
}

/** Computes summary hydrology metrics (duration, total mm, peak mm/h, mean T) for a hyetograph. */
export function summarizeHyetograph(hyetograph: StormHyetograph): HyetographSummary {
  const compiled = compileHyetograph(hyetograph);
  let weightedTemp = 0;
  for (const s of compiled.segments) {
    weightedTemp += s.tempC * s.durationSec;
  }
  const meanTempC = compiled.totalDurationSec > 0 ? weightedTemp / compiled.totalDurationSec : compiled.defaultTempC;
  return {
    segmentCount: compiled.segments.length,
    totalDurationSec: compiled.totalDurationSec,
    totalDepthMm: compiled.totalDepthMm,
    peakIntensityMmPerHr: compiled.peakIntensityMmPerHr,
    meanTempC,
  };
}

/** Appends a new segment to a StormHyetograph immutably. */
export function addHyetographSegment(
  hyetograph: StormHyetograph,
  segment: HyetographSegment = { durationSec: 3600, intensityMmPerHr: 20, tempC: 18 },
): StormHyetograph {
  return {
    segments: [...hyetograph.segments, sanitizeHyetographSegment(segment)],
  };
}

/** Updates one segment of a StormHyetograph immutably. */
export function updateHyetographSegment(
  hyetograph: StormHyetograph,
  index: number,
  patch: Partial<HyetographSegment>,
): StormHyetograph {
  if (index < 0 || index >= hyetograph.segments.length) return hyetograph;
  const next = hyetograph.segments.map((seg, idx) =>
    idx === index ? sanitizeHyetographSegment({ ...seg, ...patch }) : seg,
  );
  return { segments: next };
}

/** Removes one segment from a StormHyetograph immutably. */
export function removeHyetographSegment(hyetograph: StormHyetograph, index: number): StormHyetograph {
  if (index < 0 || index >= hyetograph.segments.length) return hyetograph;
  return { segments: hyetograph.segments.filter((_, idx) => idx !== index) };
}

/** Formats duration concisely for hyetograph axis labels (e.g. "30m", "2.5h", "3.0d"). */
export function formatHyetographDuration(durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '0m';
  if (durationSec < 3600) return `${Math.round(durationSec / 60)}m`;
  if (durationSec < 86400) {
    const hrs = durationSec / 3600;
    return Number.isInteger(hrs) ? `${hrs}h` : `${hrs.toFixed(1)}h`;
  }
  const days = durationSec / 86400;
  return Number.isInteger(days) ? `${days}d` : `${days.toFixed(1)}d`;
}
