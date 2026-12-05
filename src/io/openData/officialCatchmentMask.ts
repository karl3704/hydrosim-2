import { type GeoBbox } from './geoBbox';
import { projectLonLatToGrid } from './osmGeometry';
import { rasterizePolygonMask, type PolygonPoint } from '../polygonMask';
import { type LonLatRing, type OfficialPart } from './officialCatchments';

/**
 * Projects official catchment polygons onto the exact import grid (Session 26). Uses the same linear
 * lon/lat → cell mapping as the OSM rasterizer and the map-shape cut-out, so all layers line up.
 */

/** Rings of one polygon → 0/1 mask on an nx × ny grid over `bbox` (cell centres, even-odd rule over all rings). */
export function rasterizeLonLatRings(rings: readonly LonLatRing[], bbox: GeoBbox, nx: number, ny: number): Uint8Array {
  const out = new Uint8Array(nx * ny);
  for (const ring of rings) {
    const poly: PolygonPoint[] = ring.map((p) => projectLonLatToGrid(p, bbox, nx, ny));
    const m = rasterizePolygonMask(nx, ny, poly);
    for (let i = 0; i < out.length; i++) out[i] = out[i]! ^ m[i]!;
  }
  return out;
}

export interface OfficialPartLabels {
  /** Part index per cell, or -1 where no official part lies. */
  readonly labels: Int32Array;
  /** Cells per part on this grid. */
  readonly sizes: Int32Array;
  readonly count: number;
}

export function labelOfficialParts(parts: readonly OfficialPart[], bbox: GeoBbox, nx: number, ny: number): OfficialPartLabels {
  const labels = new Int32Array(nx * ny).fill(-1);
  const sizes = new Int32Array(parts.length);
  parts.forEach((part, k) => {
    const m = rasterizeLonLatRings(part.rings, bbox, nx, ny);
    for (let i = 0; i < m.length; i++) if (m[i] === 1) labels[i] = k;
  });
  for (let i = 0; i < labels.length; i++) if (labels[i]! >= 0) sizes[labels[i]!]!++;
  return { labels, sizes, count: parts.length };
}

/**
 * Keeps the 4-connected region of `mask` that overlaps `prefer` the most (or the largest region when
 * `prefer` is null). A map with two separate islands would have no single outlet.
 */
export function keepMainRegion(mask: Uint8Array, nx: number, ny: number, prefer: Uint8Array | null): Uint8Array {
  const comp = new Int32Array(mask.length).fill(-1);
  const stack: number[] = [];
  let best = -1; let bestScore = -1; let n = 0;
  for (let s = 0; s < mask.length; s++) {
    if (mask[s] !== 1 || comp[s] !== -1) continue;
    let score = 0;
    comp[s] = n; stack.push(s);
    while (stack.length > 0) {
      const i = stack.pop()!;
      score += prefer ? prefer[i]! * 1e6 + 1 : 1;
      const x = i % nx;
      const nb = [x > 0 ? i - 1 : -1, x + 1 < nx ? i + 1 : -1, i >= nx ? i - nx : -1, i + nx < nx * ny ? i + nx : -1];
      for (const j of nb) if (j >= 0 && mask[j] === 1 && comp[j] === -1) { comp[j] = n; stack.push(j); }
    }
    if (score > bestScore) { bestScore = score; best = n; }
    n++;
  }
  const out = new Uint8Array(mask.length);
  if (best >= 0) for (let i = 0; i < out.length; i++) out[i] = comp[i] === best ? 1 : 0;
  return out;
}

export interface SnappedCatchment {
  readonly mask: Uint8Array;
  /** Official parts that make up the map. */
  readonly partCount: number;
}

