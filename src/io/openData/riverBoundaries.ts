import { type BoundarySide, type BoundarySpec, type TimeSeriesPoint } from '../../core/engine/computeBackend';
import { compileBoundaries, evaluateTimeSeries } from '../../core/hydro/boundaries';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { decodeScenarioDomainMask } from '../scenarioDomain';
import { type ScenarioFileV1 } from '../scenarioTypes';
import { type EdgeSegment } from './riverEntries';
import { estimateInflowHydrograph, LARGE_RIVER_KM2, manualInflowSeries, type InflowEstimate } from './scsRunoff';

/**
 * Turns the inflow plan of the online-map preview into boundary specs (Session 25.3) — only existing types:
 * `'inflow'` on a rectangle edge or through the map wall (`wallCells`), and downstream `'open'` or `'fixed_stage'`
 * (a constant water level, or a level from a Manning rating curve of the expected outflow).
 */

export type InflowTarget =
  | { readonly kind: 'edge'; readonly segment: EdgeSegment }
  | { readonly kind: 'wall'; readonly side: BoundarySide; readonly cells: readonly number[] };

export interface PlannedInflow {
  readonly id: string;
  readonly target: InflowTarget;
  readonly areaKm2: number;
  readonly reliefM: number;
  /** Upstream area runs past the overview edge (probably larger than measured). */
  readonly reachesEdge: boolean;
}

export type DownstreamMode = 'free' | 'open' | 'stage' | 'rating';

export interface DownstreamPlan {
  readonly segment: EdgeSegment;
  readonly mode: DownstreamMode;
  /** `'stage'`: water depth above the river bed at the exit [m]. */
  readonly stageDepthM: number;
  readonly bedZ: number;
  /** Mean bed slope towards the exit (for the rating curve) [-]. */
  readonly slope: number;
  /** Area and relief of the map itself (its own runoff joins the rating discharge). */
  readonly mapAreaKm2: number;
  readonly mapReliefM: number;
}

/** "Very large river": automatic estimates are not offered, a discharge must be entered. */
export function isLargeRiver(p: Pick<PlannedInflow, 'areaKm2' | 'reachesEdge'>): boolean {
  return p.areaKm2 > LARGE_RIVER_KM2 || p.reachesEdge;
}

export function estimateFor(p: PlannedInflow, cn: number, storm: StormHyetograph): InflowEstimate | null {
  return isLargeRiver(p) ? null : estimateInflowHydrograph({ areaKm2: p.areaKm2, reliefM: p.reliefM, cn, storm });
}

/** Q(t) used for one inflow: manual peak wins; large rivers without a manual value are left out (null). */
export function inflowSeriesFor(p: PlannedInflow, cn: number, storm: StormHyetograph, manualPeakM3s: number | null): readonly TimeSeriesPoint[] | null {
  const est = estimateFor(p, cn, storm);
  if (manualPeakM3s !== null && Number.isFinite(manualPeakM3s) && manualPeakM3s >= 0) return manualInflowSeries(manualPeakM3s, est);
  return est ? est.series : null;
}

/** Pointwise sum of piecewise-linear series on the union of their knots (≤ 400 points). */
export function sumSeries(list: readonly (readonly TimeSeriesPoint[])[]): TimeSeriesPoint[] {
  const knots = [...new Set(list.flatMap((s) => s.map((p) => p.tSec)))].sort((a, b) => a - b);
  let times = knots;
  if (knots.length > 400) {
    const t1 = knots[knots.length - 1]!;
    times = Array.from({ length: 400 }, (_, k) => (k * t1) / 399);
  }
  return times.map((t) => ({ tSec: t, value: list.reduce((acc, s) => acc + evaluateTimeSeries(s, t), 0) }));
}

/** River width [m] from the peak discharge (hydraulic geometry, w ≈ 4·√Q, 2 … 200 m). */
export function channelWidthM(peakM3s: number): number {
  return Math.min(200, Math.max(2, 4 * Math.sqrt(Math.max(0, peakM3s))));
}

