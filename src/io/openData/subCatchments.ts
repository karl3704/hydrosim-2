import { receiverOf, type FlowGrid } from './catchmentDelineation';

/**
 * Computed sub-catchments (Session 25.2): the stream network is every cell draining at least `thresholdCells` cells;
 * it is cut into links at sources and confluences, and every cell belongs to the link it first drains into.
 * Cells that leave the grid before reaching any stream get `NO_SUB_CATCHMENT` (small slopes at the map edge).
 */
export const NO_SUB_CATCHMENT = -1;

export interface SubCatchmentPartition {
  /** Link id per cell, or `NO_SUB_CATCHMENT`. */
  readonly labels: Int32Array;
  readonly count: number;
  /** Cells per link. */
  readonly sizes: Int32Array;
  /** Most downstream cell of each link (its outlet). */
  readonly outlets: Int32Array;
  /** 1 = stream cell at this threshold (for drawing the network). */
  readonly stream: Uint8Array;
}

/** Splits the map into stream-link catchments for a minimum upstream area of `thresholdCells`. */
export function partitionSubCatchments(grid: FlowGrid, thresholdCells: number): SubCatchmentPartition {
  const { nx, ny, dir, acc, order } = grid;
  const n = nx * ny;
  const threshold = Math.max(2, Math.floor(thresholdCells));
  const stream = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (acc[i]! >= threshold) stream[i] = 1;

  // Stream donors per stream cell decide where a new link starts (source: 0 donors, confluence: ≥ 2 donors).
  const streamDonors = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (stream[i] === 0) continue;
    const r = receiverOf(dir, nx, i);
    if (r >= 0) streamDonors[r]!++;
  }
  const labels = new Int32Array(n).fill(NO_SUB_CATCHMENT);
  const outletsList: number[] = [];
  // Upstream → downstream: a stream cell with exactly one stream donor continues the donor's link.
  const singleDonorLabel = new Int32Array(n).fill(NO_SUB_CATCHMENT);
  for (let o = 0; o < n; o++) {
    const c = order[o]!;
    if (stream[c] === 0) continue;
    let label = streamDonors[c] === 1 ? singleDonorLabel[c]! : NO_SUB_CATCHMENT;
    if (label === NO_SUB_CATCHMENT) { label = outletsList.length; outletsList.push(c); }
    labels[c] = label;
    outletsList[label] = c;
    const r = receiverOf(dir, nx, c);
    if (r >= 0) singleDonorLabel[r] = label;
  }
  // Downstream → upstream: hillslope cells inherit the label of their receiver.
  for (let o = n - 1; o >= 0; o--) {
    const c = order[o]!;
    if (stream[c] === 1) continue;
    const r = receiverOf(dir, nx, c);
    labels[c] = r >= 0 ? labels[r]! : NO_SUB_CATCHMENT;
  }
  const count = outletsList.length;
  const sizes = new Int32Array(count);
  for (let i = 0; i < n; i++) { const l = labels[i]!; if (l >= 0) sizes[l]!++; }
  return { labels, count, sizes, outlets: Int32Array.from(outletsList), stream };
}

/** Mask (1 = inside) of the union of the selected links. */
export function maskFromSubCatchments(part: SubCatchmentPartition, selected: ReadonlySet<number>): Uint8Array {
  const { labels } = part;
  const mask = new Uint8Array(labels.length);
  for (let i = 0; i < labels.length; i++) if (selected.has(labels[i]!)) mask[i] = 1;
  return mask;
}

/** Link ids that share a cell edge with `label` (for "merge with neighbour" hints). */
export function neighbourSubCatchments(part: SubCatchmentPartition, nx: number, label: number): Set<number> {
  const { labels } = part;
  const out = new Set<number>();
  const ny = labels.length / nx;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      if (labels[i] !== label) continue;
      if (x + 1 < nx && labels[i + 1] !== label && labels[i + 1]! >= 0) out.add(labels[i + 1]!);
      if (x > 0 && labels[i - 1] !== label && labels[i - 1]! >= 0) out.add(labels[i - 1]!);
      if (y + 1 < ny && labels[i + nx] !== label && labels[i + nx]! >= 0) out.add(labels[i + nx]!);
      if (y > 0 && labels[i - nx] !== label && labels[i - nx]! >= 0) out.add(labels[i - nx]!);
    }
  }
  return out;
}

/** Brush edit: sets every cell within `radius` cells of (cx, cy) to `value` (1 = grow, 0 = shrink). Returns a new mask. */
export function brushMask(
  mask: Uint8Array, nx: number, ny: number, cx: number, cy: number, radius: number, value: 0 | 1,
): Uint8Array {
  const out = Uint8Array.from(mask);
  const r = Math.max(0.5, radius);
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(ny - 1, Math.ceil(cy + r)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(nx - 1, Math.ceil(cx + r)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) out[y * nx + x] = value;
    }
  }
  return out;
}

/** Nearest-neighbour resampling of a 0/1 mask to another grid size (grid-size change keeps the edited selection). */
export function resampleMask(mask: Uint8Array, nx: number, ny: number, tx: number, ty: number): Uint8Array {
  if (nx === tx && ny === ty) return Uint8Array.from(mask);
  const out = new Uint8Array(tx * ty);
  for (let y = 0; y < ty; y++) {
    const sy = Math.min(ny - 1, Math.floor(((y + 0.5) * ny) / ty));
    for (let x = 0; x < tx; x++) {
      const sx = Math.min(nx - 1, Math.floor(((x + 0.5) * nx) / tx));
      out[y * tx + x] = mask[sy * nx + sx]!;
    }
  }
  return out;
}
