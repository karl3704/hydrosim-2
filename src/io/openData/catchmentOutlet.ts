import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { MAX_DOMAIN_OUTLET_CELLS, encodeScenarioDomain } from '../scenarioDomain';
import { type ScenarioFileV1 } from '../scenarioTypes';
import { D8_DX, D8_DY, NO_FLOW, receiverOf, type FlowGrid } from './catchmentDelineation';

/**
 * Turns a catchment mask into a simulator map (Session 25.2): the divide becomes a closed wall, the cells where
 * the D8 flow leaves the area become an open outfall (the outlet), and an automatic gauge measures the outlet.
 */
export interface CatchmentOutlet {
  /** Outside cells touching the mask that stay open (sorted, ≤ `MAX_DOMAIN_OUTLET_CELLS`). */
  readonly outletCells: readonly number[];
  /** Inside cell with the largest upstream area whose flow leaves the mask (the main outlet), -1 if none. */
  readonly mainExit: number;
  /** Gauge across the main outlet, or null when the mask has no exit at all. */
  readonly gauge: GaugeStationSpec | null;
  /** Inside cells on the rectangle border (other than at the main outlet): the area is probably cut off there. */
  readonly borderCells: number;
  readonly insideCells: number;
}

/** Ring cells near the main outlet up to this Chebyshev distance stay open if they lie in the valley floor. */
const OUTLET_WIDEN_CELLS = 2;
/** …and at most this much above the outlet cell [m]. */
const OUTLET_WIDEN_HEAD_M = 1;
const GAUGE_HALF_SPAN = 3;

function isRing(mask: Uint8Array, nx: number, ny: number, i: number): boolean {
  if (mask[i] !== 0) return false;
  const x = i % nx; const y = (i - x) / nx;
  return (x > 0 && mask[i - 1] === 1) || (x < nx - 1 && mask[i + 1] === 1) ||
    (y > 0 && mask[i - nx] === 1) || (y < ny - 1 && mask[i + nx] === 1);
}

function clamp(v: number, lo: number, hi: number): number { return v < lo ? lo : v > hi ? hi : v; }

/**
 * Gauge on the faces through which water enters the main exit cell from upstream (perpendicular to its D8 step,
 * +Q = outflow). Everything that reaches the open outlet cells around the exit crosses this line first.
 */
function outletGauge(grid: FlowGrid, exit: number): GaugeStationSpec {
  const { nx, ny, dir } = grid;
  const ex = exit % nx; const ey = (exit - ex) / nx;
  let k = dir[exit]!;
  if (k === NO_FLOW) k = ex === 0 ? 4 : ex === nx - 1 ? 0 : ey === 0 ? 6 : 2; // off-grid exit: towards its border
  const ddx = D8_DX[k]!; const ddy = D8_DY[k]!;
  const base = { id: 'catchment-outlet', labelKey: 'gauge.catchmentOutlet' };
  if (ddx !== 0) {
    // Vertical transect on the X-face between the exit and its upstream neighbour; +Q east if a.y <= b.y.
    const fx = clamp(ddx > 0 ? ex : ex + 1, 1, nx - 1);
    const y0 = clamp(ey - GAUGE_HALF_SPAN, 0, ny - 1); const y1 = clamp(ey + GAUGE_HALF_SPAN, 0, ny - 1);
    return ddx > 0 ? { ...base, cellsA: [fx, y0], cellsB: [fx, y1] } : { ...base, cellsA: [fx, y1], cellsB: [fx, y0] };
  }
  // Horizontal transect on the Y-face; +Q north if a.x < b.x, so a southward outlet runs east → west.
  const fy = clamp(ddy > 0 ? ey : ey + 1, 1, ny - 1);
  const x0 = clamp(ex - GAUGE_HALF_SPAN, 0, nx - 1); const x1 = clamp(ex + GAUGE_HALF_SPAN, 0, nx - 1);
  return ddy > 0 ? { ...base, cellsA: [x1, fy], cellsB: [x0, fy] } : { ...base, cellsA: [x0, fy], cellsB: [x1, fy] };
}

