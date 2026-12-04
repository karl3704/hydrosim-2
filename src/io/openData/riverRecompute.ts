import { type BoundaryEstimate, type BoundarySpec, type TimeSeriesPoint } from '../../core/engine/computeBackend';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { ratingFromEstimate } from './riverBoundaries';
import { estimateInflowHydrograph, manualInflowSeries } from './scsRunoff';

/**
 * Keeps estimated river boundaries in step with the rain (Session 25.3): an inflow or rating stage that carries an
 * `estimate` is recomputed from it whenever the storm changes in the Weather tab, so "more rain" also means
 * "more water from upstream". Boundaries without `estimate` (own constant values, editor sources) stay as they are.
 */

export function inflowSeriesFromEstimate(e: Extract<BoundaryEstimate, { kind: 'inflow' }>, storm: StormHyetograph): readonly TimeSeriesPoint[] {
  const est = estimateInflowHydrograph({ areaKm2: e.areaKm2, reliefM: e.reliefM, cn: e.cn, storm });
  return e.manualPeakM3s !== undefined ? manualInflowSeries(e.manualPeakM3s, est) : est.series;
}

/** Returns updated boundaries for a new storm, or null when no boundary is estimated (nothing to do). */
export function recomputeEstimatedBoundaries(boundaries: readonly BoundarySpec[], storm: StormHyetograph): BoundarySpec[] | null {
  if (!boundaries.some((b) => b.estimate)) return null;
  const next = boundaries.map((b) => (b.estimate?.kind === 'inflow' ? { ...b, series: inflowSeriesFromEstimate(b.estimate, storm) } : b));
  const inflowSeries = next.filter((b) => b.type === 'inflow' && b.series).map((b) => b.series!);
  return next.map((b) => (b.estimate?.kind === 'rating' ? { ...b, series: ratingFromEstimate(inflowSeries, b.estimate, storm) } : b));
}
