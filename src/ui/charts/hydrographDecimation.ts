import { HYDROGRAPH_RAIN_EQ_EPS, type HydrographSample } from './hydrographTypes';

/**
 * Shape-preserving decimation for the bounded live hydrograph store.
 *
 * Both the tail-coalescing rule and the 2:1 compaction pass decide which samples to drop by
 * measuring how far a candidate deviates from the straight chord between its neighbours
 * (a "largest-triangle" criterion), normalized per gauge by that gauge's own discharge scale.
 * This keeps corners such as the last dry sample before a sudden rise, short dips, and
 * plateaus, which a pure max-Q selection would turn into misleading straight ramps.
 */

/** Relative per-gauge chord deviation below which a tail sample is considered redundant. */
export const HYDROGRAPH_TAIL_REDUNDANCY_TOL = 0.01;

/** Per-gauge discharge normalization scales (max |Q| over the provided samples, floored). */
export type DischargeScales = Readonly<Record<string, number>>;

const MIN_SCALE_M3S = 1e-3;

export function computeDischargeScales(samples: readonly HydrographSample[]): DischargeScales {
  const scales: Record<string, number> = {};
  for (const s of samples) {
    for (const [id, reading] of Object.entries(s.gauges)) {
      const q = reading.dischargeM3s;
      if (!(id in scales) || q > scales[id]!) scales[id] = q;
    }
  }
  for (const id of Object.keys(scales)) scales[id] = Math.max(MIN_SCALE_M3S, scales[id]!);
  return scales;
}

function chordValue(t: number, t0: number, v0: number, t1: number, v1: number): number {
  const span = t1 - t0;
  if (!(span > 1e-9)) return v0;
  return v0 + ((t - t0) / span) * (v1 - v0);
}

/**
 * Largest normalized deviation of `mid` from the chord `prev -> next` over all gauges,
 * plus a rain-change term so rainfall step transitions are never silently smoothed away.
 */
export function chordDeviation(
  prev: HydrographSample,
  mid: HydrographSample,
  next: HydrographSample,
  scales: DischargeScales,
): number {
  let worst = 0;
  for (const [id, reading] of Object.entries(mid.gauges)) {
    const scale = scales[id] ?? MIN_SCALE_M3S;
    const q0 = prev.gauges[id]?.dischargeM3s ?? reading.dischargeM3s;
    const q1 = next.gauges[id]?.dischargeM3s ?? reading.dischargeM3s;
    const expected = chordValue(mid.simTimeSec, prev.simTimeSec, q0, next.simTimeSec, q1);
    const dev = Math.abs(reading.dischargeM3s - expected) / scale;
    if (dev > worst) worst = dev;
  }
  if (Math.abs(mid.rainMmPerHr - prev.rainMmPerHr) > HYDROGRAPH_RAIN_EQ_EPS) worst += 1;
  return worst;
}

/**
 * True when replacing `tail` by `incoming` loses no visible shape: the tail lies on the
 * chord `anchor -> incoming` (within tolerance) and carries no rainfall transition.
 */
export function isTailRedundant(
  anchor: HydrographSample,
  tail: HydrographSample,
  incoming: HydrographSample,
  scales: DischargeScales,
  tol = HYDROGRAPH_TAIL_REDUNDANCY_TOL,
): boolean {
  return chordDeviation(anchor, tail, incoming, scales) <= tol;
}

/**
 * Shape-preserving 2:1 compaction keeping memory strictly bounded over multi-day runs.
 * First and last samples and all pinned times (peaks, peak-rain plateau edges) are always kept;
 * from every other pair the sample deviating most from its neighbour chord survives.
 */
export function compactHydrographSamples(
  samples: readonly HydrographSample[],
  pinnedTimes: ReadonlySet<number>,
): HydrographSample[] {
  if (samples.length <= 4) return [...samples];
  const scales = computeDischargeScales(samples);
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
      const prev = out[out.length - 1]!;
      const next = samples[i + 2]!;
      const aDev = chordDeviation(prev, a, next, scales);
      const bDev = chordDeviation(prev, b, next, scales);
      out.push(bDev > aDev + 1e-12 ? b : a);
    }
  }
  out.push(samples[lastIdx]!);
  return out;
}
