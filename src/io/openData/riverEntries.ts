import { type BoundarySide } from '../../core/engine/computeBackend';
import { NO_FLOW, receiverOf, type FlowGrid } from './catchmentDelineation';
import { latToTileY, tileYToLat, type GeoBbox } from './geoBbox';
import { lonLatToOverviewPx, type UpstreamDem } from './upstreamDem';

/**
 * Where do rivers cross the edge of the simulated rectangle (Session 25.3)? Crossings into the map are found on
 * the coarse overview (their upstream area lies outside the download); they are then placed on the fine import
 * grid as a short `'inflow'` edge segment around the lowest border cell. The main exit is found on the fine grid.
 */

export interface EdgeCrossing {
  readonly lon: number;
  readonly lat: number;
  /** Upstream area outside the map that drains in here without crossing the map first [km²]. */
  readonly areaKm2: number;
  readonly reliefM: number;
  /** The upstream area reaches the edge of the overview → it is larger than measured. */
  readonly reachesEdge: boolean;
}

export interface EdgeSegment {
  readonly side: BoundarySide;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  /** Fine grid cell at the centre (lowest point) of the segment. */
  readonly cell: number;
}

const MERGE_RADIUS_PX = 4;
const SEGMENT_HEAD_M = 1;
const SEGMENT_HALF_MAX = 8;

/** Rivers entering the map rectangle, largest first (at most `maxCount`, each ≥ `minAreaKm2`). */
export function findEdgeCrossings(up: UpstreamDem, mapBbox: GeoBbox, minAreaKm2 = 1, maxCount = 8): EdgeCrossing[] {
  const { nx, ny, dir, order, filled } = up.grid;
  const [x0, y0] = lonLatToOverviewPx(up, mapBbox.west, mapBbox.north);
  const [x1, y1] = lonLatToOverviewPx(up, mapBbox.east, mapBbox.south);
  const inside = (i: number): boolean => {
    const cx = (i % nx) + 0.5; const cy = Math.floor(i / nx) + 0.5;
    return cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1;
  };
  // Outside-only accumulation: flow that already passed through the map is not counted twice.
  const accOut = new Float64Array(nx * ny);
  const found: { i: number; r: number; acc: number }[] = [];
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    if (inside(i)) continue;
    accOut[i]! += 1;
    const r = receiverOf(dir, nx, i);
    if (r < 0) continue;
    if (inside(r)) found.push({ i, r, acc: accOut[i]! });
    else accOut[r]! += accOut[i]!;
  }
  found.sort((a, b) => b.acc - a.acc);
  const kept: { i: number; r: number; acc: number }[] = [];
  for (const f of found) {
    if (f.acc * up.cellAreaKm2 < minAreaKm2 || kept.length >= maxCount) break;
    const fx = f.r % nx; const fy = Math.floor(f.r / nx);
    if (kept.some((k) => Math.max(Math.abs((k.r % nx) - fx), Math.abs(Math.floor(k.r / nx) - fy)) <= MERGE_RADIUS_PX)) continue;
    kept.push(f);
  }
  const yN = latToTileY(up.bbox.north, up.zoom); const yS = latToTileY(up.bbox.south, up.zoom);
  return kept.map(({ i, r, acc }) => {
    const px = ((i % nx) + (r % nx)) / 2 + 0.5; const py = (Math.floor(i / nx) + Math.floor(r / nx)) / 2 + 0.5;
    return {
      lon: up.bbox.west + (px / nx) * (up.bbox.east - up.bbox.west),
      lat: tileYToLat(yN + (py / ny) * (yS - yN), up.zoom),
      areaKm2: acc * up.cellAreaKm2,
      reliefM: Math.max(0, up.maxUpstreamZ[i]! - filled[r]!),
      reachesEdge: up.reachesEdge[i] === 1,
    };
  });
}

function borderCell(side: BoundarySide, nx: number, ny: number, p: number): number {
  if (side === 'W') return p * nx;
  if (side === 'E') return p * nx + nx - 1;
  return side === 'N' ? p : (ny - 1) * nx + p;
}

/** Segment of valley-floor border cells (≤ 1 m above the lowest, ≤ 8 cells either side) around `p0`. */
function segmentAround(grid: FlowGrid, side: BoundarySide, p0: number): EdgeSegment {
  const { nx, ny, filled } = grid;
  const len = side === 'N' || side === 'S' ? nx : ny;
  const z0 = filled[borderCell(side, nx, ny, p0)]!;
  let a = p0; let b = p0;
  while (a > 0 && p0 - a < SEGMENT_HALF_MAX && filled[borderCell(side, nx, ny, a - 1)]! <= z0 + SEGMENT_HEAD_M) a--;
  while (b < len - 1 && b - p0 < SEGMENT_HALF_MAX && filled[borderCell(side, nx, ny, b + 1)]! <= z0 + SEGMENT_HEAD_M) b++;
  return { side, rangeStart: a, rangeEnd: b, cell: borderCell(side, nx, ny, p0) };
}

/** Places a crossing (WGS84) on the fine grid: nearest edge, lowest border cell within `searchCells`. */
export function placeOnEdge(grid: FlowGrid, fineBbox: GeoBbox, lon: number, lat: number, searchCells: number): EdgeSegment {
  const { nx, ny, filled } = grid;
  const gx = ((lon - fineBbox.west) / (fineBbox.east - fineBbox.west)) * nx;
  const gy = ((fineBbox.north - lat) / (fineBbox.north - fineBbox.south)) * ny;
  const d: [BoundarySide, number][] = [['W', Math.abs(gx)], ['E', Math.abs(nx - gx)], ['N', Math.abs(gy)], ['S', Math.abs(ny - gy)]];
  d.sort((p, q) => p[1] - q[1]);
  const side = d[0]![0];
  const len = side === 'N' || side === 'S' ? nx : ny;
  const along = Math.min(len - 1, Math.max(0, Math.floor(side === 'N' || side === 'S' ? gx : gy)));
  let best = along; let bestZ = Number.POSITIVE_INFINITY;
  for (let p = Math.max(0, along - searchCells); p <= Math.min(len - 1, along + searchCells); p++) {
    const z = filled[borderCell(side, nx, ny, p)]!;
    if (z < bestZ) { bestZ = z; best = p; }
  }
  return segmentAround(grid, side, best);
}

/** Edge segment around a border cell (e.g. a catchment's main exit on the rectangle edge), or null if interior. */
export function segmentAtBorderCell(grid: FlowGrid, cell: number): EdgeSegment | null {
  const { nx, ny } = grid;
  const x = cell % nx; const y = Math.floor(cell / nx);
  if (x === 0) return segmentAround(grid, 'W', y);
  if (x === nx - 1) return segmentAround(grid, 'E', y);
  if (y === 0) return segmentAround(grid, 'N', x);
  if (y === ny - 1) return segmentAround(grid, 'S', x);
  return null;
}

/** Border cell draining off the grid with the largest upstream area (the river leaves the map here). */
export function findMainExitCell(grid: FlowGrid, mask: Uint8Array | null = null): number {
  const { nx, ny, dir, acc } = grid;
  let best = -1; let bestAcc = 0;
  for (let i = 0; i < nx * ny; i++) {
    if (dir[i] !== NO_FLOW || (mask && mask[i] !== 1)) continue;
    const x = i % nx; const y = Math.floor(i / nx);
    if (x !== 0 && y !== 0 && x !== nx - 1 && y !== ny - 1) continue;
    if (acc[i]! > bestAcc) { bestAcc = acc[i]!; best = i; }
  }
  return best;
}