/**
 * Baden-Württemberg: the official basins have no upstream links, so the catchment computed from the terrain
 * picks them — every part with at least `minShare` of its grid cells inside the computed catchment joins.
 * The result is only accepted when it still holds the outlet (within 2 cells) and covers at least half of the
 * computed area (it can never exceed 2×: every kept part is at least half inside). Live check (Elztal, 2026-12-05): on small maps the official parts are
 * about as large as the whole map, and some are strips along the main river ("Zwischengebiet") — snapping
 * to them would cut the outlet off. Returns null then; the caller keeps the computed boundary.
 */
export function snapToOfficialParts(
  computed: Uint8Array, parts: OfficialPartLabels, nx: number, ny: number, outletCell: number, minShare = 0.5,
): SnappedCatchment | null {
  const inside = new Int32Array(parts.count);
  let computedCells = 0;
  for (let i = 0; i < computed.length; i++) {
    if (computed[i] !== 1) continue;
    computedCells++;
    const l = parts.labels[i]!;
    if (l >= 0) inside[l]!++;
  }
  const keep = new Uint8Array(parts.count);
  let partCount = 0;
  for (let k = 0; k < parts.count; k++) {
    if (parts.sizes[k]! > 0 && inside[k]! >= minShare * parts.sizes[k]!) { keep[k] = 1; partCount++; }
  }
  if (partCount === 0 || computedCells === 0) return null;
  const union = new Uint8Array(computed.length);
  for (let i = 0; i < union.length; i++) { const l = parts.labels[i]!; if (l >= 0 && keep[l] === 1) union[i] = 1; }
  const mask = keepMainRegion(union, nx, ny, computed);
  let cells = 0;
  for (let i = 0; i < mask.length; i++) cells += mask[i]!;
  if (cells < 0.5 * computedCells || !nearMask(mask, nx, ny, outletCell, 2)) return null;
  return { mask, partCount };
}

function nearMask(mask: Uint8Array, nx: number, ny: number, cell: number, radius: number): boolean {
  const cx = cell % nx; const cy = Math.floor(cell / nx);
  for (let y = Math.max(0, cy - radius); y <= Math.min(ny - 1, cy + radius); y++) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(nx - 1, cx + radius); x++) if (mask[y * nx + x] === 1) return true;
  }
  return false;
}

/**
 * Plausibility of an official basin against the computed catchment (USA). Live check (Boulder, 2026-12-05):
 * a small tributary that is not in the NHDPlus network gets the basin of the next larger river (44 km² for a
 * 2.2 km² stream). Accepted only within 0.25–4× of the computed area; otherwise the computed one stays.
 */
export function basinFitsComputed(basin: Uint8Array, computed: Uint8Array): boolean {
  let b = 0; let c = 0;
  for (let i = 0; i < basin.length; i++) { b += basin[i]!; c += computed[i]!; }
  return c > 0 && b >= 0.25 * c && b <= 4 * c;
}

/** One-part label raster of a mask (to draw an official outline as a comparison line). */
export function maskToLabels(mask: Uint8Array): OfficialPartLabels {
  const labels = new Int32Array(mask.length);
  let size = 0;
  for (let i = 0; i < mask.length; i++) { labels[i] = mask[i] === 1 ? 0 : -1; size += mask[i]!; }
  return { labels, sizes: Int32Array.of(size), count: 1 };
}

/** USA: the NLDI basin polygon on the grid (largest connected region, preferring the computed catchment). */
export function officialBasinMask(part: OfficialPart, bbox: GeoBbox, nx: number, ny: number, computed: Uint8Array | null): Uint8Array {
  return keepMainRegion(rasterizeLonLatRings(part.rings, bbox, nx, ny), nx, ny, computed);
}

/** Centre of a grid cell → [lon, lat] (inverse of the linear projection above). */
export function cellToLonLat(cell: number, bbox: GeoBbox, nx: number, ny: number): readonly [number, number] {
  const x = cell % nx; const y = Math.floor(cell / nx);
  return [bbox.west + ((x + 0.5) / nx) * (bbox.east - bbox.west), bbox.north - ((y + 0.5) / ny) * (bbox.north - bbox.south)];
}
