/**
 * Pure layout math for the pseudo-3D (oblique isometric) soil column block in the inspector.
 * Input: layer depths (m), surface water depth, water table and bedrock depth.
 * Output: pixel bands, honest depth-scale ticks, de-overlapped label anchors and marker positions.
 *
 * Vertical scale: a gently compressed depth axis (`y ∝ depth^0.65`) keeps thin topsoil layers readable
 * next to metres of rock. Every tick is placed through the same mapping (so printed metres stay
 * truthful), every label states the real thickness, and the UI shows a visible "depth stretched near
 * the surface" note so band heights are never mistaken for true proportions.
 */

/** Fixed drawing frame in SVG user units (the SVG renders 1:1 at the 280 px card content width). */
export const ISO_FRAME = {
  width: 280,
  scaleRightX: 27,
  blockX: 32,
  faceW: 66,
  /** Oblique receding offset of the side/top faces. */
  ox: 20,
  oy: 11,
  labelX: 126,
  stackPx: 196,
  minBandPx: 8,
  labelGapPx: 21,
  topPadPx: 6,
  bottomPadPx: 12,
  /** Default depth-axis exponent (1 = true to scale, 0.5 = square root). */
  depthExponent: 0.65,
  /** Minimum band height in true-scale mode (keeps a hairline-thin layer visible & hoverable). */
  trueScaleMinBandPx: 1.5,
} as const;

export interface IsoLayerInput {
  readonly topDepthM: number;
  readonly thicknessM: number;
}

export interface IsoColumnInput {
  readonly layers: readonly IsoLayerInput[];
  readonly surfaceWaterDepthM: number;
  readonly groundwaterDepthM: number | null;
  readonly bedrockDepthM: number | null;
  readonly hasSurfaceLabel: boolean;
  /** `true` = linear, true-to-scale depth axis (user toggle); default compressed axis otherwise. */
  readonly trueScale?: boolean;
}

export interface IsoBand {
  readonly yTop: number;
  readonly yBottom: number;
  readonly topM: number;
  readonly bottomM: number;
}

export interface IsoTick {
  readonly y: number;
  readonly depthM: number;
}

export interface IsoColumnLayout {
  readonly bands: readonly IsoBand[];
  /** y of the front-top ground edge (depth 0). */
  readonly yGround: number;
  readonly yBottom: number;
  readonly totalDepthM: number;
  readonly waterPx: number;
  readonly ticks: readonly IsoTick[];
  /** Label baseline anchor y per layer (same order as bands). */
  readonly labelY: readonly number[];
  readonly surfaceLabelY: number | null;
  readonly groundwaterY: number | null;
  readonly bedrockY: number | null;
  readonly height: number;
}

const TICK_CANDIDATES_M = [0, 0.5, 1, 2, 3, 5, 8, 10, 15, 20, 30, 50];
const MIN_TICK_GAP_PX = 13;

/** Visual height of the translucent flood prism: ≥ 4 px for a film, ~26 px at ≥ 3 m (√ growth). */
export function surfaceWaterPx(depthM: number): number {
  if (!Number.isFinite(depthM) || depthM < 0.001) return 0;
  return Math.round(4 + 22 * Math.sqrt(Math.min(depthM, 3) / 3));
}

function buildBands(layers: readonly IsoLayerInput[], yGround: number, trueScale: boolean): IsoBand[] {
  const exponent = trueScale ? 1 : ISO_FRAME.depthExponent;
  const minPx = trueScale ? ISO_FRAME.trueScaleMinBandPx : ISO_FRAME.minBandPx;
  const totalM = layers.reduce((acc, l) => acc + Math.max(0, l.thicknessM), 0);
  const safeTotal = Math.max(1e-6, totalM);
  const bands: IsoBand[] = [];
  let y = yGround;
  let depth = 0;
  for (const l of layers) {
    const thick = Math.max(0, l.thicknessM);
    const rawTop = ISO_FRAME.stackPx * Math.pow(depth / safeTotal, exponent);
    const rawBottom = ISO_FRAME.stackPx * Math.pow((depth + thick) / safeTotal, exponent);
    const h = Math.max(minPx, rawBottom - rawTop);
    bands.push({ yTop: y, yBottom: y + h, topM: depth, bottomM: depth + thick });
    y += h;
    depth += thick;
  }
  return bands;
}

/** Maps a depth below ground (m) onto the piecewise band layout (linear inside each band). */
export function mapDepthToY(depthM: number, bands: readonly IsoBand[], yGround: number): number {
  if (bands.length === 0 || depthM <= 0) return yGround;
  for (const b of bands) {
    if (depthM <= b.bottomM + 1e-6) {
      const span = Math.max(1e-6, b.bottomM - b.topM);
      const frac = Math.max(0, Math.min(1, (depthM - b.topM) / span));
      return b.yTop + frac * (b.yBottom - b.yTop);
    }
  }
  return bands[bands.length - 1]!.yBottom;
}

