import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { D8_DX, D8_DY, NO_FLOW, type FlowGrid } from './catchmentDelineation';

/** Rows/columns between the river entry and the measuring line (just inside the map, past the inflow faces). */
const GAUGE_INSET = 2;
/** Extra cells on both ends of the line, so a river that shifts sideways is still caught. */
const GAUGE_PAD = 2;
/** D8 steps from the entry down the river to the measuring line, and the line's half length (flow-grid mode). */
const FLOW_STEPS = 3;
const FLOW_HALF_SPAN = 3;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Automatic gauge for a river inflow (Session 25.4): a straight line a few cells inside the map, parallel to the
 * entry, `+Q` = water coming in. It makes the inflow visible as its own curve in the runoff hydrograph — measured
 * by the simulation, so it shows what really arrives (the prescribed series may be partly stored or spilled).
 * Returns null for non-inflow specs.
 */
export function riverInflowGauge(
  spec: BoundarySpec, nx: number, ny: number, n: number, flow?: FlowGrid,
): GaugeStationSpec | null {
  if (spec.type !== 'inflow') return null;
  if (flow && flow.nx === nx && flow.ny === ny) {
    const onFlow = flowLineGauge(spec, flow, n);
    if (onFlow) return onFlow;
  }
  const horizontal = spec.side === 'N' || spec.side === 'S';
  let lo: number; let hi: number; let entry: number;
  if (spec.wallCells !== undefined && spec.wallCells.length > 0) {
    const along = spec.wallCells.map((c) => (horizontal ? c % nx : Math.floor(c / nx)));
    const across = spec.wallCells.map((c) => (horizontal ? Math.floor(c / nx) : c % nx));
    lo = Math.min(...along); hi = Math.max(...along);
    // The innermost entry cell: water from every entry cell has crossed the line once it is past this one.
    entry = spec.side === 'S' || spec.side === 'E' ? Math.min(...across) : Math.max(...across);
  } else {
    lo = spec.rangeStart; hi = spec.rangeEnd;
    entry = spec.side === 'S' ? ny - 1 : spec.side === 'E' ? nx - 1 : 0;
  }
  const max = horizontal ? nx - 1 : ny - 1;
  const a = clamp(lo - GAUGE_PAD, 0, max); const b = clamp(hi + GAUGE_PAD, 0, max);
  const base = { id: `river-inflow-${n}`, labelKey: `gauge.riverInflow.${spec.side}` };
  // Face index f lies between cells f-1 and f (see compileGauge); +Q north for a.x < b.x, +Q east for a.y <= b.y.
  switch (spec.side) {
    case 'S': { const f = clamp(entry - GAUGE_INSET, 1, ny - 1); return { ...base, cellsA: [a, f], cellsB: [b, f] }; }
    case 'N': { const f = clamp(entry + GAUGE_INSET + 1, 1, ny - 1); return { ...base, cellsA: [b, f], cellsB: [a, f] }; }
    case 'W': { const f = clamp(entry + GAUGE_INSET + 1, 1, nx - 1); return { ...base, cellsA: [f, a], cellsB: [f, b] }; }
    default: { const f = clamp(entry - GAUGE_INSET, 1, nx - 1); return { ...base, cellsA: [f, b], cellsB: [f, a] }; }
  }
}

function entryCells(spec: BoundarySpec, nx: number, ny: number): number[] {
  if (spec.wallCells !== undefined) return [...spec.wallCells];
  const out: number[] = [];
  for (let p = spec.rangeStart; p <= spec.rangeEnd; p++) {
    out.push(spec.side === 'W' ? p * nx : spec.side === 'E' ? p * nx + nx - 1 : spec.side === 'N' ? p : (ny - 1) * nx + p);
  }
  return out;
}

/**
 * Follows the river: from the entry cell with the largest upstream area a few D8 steps downstream, then a short
 * line across the flow there (+Q downstream). Works for diagonal catchment walls, where water runs along the wall.
 */
function flowLineGauge(spec: BoundarySpec, flow: FlowGrid, n: number): GaugeStationSpec | null {
  const { nx, ny, acc, dir } = flow;
  const cells = entryCells(spec, nx, ny);
  if (cells.length === 0) return null;
  let c = cells.reduce((best, i) => (acc[i]! > acc[best]! ? i : best), cells[0]!);
  for (let s = 0; s < FLOW_STEPS; s++) {
    const k = dir[c]!;
    if (k === NO_FLOW) break;
    const x = (c % nx) + D8_DX[k]!; const y = Math.floor(c / nx) + D8_DY[k]!;
    if (x < 0 || y < 0 || x >= nx || y >= ny) break;
    c = y * nx + x;
  }
  const k = dir[c]!;
  if (k === NO_FLOW) return null;
  const cx = c % nx; const cy = Math.floor(c / nx);
  const ddx = D8_DX[k]!; const ddy = D8_DY[k]!;
  const base = { id: `river-inflow-${n}`, labelKey: `gauge.riverInflow.${spec.side}` };
  if (ddx !== 0) {
    // Vertical line on the X-face between c and its downstream neighbour; +Q east when a.y <= b.y.
    const f = clamp(ddx > 0 ? cx + 1 : cx, 1, nx - 1);
    const y0 = clamp(cy - FLOW_HALF_SPAN, 0, ny - 1); const y1 = clamp(cy + FLOW_HALF_SPAN, 0, ny - 1);
    return ddx > 0 ? { ...base, cellsA: [f, y0], cellsB: [f, y1] } : { ...base, cellsA: [f, y1], cellsB: [f, y0] };
  }
  // Horizontal line on the Y-face; +Q north when a.x < b.x.
  const f = clamp(ddy > 0 ? cy + 1 : cy, 1, ny - 1);
  const x0 = clamp(cx - FLOW_HALF_SPAN, 0, nx - 1); const x1 = clamp(cx + FLOW_HALF_SPAN, 0, nx - 1);
  return ddy > 0 ? { ...base, cellsA: [x1, f], cellsB: [x0, f] } : { ...base, cellsA: [x0, f], cellsB: [x1, f] };
}
