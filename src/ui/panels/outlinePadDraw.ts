import { type PolygonPoint } from '../../io/polygonMask';

/** A north-up elevation grid (optionally a crop of it) to paint as shaded relief under the outline. */
export interface ReliefSource {
  readonly data: Float32Array;
  readonly width: number;
  readonly height: number;
  /** Source window [x0, y0, x1, y1] in pixels (default: whole grid). */
  readonly crop?: readonly [number, number, number, number];
  readonly noDataValue?: number | null;
}

/** Warm Swiss-cartography elevation ramp (sage → ochre → stone → pale ridge), shared with the LiDAR preview look. */
function ramp(t: number): readonly [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0, 138, 166, 126], [0.33, 180, 186, 136], [0.68, 206, 178, 142], [1, 242, 238, 232],
  ];
  for (let i = 1; i < stops.length; i++) {
    const [t1, r1, g1, b1] = stops[i]!;
    if (c <= t1) {
      const [t0, r0, g0, b0] = stops[i - 1]!;
      const u = (c - t0) / (t1 - t0);
      return [r0 + (r1 - r0) * u, g0 + (g1 - g0) * u, b0 + (b1 - b0) * u];
    }
  }
  return [242, 238, 232];
}

function isNoData(v: number, nd: number | null | undefined): boolean {
  return !Number.isFinite(v) || (nd !== null && nd !== undefined && v === nd);
}

/** Paints a shaded-relief image of `src` into a w × h ImageData (nearest sampling, NW light). */
export function paintRelief(img: ImageData, src: ReliefSource): void {
  const { width: w, height: h, data: px } = img;
  const [cx0, cy0, cx1, cy1] = src.crop ?? [0, 0, src.width, src.height];
  const sx = (cx1 - cx0) / w; const sy = (cy1 - cy0) / h;
  let lo = Infinity; let hi = -Infinity;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = src.data[Math.min(src.height - 1, Math.floor(cy0 + (y + 0.5) * sy)) * src.width + Math.min(src.width - 1, Math.floor(cx0 + (x + 0.5) * sx))]!;
    if (!isNoData(v, src.noDataValue)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  }
  const range = Math.max(1e-3, hi - lo);
  const cell = (gx: number, gy: number): number =>
    src.data[Math.min(src.height - 1, Math.max(0, gy)) * src.width + Math.min(src.width - 1, Math.max(0, gx))]!;
  /** Bilinear sample (falls back to nearest next to no-data) so coarse grids still look smooth. */
  const at = (x: number, y: number): number => {
    const fx = cx0 + (x + 0.5) * sx - 0.5; const fy = cy0 + (y + 0.5) * sy - 0.5;
    const x0 = Math.floor(fx); const y0 = Math.floor(fy); const tx = fx - x0; const ty = fy - y0;
    const a = cell(x0, y0); const b = cell(x0 + 1, y0); const c = cell(x0, y0 + 1); const d = cell(x0 + 1, y0 + 1);
    if ([a, b, c, d].some((v) => isNoData(v, src.noDataValue))) return cell(Math.round(fx), Math.round(fy));
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const v = at(x, y);
      if (isNoData(v, src.noDataValue)) { px[o] = 226; px[o + 1] = 224; px[o + 2] = 218; px[o + 3] = 255; continue; }
      const [r, g, b] = ramp((v - lo) / range);
      const vl = at(x - 1, y); const vu = at(x, y - 1);
      const slope = (isNoData(vl, src.noDataValue) ? 0 : v - vl) + (isNoData(vu, src.noDataValue) ? 0 : v - vu);
      const shade = Math.max(0.72, Math.min(1.18, 1 + (slope / range) * 6));
      px[o] = Math.min(255, r * shade); px[o + 1] = Math.min(255, g * shade); px[o + 2] = Math.min(255, b * shade); px[o + 3] = 255;
    }
  }
}

export interface OutlineOverlay {
  readonly outline: readonly PolygonPoint[] | null;
  readonly draft: readonly PolygonPoint[];
  readonly closingHint: boolean;
}

/** Dims everything outside the shape, then strokes the outline and the open draft (normalized coordinates). */
export function paintOutlineOverlay(ctx: CanvasRenderingContext2D, w: number, h: number, ov: OutlineOverlay): void {
  const trace = (pts: readonly PolygonPoint[]): void => {
    pts.forEach(([u, v], i) => (i === 0 ? ctx.moveTo(u * w, v * h) : ctx.lineTo(u * w, v * h)));
  };
  if (ov.outline && ov.outline.length >= 3) {
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, w, h); trace(ov.outline); ctx.closePath();
    ctx.fillStyle = 'rgba(246, 243, 236, 0.78)';
    ctx.fill('evenodd');
    ctx.beginPath(); trace(ov.outline); ctx.closePath();
    ctx.lineWidth = 2; ctx.strokeStyle = '#2f5d7c'; ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }
  if (ov.draft.length > 0) {
    ctx.save();
    ctx.beginPath(); trace(ov.draft);
    ctx.lineWidth = 2; ctx.strokeStyle = '#2f5d7c'; ctx.setLineDash([6, 4]); ctx.stroke();
    ctx.setLineDash([]);
    ov.draft.forEach(([u, v], i) => {
      ctx.beginPath();
      ctx.arc(u * w, v * h, i === 0 && ov.closingHint ? 6 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#ffffff' : '#2f5d7c';
      ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#2f5d7c'; ctx.stroke();
    });
    ctx.restore();
  }
}
