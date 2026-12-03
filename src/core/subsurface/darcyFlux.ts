import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';

export interface LateralFlowParams {
  /** Horizontal-to-vertical conductivity ratio Ks_h / Ks_v (default 1.0, must be > 0). */
  readonly horizontalAnisotropy: number;
  /** Maximum explicit diffusive substeps per stability chunk before re-evaluating diffusivity (default 64). */
  readonly maxSubsteps: number;
  /** Include surface ponded depth h in piezometric head when layer 0 is saturated (default true). */
  readonly coupleSurfaceHead: boolean;
}

export const DEFAULT_LATERAL_FLOW_PARAMS: LateralFlowParams = Object.freeze({
  horizontalAnisotropy: 1.0,
  maxSubsteps: 64,
  coupleSurfaceHead: true,
});

/** Reusable O(cellCount) Float64 scratch buffers avoiding per-step heap allocations. */
export interface LateralFlowWorkspace {
  readonly cellCount: number;
  readonly zTop: Float64Array;
  readonly head: Float64Array;
  readonly hSat: Float64Array;
  readonly wDrain: Float64Array;
  readonly scaleOrOut: Float64Array;
  readonly netDeltaW: Float64Array;
  readonly satAbove: Uint8Array;
  readonly cellDirty: Uint8Array;
  readonly exfilCells: Uint8Array;
}

export function createLateralFlowWorkspace(arena: SimStateArena): LateralFlowWorkspace {
  const n = arena.cellCount;
  return {
    cellCount: n,
    zTop: new Float64Array(n),
    head: new Float64Array(n),
    hSat: new Float64Array(n),
    wDrain: new Float64Array(n),
    scaleOrOut: new Float64Array(n),
    netDeltaW: new Float64Array(n),
    satAbove: new Uint8Array(n),
    cellDirty: new Uint8Array(n),
    exfilCells: new Uint8Array(n),
  };
}

export function validateLateralWorkspace(ws: LateralFlowWorkspace, arena: SimStateArena): void {
  const n = arena.cellCount;
  if (
    ws.cellCount !== n ||
    ws.zTop.length !== n ||
    ws.head.length !== n ||
    ws.hSat.length !== n ||
    ws.wDrain.length !== n ||
    ws.scaleOrOut.length !== n ||
    ws.netDeltaW.length !== n ||
    ws.satAbove.length !== n ||
    ws.cellDirty.length !== n ||
    ws.exfilCells.length !== n
  ) {
    throw new RangeError('LateralFlowWorkspace dimensions do not match SimStateArena.');
  }
}

export function resolveLateralParams(override?: Partial<LateralFlowParams>): LateralFlowParams {
  if (!override) return DEFAULT_LATERAL_FLOW_PARAMS;
  const p: LateralFlowParams = {
    horizontalAnisotropy: override.horizontalAnisotropy ?? DEFAULT_LATERAL_FLOW_PARAMS.horizontalAnisotropy,
    maxSubsteps: override.maxSubsteps ?? DEFAULT_LATERAL_FLOW_PARAMS.maxSubsteps,
    coupleSurfaceHead: override.coupleSurfaceHead ?? DEFAULT_LATERAL_FLOW_PARAMS.coupleSurfaceHead,
  };
  if (!Number.isFinite(p.horizontalAnisotropy) || p.horizontalAnisotropy <= 0) {
    throw new RangeError(`Invalid horizontalAnisotropy: ${p.horizontalAnisotropy}.`);
  }
  if (!Number.isInteger(p.maxSubsteps) || p.maxSubsteps < 1) {
    throw new RangeError(`Invalid maxSubsteps: ${p.maxSubsteps}.`);
  }
  return p;
}

/** Harmonic mean horizontal conductivity across a cell face (0 if either side is sealed). */
export function computeFaceHarmonicKs(ksL: number, ksR: number): number {
  return ksL <= 0 || ksR <= 0 ? 0 : (2 * ksL * ksR) / (ksL + ksR);
}

/** Upwind Darcy/Dupuit lateral unit discharge q_lat [m^2/s], positive from L to R. */
export function computeDarcyFaceFlux(
  ksFace: number,
  hSatL: number,
  hSatR: number,
  headL: number,
  headR: number,
  dx: number,
): number {
  if (ksFace <= 0 || dx <= 0) return 0;
  const dH = headL - headR;
  if (dH === 0) return 0;
  const hSatUpwind = dH > 0 ? hSatL : hSatR;
  return hSatUpwind <= 0 ? 0 : ksFace * hSatUpwind * (dH / dx);
}

export function readExactCarry(
  val: Float32Array,
  prev: Float32Array | null,
  cBuf: Float32Array | null,
  idx: number,
): number {
  const cur = val[idx] ?? 0;
  return prev !== null && cur === (prev[idx] ?? 0) ? cur + (cBuf![idx] ?? 0) : cur;
}

export function writeExactCarry(
  val: Float32Array,
  prev: Float32Array | null,
  cBuf: Float32Array | null,
  idx: number,
  exact: number,
): void {
  const next = Math.fround(exact);
  val[idx] = next;
  if (prev !== null) {
    prev[idx] = next;
    cBuf![idx] = exact - next;
  }
}

const MAT_LEN = SOIL_MATERIALS.length;
const MAT_RES_THETA = Float64Array.from(SOIL_MATERIALS, (m) => m.residualTheta);
const MAT_FC_F32 = Float32Array.from(SOIL_MATERIALS, (m) => Math.fround(m.fieldCapacity));

export function getLayerFieldCapacity(matId: number, phi: number): number {
  if (matId >= MAT_LEN) return phi;
  const res = MAT_RES_THETA[matId]!;
  const fc = MAT_FC_F32[matId]!;
  const lo = res < phi ? res : phi;
  const hi = fc < phi ? fc : phi;
  return hi > lo ? hi : lo;
}
