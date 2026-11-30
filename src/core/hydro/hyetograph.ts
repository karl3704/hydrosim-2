export const MM_PER_HR_TO_MS = 1 / 3_600_000;
const MIN_TEMP_C = -60;
const MAX_TEMP_C = 65;

export interface HyetographSegment {
  readonly durationSec: number;
  readonly intensityMmPerHr: number;
  readonly tempC: number;
}

export interface StormHyetograph {
  readonly segments: ReadonlyArray<HyetographSegment>;
}

export interface CompiledHyetograph {
  readonly segments: readonly HyetographSegment[];
  readonly startTimesSec: Float64Array;
  readonly endTimesSec: Float64Array;
  readonly totalDurationSec: number;
  readonly totalDepthMm: number;
  readonly peakIntensityMmPerHr: number;
  readonly defaultTempC: number;
}

export interface HyetographSample {
  readonly intensityMmPerHr: number;
  readonly rainRateMs: number;
  readonly tempC: number;
  readonly segmentIndex: number;
  readonly isRaining: boolean;
}

export interface HyetographIntervalIntegral {
  readonly rainDepthM: number;
  readonly meanRainRateMs: number;
  readonly meanIntensityMmPerHr: number;
  readonly meanTempC: number;
  readonly hasRain: boolean;
}

export function mmPerHrToMs(intensityMmPerHr: number): number { return intensityMmPerHr * MM_PER_HR_TO_MS; }
export function msToMmPerHr(rateMs: number): number { return rateMs / MM_PER_HR_TO_MS; }

export function validateHyetograph(hyetograph: StormHyetograph): void {
  if (!hyetograph || !Array.isArray(hyetograph.segments)) {
    throw new TypeError('StormHyetograph.segments must be an array.');
  }
  for (let i = 0; i < hyetograph.segments.length; i++) {
    const seg = hyetograph.segments[i]!;
    if (!Number.isFinite(seg.durationSec) || seg.durationSec <= 0) {
      throw new RangeError(`Hyetograph segment ${i} durationSec must be > 0, got ${seg.durationSec}.`);
    }
    if (!Number.isFinite(seg.intensityMmPerHr) || seg.intensityMmPerHr < 0) {
      throw new RangeError(`Hyetograph segment ${i} intensityMmPerHr must be >= 0, got ${seg.intensityMmPerHr}.`);
    }
    if (!Number.isFinite(seg.tempC) || seg.tempC < MIN_TEMP_C || seg.tempC > MAX_TEMP_C) {
      throw new RangeError(`Hyetograph segment ${i} tempC must be in [${MIN_TEMP_C}, ${MAX_TEMP_C}], got ${seg.tempC}.`);
    }
  }
}

export function compileHyetograph(hyetograph: StormHyetograph, defaultTempC = 15): CompiledHyetograph {
  validateHyetograph(hyetograph);
  if (!Number.isFinite(defaultTempC) || defaultTempC < MIN_TEMP_C || defaultTempC > MAX_TEMP_C) {
    throw new RangeError(`defaultTempC must be in [${MIN_TEMP_C}, ${MAX_TEMP_C}], got ${defaultTempC}.`);
  }
  const n = hyetograph.segments.length;
  const segments: HyetographSegment[] = new Array<HyetographSegment>(n);
  const startTimesSec = new Float64Array(n);
  const endTimesSec = new Float64Array(n);
  let cursor = 0; let totalDepthMm = 0; let peakIntensityMmPerHr = 0;

  for (let i = 0; i < n; i++) {
    const s = hyetograph.segments[i]!;
    segments[i] = { durationSec: s.durationSec, intensityMmPerHr: s.intensityMmPerHr, tempC: s.tempC };
    startTimesSec[i] = cursor;
    cursor += s.durationSec;
    endTimesSec[i] = cursor;
    totalDepthMm += s.intensityMmPerHr * (s.durationSec / 3600);
    if (s.intensityMmPerHr > peakIntensityMmPerHr) peakIntensityMmPerHr = s.intensityMmPerHr;
  }
  return Object.freeze({
    segments: Object.freeze(segments), startTimesSec, endTimesSec,
    totalDurationSec: cursor, totalDepthMm, peakIntensityMmPerHr, defaultTempC,
  });
}

function findSegmentIndex(compiled: CompiledHyetograph, tSec: number): number {
  const n = compiled.segments.length;
  if (n === 0 || tSec < 0 || tSec >= compiled.totalDurationSec) return -1;
  let lo = 0; let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tSec < compiled.startTimesSec[mid]!) hi = mid - 1;
    else if (tSec >= compiled.endTimesSec[mid]!) lo = mid + 1;
    else return mid;
  }
  return -1;
}