function buildTicks(bands: readonly IsoBand[], yGround: number, totalM: number): IsoTick[] {
  const ticks: IsoTick[] = [];
  let lastY = -Infinity;
  for (const d of TICK_CANDIDATES_M) {
    if (d > totalM + 1e-6) break;
    const y = mapDepthToY(d, bands, yGround);
    if (y - lastY >= MIN_TICK_GAP_PX) {
      ticks.push({ y, depthM: d });
      lastY = y;
    }
  }
  // Always close the scale at the true column bottom (e.g. 7.8 m) when there is room for it.
  const yEnd = mapDepthToY(totalM, bands, yGround);
  const lastTick = ticks[ticks.length - 1];
  if (lastTick && totalM - lastTick.depthM > 0.05 && yEnd - lastY >= MIN_TICK_GAP_PX) {
    ticks.push({ y: yEnd, depthM: Math.round(totalM * 10) / 10 });
  }
  return ticks;
}

/**
 * Places label anchors as close as possible to their desired y while keeping `gap` px between
 * neighbours (forward push-down, then pull-up if the stack would overflow `maxY`).
 */
export function spreadLabels(desired: readonly number[], gap: number, minY: number, maxY: number): number[] {
  const out = desired.slice();
  for (let i = 0; i < out.length; i++) {
    const floor = i === 0 ? minY : out[i - 1]! + gap;
    out[i] = Math.max(out[i]!, floor);
  }
  const last = out.length - 1;
  if (last >= 0 && out[last]! > maxY) {
    out[last] = Math.max(maxY, minY + last * gap);
    for (let i = last - 1; i >= 0; i--) out[i] = Math.min(out[i]!, out[i + 1]! - gap);
    for (let i = 0; i < out.length; i++) {
      const floor = i === 0 ? minY : out[i - 1]! + gap;
      out[i] = Math.max(out[i]!, floor);
    }
  }
  return out;
}

/** Computes the full oblique-block layout for one inspector snapshot (pure, allocation-light). */
export function layoutIsoColumn(input: IsoColumnInput): IsoColumnLayout {
  const waterPx = surfaceWaterPx(input.surfaceWaterDepthM);
  const yGround = ISO_FRAME.topPadPx + ISO_FRAME.oy + waterPx;
  const bands = buildBands(input.layers, yGround, input.trueScale === true);
  const totalDepthM = bands.length > 0 ? bands[bands.length - 1]!.bottomM : 0;
  const yBottom = bands.length > 0 ? bands[bands.length - 1]!.yBottom : yGround;

  // Labels sit level with the middle of each band on the receding side face (shifted up by oy/2).
  const sideShift = ISO_FRAME.oy * 0.5;
  const desired = bands.map((b) => (b.yTop + b.yBottom) * 0.5 - sideShift + 3);
  const surfaceDesired = input.hasSurfaceLabel ? yGround - ISO_FRAME.oy - waterPx * 0.5 + 3 : null;
  const all = surfaceDesired !== null ? [surfaceDesired, ...desired] : desired;
  const spread = spreadLabels(all, ISO_FRAME.labelGapPx, ISO_FRAME.topPadPx + 8, yBottom - 6);
  const surfaceLabelY = surfaceDesired !== null ? spread[0]! : null;
  const labelY = surfaceDesired !== null ? spread.slice(1) : spread;

  const groundwaterY =
    input.groundwaterDepthM !== null && bands.length > 0
      ? mapDepthToY(input.groundwaterDepthM, bands, yGround)
      : null;
  const bedrockY =
    input.bedrockDepthM !== null && bands.length > 0 ? mapDepthToY(input.bedrockDepthM, bands, yGround) : null;

  const lastLabel = labelY.length > 0 ? labelY[labelY.length - 1]! + 10 : yBottom;
  const height = Math.ceil(Math.max(yBottom, lastLabel) + ISO_FRAME.bottomPadPx);
  return {
    bands,
    yGround,
    yBottom,
    totalDepthM,
    waterPx,
    ticks: buildTicks(bands, yGround, totalDepthM),
    labelY,
    surfaceLabelY,
    groundwaterY,
    bedrockY,
    height,
  };
}

/** SVG matrix mapping a local (u = receding 0..ox, v = y) rect onto the right side face. */
export function sideFaceMatrix(): string {
  const { blockX, faceW, ox, oy } = ISO_FRAME;
  return `matrix(1 ${-(oy / ox)} 0 1 ${blockX + faceW} 0)`;
}

/** SVG matrix mapping a local (u = 0..faceW, v = 0..oy receding) rect onto a top face at `yEdge`. */
export function topFaceMatrix(yEdge: number): string {
  const { blockX, ox, oy } = ISO_FRAME;
  return `matrix(1 0 ${ox / oy} -1 ${blockX} ${yEdge})`;
}

/** Polygon points for a top face (parallelogram) whose front edge sits at `yEdge`. */
export function topFacePoints(yEdge: number): string {
  const { blockX: x, faceW: w, ox, oy } = ISO_FRAME;
  return `${x},${yEdge} ${x + w},${yEdge} ${x + w + ox},${yEdge - oy} ${x + ox},${yEdge - oy}`;
}
