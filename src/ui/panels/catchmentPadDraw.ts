import { type FlowGrid } from '../../io/openData/catchmentDelineation';
import { type SubCatchmentPartition } from '../../io/openData/subCatchments';

export interface CatchmentOverlayInput {
  readonly flow: FlowGrid;
  readonly mask: Uint8Array | null;
  readonly partition: SubCatchmentPartition | null;
  /** Cells with at least this upstream count are drawn as streams (clickable targets for the outlet). */
  readonly streamCells: number;
  /** Official parts (Baden-Württemberg) — their borders are drawn as warm brown comparison lines. */
  readonly officialLabels?: Int32Array | null;
}

const STREAM: readonly [number, number, number, number] = [47, 107, 160, 235];
const DIVIDE: readonly [number, number, number, number] = [31, 72, 104, 255];
const PIECE_EDGE: readonly [number, number, number, number] = [92, 84, 70, 150];
const OUTSIDE: readonly [number, number, number, number] = [246, 243, 236, 185];
const INSIDE_TINT: readonly [number, number, number, number] = [70, 130, 180, 34];
const OFFICIAL: readonly [number, number, number, number] = [146, 84, 34, 235];

function put(px: Uint8ClampedArray, i: number, c: readonly [number, number, number, number]): void {
  const o = i * 4; px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = c[3];
}

/** Upstream cells from which a cell is drawn (and clicked) as a stream — shared by the pad and the outlet pick. */
export function streamCellThreshold(nx: number, ny: number, partitionOn: boolean, thresholdKm2: number, cellAreaKm2: number): number {
  return partitionOn ? Math.max(2, thresholdKm2 / Math.max(1e-12, cellAreaKm2)) : Math.max(30, Math.round((nx * ny) / 300));
}

/**
 * Paints the catchment overlay at grid resolution (one pixel per cell): dimmed land outside the catchment,
 * a faint blue tint inside, sub-catchment borders, the stream network, and the divide line on top.
 */
export function paintCatchmentOverlay(img: ImageData, input: CatchmentOverlayInput): void {
  const { flow, mask, partition, streamCells } = input;
  const official = input.officialLabels ?? null;
  const { nx, ny, acc } = flow;
  const px = img.data;
  px.fill(0);
  const labels = partition?.labels ?? null;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      const m = mask ? mask[i]! : 1;
      if (mask) put(px, i, m === 1 ? INSIDE_TINT : OUTSIDE);
      if (labels) {
        const l = labels[i]!;
        if ((x + 1 < nx && labels[i + 1] !== l) || (y + 1 < ny && labels[i + nx] !== l)) put(px, i, PIECE_EDGE);
      }
      if (acc[i]! >= streamCells) put(px, i, STREAM);
      if (official) {
        const o = official[i]!;
        if ((x + 1 < nx && official[i + 1] !== o) || (y + 1 < ny && official[i + nx] !== o)) put(px, i, OFFICIAL);
      }
      if (mask && m === 1) {
        const edge = x === 0 || y === 0 || x === nx - 1 || y === ny - 1 ||
          mask[i - 1] === 0 || mask[i + 1] === 0 || mask[i - nx] === 0 || mask[i + nx] === 0;
        if (edge) put(px, i, DIVIDE);
      }
    }
  }
}

/** Draws a ring marker at a grid cell (outlet) on the pad canvas. */
export function paintOutletMarker(ctx: CanvasRenderingContext2D, w: number, h: number, flow: FlowGrid, cell: number): void {
  const x = ((cell % flow.nx) + 0.5) * (w / flow.nx);
  const y = (Math.floor(cell / flow.nx) + 0.5) * (h / flow.ny);
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff'; ctx.fill();
  ctx.lineWidth = 2.2; ctx.strokeStyle = '#1f4868'; ctx.stroke();
  ctx.beginPath(); ctx.arc(x, y, 2.4, 0, Math.PI * 2);
  ctx.fillStyle = '#1f4868'; ctx.fill();
  ctx.restore();
}
