import { type RawDemGrid } from '../lidarDem';
import { type DefenceFaceRecordV1 } from '../scenarioTypes';
import { type GeoBbox } from './geoBbox';
import { type LonLatPoint } from './osmParser';

/** Computes the exact WGS84 bbox covered by a center-adjusted DEM crop window. */
export function computeEffectiveBbox(
  bbox: GeoBbox,
  dem: Pick<RawDemGrid, 'width' | 'height'>,
  sourceCropPx: readonly [number, number, number, number],
): GeoBbox {
  const [sx0, sy0, sx1, sy1] = sourceCropPx;
  const lonSpan = bbox.east - bbox.west;
  const latSpan = bbox.north - bbox.south;
  return {
    west: bbox.west + (sx0 / dem.width) * lonSpan,
    east: bbox.west + (sx1 / dem.width) * lonSpan,
    north: bbox.north - (sy0 / dem.height) * latSpan,
    south: bbox.north - (sy1 / dem.height) * latSpan,
  };
}

/** Projects a WGS84 [lon, lat] point into north-up grid pixel coordinates [gx, gy]. */
export function projectLonLatToGrid(
  pt: LonLatPoint,
  bbox: GeoBbox,
  nx: number,
  ny: number,
): readonly [number, number] {
  const gx = ((pt[0] - bbox.west) / Math.max(1e-12, bbox.east - bbox.west)) * nx;
  const gy = ((bbox.north - pt[1]) / Math.max(1e-12, bbox.north - bbox.south)) * ny;
  return [gx, gy];
}

function pointInPolygon(px: number, py: number, poly: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Rasterizes a WGS84 polygon ring into grid cell coordinates, with optional centroid fallback. */
export function rasterizePolygonCells(
  ring: readonly LonLatPoint[],
  bbox: GeoBbox,
  nx: number,
  ny: number,
  centroidFallback: boolean,
): Array<readonly [number, number]> {
  const poly = ring.map((pt) => projectLonLatToGrid(pt, bbox, nx, ny));
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let sumX = 0;
  let sumY = 0;
  for (const [gx, gy] of poly) {
    if (gx < minX) minX = gx;
    if (gx > maxX) maxX = gx;
    if (gy < minY) minY = gy;
    if (gy > maxY) maxY = gy;
    sumX += gx;
    sumY += gy;
  }
  const ix0 = Math.max(0, Math.floor(minX));
  const ix1 = Math.min(nx - 1, Math.floor(maxX));
  const iy0 = Math.max(0, Math.floor(minY));
  const iy1 = Math.min(ny - 1, Math.floor(maxY));
  const cells: Array<readonly [number, number]> = [];
  for (let y = iy0; y <= iy1; y++) {
    for (let x = ix0; x <= ix1; x++) {
      if (pointInPolygon(x + 0.5, y + 0.5, poly)) cells.push([x, y]);
    }
  }
  if (cells.length === 0 && centroidFallback && poly.length > 0) {
    const cx = Math.floor(sumX / poly.length);
    const cy = Math.floor(sumY / poly.length);
    if (cx >= 0 && cx < nx && cy >= 0 && cy < ny) cells.push([cx, cy]);
  }
  return cells;
}

/** Rasterizes a polygon with holes: cell centres inside the outer ring and outside every hole. */
export function rasterizePolygonWithHoles(
  ring: readonly LonLatPoint[],
  holes: ReadonlyArray<readonly LonLatPoint[]> | undefined,
  bbox: GeoBbox,
  nx: number,
  ny: number,
): Array<readonly [number, number]> {
  const cells = rasterizePolygonCells(ring, bbox, nx, ny, false);
  if (!holes || holes.length === 0 || cells.length === 0) return cells;
  const holePolys = holes.map((h) => h.map((pt) => projectLonLatToGrid(pt, bbox, nx, ny)));
  return cells.filter(([x, y]) => !holePolys.some((hp) => pointInPolygon(x + 0.5, y + 0.5, hp)));
}

/** Rasterizes a WGS84 polyline into deduplicated grid cells along all segments. */
export function rasterizePolylineCells(
  points: readonly LonLatPoint[],
  bbox: GeoBbox,
  nx: number,
  ny: number,
): Array<readonly [number, number]> {
  const seen = new Set<number>();
  const out: Array<readonly [number, number]> = [];
  const pushCell = (x: number, y: number): void => {
    if (x < 0 || x >= nx || y < 0 || y >= ny) return;
    const idx = y * nx + x;
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push([x, y]);
    }
  };
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = projectLonLatToGrid(points[i]!, bbox, nx, ny);
    const [x1, y1] = projectLonLatToGrid(points[i + 1]!, bbox, nx, ny);
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      pushCell(Math.floor(x0 + (x1 - x0) * t), Math.floor(y0 + (y1 - y0) * t));
    }
  }
  return out;
}

/** Converts a levee or floodwall polyline into cell-face barrier entries anchored to terrain bed. */
export function buildDefenceFacesFromPolyline(
  points: readonly LonLatPoint[],
  bbox: GeoBbox,
  elevation: Float32Array,
  nx: number,
  ny: number,
  heightM: number,
): DefenceFaceRecordV1[] {
  const faces: DefenceFaceRecordV1[] = [];
  const seen = new Set<string>();
  const addFace = (axis: 'x' | 'y', x: number, y: number): void => {
    if (axis === 'x' && (x < 1 || x >= nx || y < 0 || y >= ny)) return;
    if (axis === 'y' && (x < 0 || x >= nx || y < 1 || y >= ny)) return;
    const key = `${axis}:${x}:${y}`;
    if (seen.has(key)) return;
    seen.add(key);
    const zA = axis === 'x' ? elevation[y * nx + (x - 1)]! : elevation[(y - 1) * nx + x]!;
    const zB = elevation[y * nx + x]!;
    const crestM = Math.round((Math.max(zA, zB) + heightM) * 100) / 100;
    faces.push({ axis, x, y, crestM });
  };

  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = projectLonLatToGrid(points[i]!, bbox, nx, ny);
    const [x1, y1] = projectLonLatToGrid(points[i + 1]!, bbox, nx, ny);
    const dxLine = x1 - x0;
    const dyLine = y1 - y0;
    const horiz = Math.abs(dxLine) >= Math.abs(dyLine);
    const steps = Math.max(1, Math.ceil(Math.hypot(dxLine, dyLine) * 1.5));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = x0 + dxLine * t;
      const gy = y0 + dyLine * t;
      if (horiz) addFace('y', Math.floor(gx), Math.round(gy));
      else addFace('x', Math.round(gx), Math.floor(gy));
    }
  }
  return faces;
}