function fallbackTempC(compiled: CompiledHyetograph, tSec: number): number {
  const n = compiled.segments.length;
  if (n === 0) return compiled.defaultTempC;
  return tSec < 0 ? compiled.segments[0]!.tempC : compiled.segments[n - 1]!.tempC;
}

/** Point-in-time hyetograph evaluation at simTimeSec. */
export function sampleHyetograph(compiled: CompiledHyetograph, simTimeSec: number): HyetographSample {
  const idx = findSegmentIndex(compiled, simTimeSec);
  if (idx < 0) {
    return { intensityMmPerHr: 0, rainRateMs: 0, tempC: fallbackTempC(compiled, simTimeSec), segmentIndex: -1, isRaining: false };
  }
  const seg = compiled.segments[idx]!;
  return {
    intensityMmPerHr: seg.intensityMmPerHr, rainRateMs: seg.intensityMmPerHr * MM_PER_HR_TO_MS,
    tempC: seg.tempC, segmentIndex: idx, isRaining: seg.intensityMmPerHr > 0,
  };
}

/** Exact piecewise analytical integration over [tStartSec, tEndSec] across segment boundaries. */
export function integrateHyetographInterval(
  compiled: CompiledHyetograph, tStartSec: number, tEndSec: number,
): HyetographIntervalIntegral {
  const span = tEndSec - tStartSec;
  if (!Number.isFinite(span) || span <= 0) {
    const pt = sampleHyetograph(compiled, tStartSec);
    return { rainDepthM: 0, meanRainRateMs: 0, meanIntensityMmPerHr: 0, meanTempC: pt.tempC, hasRain: false };
  }
  let rainDepthM = 0; let tempWeighted = 0; let covered = 0;
  for (let i = 0; i < compiled.segments.length; i++) {
    const s0 = compiled.startTimesSec[i]!;
    const s1 = compiled.endTimesSec[i]!;
    if (s1 <= tStartSec) continue;
    if (s0 >= tEndSec) break;
    const overlap = Math.min(tEndSec, s1) - Math.max(tStartSec, s0);
    if (overlap <= 0) continue;
    const seg = compiled.segments[i]!;
    rainDepthM += seg.intensityMmPerHr * MM_PER_HR_TO_MS * overlap;
    tempWeighted += seg.tempC * overlap;
    covered += overlap;
  }
  if (covered < span) tempWeighted += fallbackTempC(compiled, tEndSec) * (span - covered);
  const meanRainRateMs = rainDepthM / span;
  return {
    rainDepthM, meanRainRateMs, meanIntensityMmPerHr: msToMmPerHr(meanRainRateMs),
    meanTempC: tempWeighted / span, hasRain: rainDepthM > 0,
  };
}

/** Returns the next segment boundary timestamp strictly greater than simTimeSec, or null. */
export function getNextHyetographTransitionSec(compiled: CompiledHyetograph, simTimeSec: number): number | null {
  const n = compiled.segments.length;
  if (n === 0 || simTimeSec >= compiled.totalDurationSec) return null;
  if (simTimeSec < 0) return 0;
  for (let i = 0; i < n; i++) {
    const end = compiled.endTimesSec[i]!;
    if (end > simTimeSec + 1e-12) return end;
  }
  return null;
}

export function createUniformStorm(durationSec: number, intensityMmPerHr: number, tempC = 18): StormHyetograph {
  const storm: StormHyetograph = { segments: [{ durationSec, intensityMmPerHr, tempC }] };
  validateHyetograph(storm);
  return storm;
}

/** Builds a piecewise-constant triangular design storm (rising limb -> peak -> falling limb). */
export function createTriangularStorm(
  totalDurationSec: number, peakIntensityMmPerHr: number, peakFraction = 0.4, segmentCount = 12, tempC = 18,
): StormHyetograph {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) throw new RangeError(`Invalid totalDurationSec: ${totalDurationSec}.`);
  if (!Number.isFinite(peakIntensityMmPerHr) || peakIntensityMmPerHr < 0) throw new RangeError(`Invalid peakIntensityMmPerHr: ${peakIntensityMmPerHr}.`);
  if (!Number.isFinite(peakFraction) || peakFraction <= 0 || peakFraction >= 1) throw new RangeError(`Invalid peakFraction: ${peakFraction}.`);
  if (!Number.isInteger(segmentCount) || segmentCount < 2) throw new RangeError(`Invalid segmentCount: ${segmentCount}.`);
  const segDur = totalDurationSec / segmentCount;
  const segments: HyetographSegment[] = [];
  for (let i = 0; i < segmentCount; i++) {
    const u = (i + 0.5) / segmentCount;
    const factor = u <= peakFraction ? u / peakFraction : (1 - u) / (1 - peakFraction);
    segments.push({ durationSec: segDur, intensityMmPerHr: peakIntensityMmPerHr * Math.max(0, factor), tempC });
  }
  return { segments };
}