/** Finds the outlet of a catchment mask on its flow grid. */
export function computeCatchmentOutlet(grid: FlowGrid, mask: Uint8Array): CatchmentOutlet {
  const { nx, ny, dir, acc, filled } = grid;
  const open = new Map<number, number>(); // ring cell → upstream area of the exit draining into it
  let mainExit = -1; let mainAcc = -1; let insideCells = 0; let border = 0;
  const addOpen = (cell: number, a: number): void => {
    if (cell >= 0 && isRing(mask, nx, ny, cell)) open.set(cell, Math.max(open.get(cell) ?? 0, a));
  };
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== 1) continue;
    insideCells++;
    const x = i % nx; const y = (i - x) / nx;
    const onBorder = x === 0 || y === 0 || x === nx - 1 || y === ny - 1;
    if (onBorder) border++;
    const r = receiverOf(dir, nx, i);
    if (r >= 0 && mask[r] === 1) continue;
    const a = acc[i]!;
    if (a > mainAcc) { mainAcc = a; mainExit = i; }
    if (r < 0) continue;
    addOpen(r, a);
    const k = dir[i]!;
    // A diagonal step passes a corner: open the orthogonal outside cells too so water is never trapped there.
    if (D8_DX[k] !== 0 && D8_DY[k] !== 0) { addOpen(y * nx + x + D8_DX[k]!, a); addOpen((y + D8_DY[k]!) * nx + x, a); }
  }
  if (mainExit >= 0) {
    const ex = mainExit % nx; const ey = (mainExit - ex) / nx;
    const zOut = filled[mainExit]!;
    for (let y = Math.max(0, ey - OUTLET_WIDEN_CELLS - 1); y <= Math.min(ny - 1, ey + OUTLET_WIDEN_CELLS + 1); y++) {
      for (let x = Math.max(0, ex - OUTLET_WIDEN_CELLS - 1); x <= Math.min(nx - 1, ex + OUTLET_WIDEN_CELLS + 1); x++) {
        const i = y * nx + x;
        if (filled[i]! <= zOut + OUTLET_WIDEN_HEAD_M) addOpen(i, mainAcc);
      }
    }
    const mx = mainExit % nx; const my = (mainExit - mx) / nx;
    if (mx === 0 || my === 0 || mx === nx - 1 || my === ny - 1) border--;
  }
  const ranked = [...open.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, MAX_DOMAIN_OUTLET_CELLS);
  return {
    outletCells: ranked.map(([c]) => c).sort((a, b) => a - b),
    mainExit,
    gauge: mainExit >= 0 ? outletGauge(grid, mainExit) : null,
    borderCells: Math.max(0, border),
    insideCells,
  };
}

/**
 * Cuts a freshly built open-data scenario to a catchment: closed divide + open outlet, the outlet gauge first,
 * other gauges kept only if their transect touches the catchment. The mask must be on the scenario grid.
 */
export function applyCatchmentToScenario(s: ScenarioFileV1, mask: Uint8Array, outlet: CatchmentOutlet): ScenarioFileV1 {
  const { nx } = s.grid;
  if (mask.length !== nx * s.grid.ny) throw new RangeError('Catchment mask does not match the scenario grid.');
  const domain = encodeScenarioDomain(mask, 'wall', outlet.outletCells);
  const touches = (g: GaugeStationSpec): boolean => {
    const steps = Math.max(Math.abs(g.cellsB[0] - g.cellsA[0]), Math.abs(g.cellsB[1] - g.cellsA[1]), 1);
    for (let k = 0; k <= steps; k++) {
      const x = Math.round(g.cellsA[0] + ((g.cellsB[0] - g.cellsA[0]) * k) / steps);
      const y = Math.round(g.cellsA[1] + ((g.cellsB[1] - g.cellsA[1]) * k) / steps);
      if (mask[y * nx + x] === 1) return true;
    }
    return false;
  };
  const kept = s.gauges.filter((g) => g.id !== 'catchment-outlet' && g.id !== 'lidar-outlet' && touches(g));
  const gauges = outlet.gauge ? [outlet.gauge, ...kept] : kept;
  return domain ? { ...s, gauges, domain } : { ...s, gauges };
}
