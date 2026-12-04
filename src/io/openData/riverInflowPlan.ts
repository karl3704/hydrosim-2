import { type FlowGrid } from './catchmentDelineation';
import { type GeoBbox } from './geoBbox';
import { type DownstreamPlan, type PlannedInflow } from './riverBoundaries';
import { findEdgeCrossings, findMainExitCell, placeOnEdge, segmentAtBorderCell } from './riverEntries';
import { type UpstreamDem } from './upstreamDem';
import { findWallEntries } from './wallEntries';

/**
 * Plans the rivers of the online-map preview (Session 25.3): which rivers enter the map (rectangle edge from the
 * coarse overview, catchment-part walls from the fine grid) with their upstream area, and where the main river
 * leaves the map (for the downstream water level).
 */

/** Rivers with less upstream area than this [km²] entering over the rectangle edge are ditches: ignored. */
export const MIN_EDGE_RIVER_KM2 = 1;
/** Upstream parts of a catchment smaller than this [km²] (or 40 cells) are ignored at the wall. */
export const MIN_WALL_RIVER_KM2 = 0.02;

export interface RiverPlanInput {
  readonly flow: FlowGrid;
  /** WGS84 extent of the fine import grid. */
  readonly fineBbox: GeoBbox;
  readonly dxM: number;
  readonly overview: UpstreamDem | null;
  /** Catchment mask on the fine grid (catchment mode), else null (rectangle or own shape). */
  readonly mask: Uint8Array | null;
  /** Main exit cell of the catchment (catchment mode). */
  readonly catchmentMainExit: number | null;
}

export type DownstreamSite = Omit<DownstreamPlan, 'mode' | 'stageDepthM'>;

export interface RiverPlan {
  readonly inflows: readonly PlannedInflow[];
  readonly downstream: DownstreamSite | null;
  /** Catchment mode with an outlet inside the rectangle: it always drains freely (no edge boundary there). */
  readonly exitInside: boolean;
}

function mapStats(flow: FlowGrid, mask: Uint8Array | null, cellAreaKm2: number): { areaKm2: number; reliefM: number } {
  let n = 0; let lo = Number.POSITIVE_INFINITY; let hi = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < flow.filled.length; i++) {
    if (mask && mask[i] !== 1) continue;
    n++; const z = flow.filled[i]!;
    if (z < lo) lo = z;
    if (z > hi) hi = z;
  }
  return { areaKm2: n * cellAreaKm2, reliefM: n > 0 ? hi - lo : 0 };
}

export function planRivers(input: RiverPlanInput): RiverPlan {
  const { flow, fineBbox, dxM, overview, mask, catchmentMainExit } = input;
  const cellAreaKm2 = (dxM * dxM) / 1e6;
  const crossings = overview ? findEdgeCrossings(overview, fineBbox, MIN_EDGE_RIVER_KM2) : [];
  const overviewCellM = overview ? Math.sqrt(overview.cellAreaKm2) * 1000 : 0;
  const search = Math.ceil(overviewCellM / dxM) + 3;
  const edge = crossings.map((c) => ({ c, seg: placeOnEdge(flow, fineBbox, c.lon, c.lat, search) }));
  const inflows: PlannedInflow[] = [];
  const consumed = new Set<number>();

  if (mask) {
    const walls = findWallEntries(flow, mask, cellAreaKm2, Math.max(MIN_WALL_RIVER_KM2, 40 * cellAreaKm2));
    for (const w of walls) {
      let area = w.areaKm2; let relief = w.reliefM; let reachesEdge = false;
      edge.forEach((e, k) => {
        if (w.upstream[e.seg.cell] !== 1) return;
        consumed.add(k); area += e.c.areaKm2; relief = Math.max(relief, e.c.reliefM); reachesEdge ||= e.c.reachesEdge;
      });
      inflows.push({ id: `wall-${w.outsideCell}`, target: { kind: 'wall', side: w.side, cells: w.cells }, areaKm2: area, reliefM: relief, reachesEdge });
    }
  }
  edge.forEach((e, k) => {
    if (consumed.has(k)) return;
    const { seg } = e;
    if (mask) {
      let inside = false;
      for (let p = seg.rangeStart; p <= seg.rangeEnd && !inside; p++) {
        const c = seg.side === 'W' ? p * flow.nx : seg.side === 'E' ? p * flow.nx + flow.nx - 1 : seg.side === 'N' ? p : (flow.ny - 1) * flow.nx + p;
        inside = mask[c] === 1;
      }
      if (!inside) return;
    }
    inflows.push({
      id: `edge-${seg.side}-${seg.rangeStart}`, target: { kind: 'edge', segment: seg },
      areaKm2: e.c.areaKm2, reliefM: e.c.reliefM, reachesEdge: e.c.reachesEdge,
    });
  });
  inflows.sort((a, b) => b.areaKm2 - a.areaKm2);

  const exitCell = mask ? (catchmentMainExit ?? -1) : findMainExitCell(flow);
  const segment = exitCell >= 0 ? segmentAtBorderCell(flow, exitCell) : null;
  const stats = mapStats(flow, mask, cellAreaKm2);
  if (!segment) return { inflows, downstream: null, exitInside: mask !== null && exitCell >= 0 };
  const bedZ = flow.filled[segment.cell]!;
  const lengthM = 1400 * Math.max(0.01, stats.areaKm2) ** 0.6;
  const slope = Math.min(0.05, Math.max(0.0005, stats.reliefM / lengthM));
  return { inflows, downstream: { segment, bedZ, slope, mapAreaKm2: stats.areaKm2, mapReliefM: stats.reliefM }, exitInside: false };
}