/** Water level η(t) [m] from a Manning normal-depth rating of a wide channel (n = 0.035). */
export function ratingStageSeries(q: readonly TimeSeriesPoint[], bedZ: number, slope: number, n = 0.035): TimeSeriesPoint[] {
  const peak = q.reduce((m, p) => Math.max(m, p.value), 0);
  const width = channelWidthM(peak);
  const s = Math.max(1e-4, slope);
  return q.map((p) => {
    const unitQ = Math.max(0, p.value) / width;
    const depth = ((unitQ * n) / Math.sqrt(s)) ** 0.6;
    return { tSec: p.tSec, value: Math.round((bedZ + depth) * 1000) / 1000 };
  });
}

function edgeSpec(seg: EdgeSegment, rest: Pick<BoundarySpec, 'type' | 'series'>): BoundarySpec {
  return { side: seg.side, rangeStart: seg.rangeStart, rangeEnd: seg.rangeEnd, ...rest };
}

/** Boundary specs for the plan (inflows first, then the downstream exit). */
export function buildRiverBoundarySpecs(
  inflows: readonly { readonly plan: PlannedInflow; readonly series: readonly TimeSeriesPoint[] }[],
  downstream: DownstreamPlan | null, cn: number, storm: StormHyetograph,
): BoundarySpec[] {
  const specs: BoundarySpec[] = inflows.map(({ plan, series }) => (plan.target.kind === 'edge'
    ? edgeSpec(plan.target.segment, { type: 'inflow', series })
    : { side: plan.target.side, rangeStart: 0, rangeEnd: 0, type: 'inflow', series, wallCells: [...plan.target.cells] }));
  if (!downstream || downstream.mode === 'free') return specs;
  if (downstream.mode === 'open') return [...specs, edgeSpec(downstream.segment, { type: 'open' })];
  if (downstream.mode === 'stage') {
    return [...specs, edgeSpec(downstream.segment, { type: 'fixed_stage', series: [{ tSec: 0, value: downstream.bedZ + Math.max(0, downstream.stageDepthM) }] })];
  }
  const local = estimateInflowHydrograph({ areaKm2: downstream.mapAreaKm2, reliefM: downstream.mapReliefM, cn, storm });
  const qOut = sumSeries([local.series, ...inflows.map((f) => f.series)]);
  return [...specs, edgeSpec(downstream.segment, { type: 'fixed_stage', series: ratingStageSeries(qOut, downstream.bedZ, downstream.slope) })];
}

/**
 * Appends the specs to a built scenario. Specs that cannot act on this map (an edge segment entirely outside the
 * map shape, a wall entry that is no longer on the wall) are dropped and counted.
 */
export function applyRiverBoundaries(s: ScenarioFileV1, specs: readonly BoundarySpec[]): { scenario: ScenarioFileV1; dropped: number } {
  const { nx, ny } = s.grid;
  const mask = s.domain ? decodeScenarioDomainMask(s.domain, nx * ny) : null;
  const kept: BoundarySpec[] = [];
  for (const spec of specs) {
    try {
      compileBoundaries(s.grid, [spec], mask);
      if (mask && spec.wallCells === undefined) {
        let any = false;
        for (let p = spec.rangeStart; p <= spec.rangeEnd && !any; p++) {
          const c = spec.side === 'W' ? p * nx : spec.side === 'E' ? p * nx + nx - 1 : spec.side === 'N' ? p : (ny - 1) * nx + p;
          any = mask[c] === 1;
        }
        if (!any) continue;
      }
      kept.push(spec);
    } catch { /* not applicable on this map: dropped */ }
  }
  return { scenario: kept.length > 0 ? { ...s, boundaries: [...s.boundaries, ...kept] } : s, dropped: specs.length - kept.length };
}
