import { reconcileArenaMassBalance, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { markCellActive } from '../state/tileMask';
import { validateCarryState, type SubsurfaceCarryState } from './infiltration';

const SAT_CONNECTION_TOL = 1e-4;
const DIFFUSIVE_CFL_LIMIT = 0.22;

export interface LateralFlowParams {
  /** Horizontal-to-vertical conductivity ratio Ks_h / Ks_v (default 1.0, must be > 0). */
  readonly horizontalAnisotropy: number;
  /** Maximum internal diffusive substeps per call for stability (default 64). */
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

export interface StepLateralFlowOptions {
  readonly params?: Partial<LateralFlowParams>;
  readonly ledger?: MassBalanceLedger | null;
  readonly carry?: SubsurfaceCarryState | null;
  readonly workspace?: LateralFlowWorkspace | null;
  /** Wake 16x16 SWE active tiles when Dunne exfiltration wets the surface (default true). */
  readonly activateTilesOnExfiltration?: boolean;
}

export interface LateralFlowStepResult {
  readonly lateralVolumeM3: number;
  readonly upwardCascadeVolumeM3: number;
  readonly exfiltratedVolumeM3: number;
  readonly exfiltratingCellCount: number;
  readonly substepsUsed: number;
}

const EMPTY_LATERAL_RESULT: LateralFlowStepResult = {
  lateralVolumeM3: 0, upwardCascadeVolumeM3: 0, exfiltratedVolumeM3: 0, exfiltratingCellCount: 0, substepsUsed: 0,
};

export function createLateralFlowWorkspace(arena: SimStateArena): LateralFlowWorkspace {
  const n = arena.cellCount;
  return {
    cellCount: n, zTop: new Float64Array(n), head: new Float64Array(n), hSat: new Float64Array(n),
    wDrain: new Float64Array(n), scaleOrOut: new Float64Array(n), netDeltaW: new Float64Array(n),
    satAbove: new Uint8Array(n), cellDirty: new Uint8Array(n), exfilCells: new Uint8Array(n),
  };
}

function validateWorkspace(ws: LateralFlowWorkspace, arena: SimStateArena): void {
  const n = arena.cellCount;
  if (
    ws.cellCount !== n || ws.zTop.length !== n || ws.head.length !== n || ws.hSat.length !== n ||
    ws.wDrain.length !== n || ws.scaleOrOut.length !== n || ws.netDeltaW.length !== n ||
    ws.satAbove.length !== n || ws.cellDirty.length !== n || ws.exfilCells.length !== n
  ) {
    throw new RangeError('LateralFlowWorkspace dimensions do not match SimStateArena.');
  }
}

function resolveLateralParams(override?: Partial<LateralFlowParams>): LateralFlowParams {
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
  ksFace: number, hSatL: number, hSatR: number, headL: number, headR: number, dx: number,
): number {
  if (ksFace <= 0 || dx <= 0) return 0;
  const dH = headL - headR;
  if (dH === 0) return 0;
  const hSatUpwind = dH > 0 ? hSatL : hSatR;
  return hSatUpwind <= 0 ? 0 : ksFace * hSatUpwind * (dH / dx);
}

function readExact(val: Float32Array, prev: Float32Array | null, cBuf: Float32Array | null, idx: number): number {
  const cur = val[idx] ?? 0;
  return prev !== null && cur === (prev[idx] ?? 0) ? cur + (cBuf![idx] ?? 0) : cur;
}

function writeExact(
  val: Float32Array, prev: Float32Array | null, cBuf: Float32Array | null, idx: number, exact: number,
): void {
  const next = Math.fround(exact);
  val[idx] = next;
  if (prev !== null) { prev[idx] = next; cBuf![idx] = exact - next; }
}

function getFieldCapacity(matId: number, phi: number): number {
  const mat = SOIL_MATERIALS[matId];
  if (!mat) return phi;
  return Math.max(Math.min(mat.residualTheta, phi), Math.min(phi, Math.fround(mat.fieldCapacity)));
}

function estimateSubsteps(
  arena: SimStateArena, dtSub: number, params: LateralFlowParams, carry: SubsurfaceCarryState | null,
): number {
  const { dx, nLayers } = arena.config;
  const { cellCount, layerDz, layerPorosity, layerKs, layerTheta, layerMatId } = arena;
  const tPrev = carry?.thetaPrev ?? null;
  const tCarry = carry?.thetaCarry ?? null;
  let maxDiff = 0;
  let anyActive = false;
  for (let k = 0; k < nLayers; k++) {
    const offset = k * cellCount;
    let layerMaxDiff = 0;
    let layerMobile = false;
    for (let i = 0; i < cellCount; i++) {
      const idx = offset + i;
      const dz = layerDz[idx] ?? 0;
      const phi = layerPorosity[idx] ?? 0;
      const theta = readExact(layerTheta, tPrev, tCarry, idx);
      if (theta > phi) anyActive = true;
      if (dz <= 0 || phi <= 0) continue;
      const thetaFc = getFieldCapacity(layerMatId[idx] ?? 0, phi);
      const sy = phi - thetaFc;
      if (sy <= 1e-9) continue;
      if (theta > thetaFc) { layerMobile = true; anyActive = true; }
      const ks = layerKs[idx] ?? 0;
      if (ks > 0) {
        const diff = (params.horizontalAnisotropy * ks * dz) / sy;
        if (diff > layerMaxDiff) layerMaxDiff = diff;
      }
    }
    if (layerMobile && layerMaxDiff > maxDiff) maxDiff = layerMaxDiff;
  }
  if (!anyActive) return 0;
  return maxDiff <= 0 ? 1 : Math.max(1, Math.min(params.maxSubsteps, Math.ceil((maxDiff * dtSub) / (DIFFUSIVE_CFL_LIMIT * dx * dx))));
}

function sweepLayerFaces(
  arena: SimStateArena, ws: LateralFlowWorkspace, offset: number, aniso: number, dtOverDx: number, apply: boolean,
): number {
  const { nx, ny, dx } = arena.config;
  const { layerKs } = arena;
  let moved = 0;
  const visit = (a: number, b: number): void => {
    const ksF = aniso * computeFaceHarmonicKs(layerKs[offset + a] ?? 0, layerKs[offset + b] ?? 0);
    const raw = computeDarcyFaceFlux(ksF, ws.hSat[a]!, ws.hSat[b]!, ws.head[a]!, ws.head[b]!, dx) * dtOverDx;
    if (raw === 0) return;
    if (!apply) {
      if (raw > 0) ws.scaleOrOut[a] = ws.scaleOrOut[a]! + raw;
      else ws.scaleOrOut[b] = ws.scaleOrOut[b]! - raw;
    } else if (raw > 0) {
      const f = raw * ws.scaleOrOut[a]!;
      ws.netDeltaW[a] = ws.netDeltaW[a]! - f; ws.netDeltaW[b] = ws.netDeltaW[b]! + f; moved += f;
    } else {
      const f = -raw * ws.scaleOrOut[b]!;
      ws.netDeltaW[b] = ws.netDeltaW[b]! - f; ws.netDeltaW[a] = ws.netDeltaW[a]! + f; moved += f;
    }
  };
  for (let y = 0; y < ny; y++) { const row = y * nx; for (let x = 0; x < nx - 1; x++) visit(row + x, row + x + 1); }
  for (let y = 0; y < ny - 1; y++) { const row = y * nx; for (let x = 0; x < nx; x++) visit(row + x, row + x + nx); }
  return moved;
}

function cascadeUpwardAndExfiltrate(
  arena: SimStateArena, ws: LateralFlowWorkspace, carry: SubsurfaceCarryState | null, activateTiles: boolean,
): { upwardDepth: number; exfilDepth: number } {
  const { nx, nLayers } = arena.config;
  const { cellCount, h, layerDz, layerPorosity, layerTheta } = arena;
  const tPrev = carry?.thetaPrev ?? null; const tCarry = carry?.thetaCarry ?? null;
  const hPrev = carry?.hPrev ?? null; const hCarry = carry?.hCarry ?? null;
  let upwardDepth = 0; let exfilDepth = 0;
  for (let i = 0; i < cellCount; i++) {
    if (ws.cellDirty[i] === 0) continue;
    let excess = 0;
    for (let k = nLayers - 1; k >= 0; k--) {
      const idx = k * cellCount + i;
      const dz = layerDz[idx] ?? 0; const phi = layerPorosity[idx] ?? 0;
      if (dz <= 0) continue;
      const wNew = Math.max(0, readExact(layerTheta, tPrev, tCarry, idx) * dz + excess);
      const cap = Math.max(0, phi * dz);
      const tExact = wNew > cap ? phi : wNew / dz;
      excess = wNew > cap ? wNew - cap : 0;
      if (excess > 0 && k > 0) upwardDepth += excess;
      writeExact(layerTheta, tPrev, tCarry, idx, tExact);
    }
    if (excess > 0) {
      writeExact(h, hPrev, hCarry, i, readExact(h, hPrev, hCarry, i) + excess);
      exfilDepth += excess;
      ws.exfilCells[i] = 1;
      if (activateTiles) markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal');
    }
  }
  return { upwardDepth, exfilDepth };
}

/** 2D lateral Darcy/Dupuit throughflow & baseflow with piezometric heads & Dunne exfiltration. */
export function stepLateralFlow(
  arena: SimStateArena, dtSub: number, options: StepLateralFlowOptions = {},
): LateralFlowStepResult {
  if (!Number.isFinite(dtSub) || dtSub < 0) throw new RangeError(`dtSub must be finite and >= 0, got ${dtSub}.`);
  const params = resolveLateralParams(options.params);
  const carry = options.carry ?? null;
  if (carry) validateCarryState(carry, arena);
  const ws = options.workspace ?? createLateralFlowWorkspace(arena);
  if (options.workspace) validateWorkspace(ws, arena);
  const nSub = dtSub === 0 ? 0 : estimateSubsteps(arena, dtSub, params, carry);
  if (nSub === 0) {
    if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
    return EMPTY_LATERAL_RESULT;
  }

  const { dx, nLayers } = arena.config;
  const { cellCount, z, h, layerDz, layerPorosity, layerTheta, layerMatId } = arena;
  const tPrev = carry?.thetaPrev ?? null; const tCarry = carry?.thetaCarry ?? null;
  const hPrev = carry?.hPrev ?? null; const hCarry = carry?.hCarry ?? null;
  const activateTiles = options.activateTilesOnExfiltration ?? true;
  const dtOverDx = dtSub / (nSub * dx);
  ws.exfilCells.fill(0);

  let lateralDepth = 0; let upwardDepth = 0; let exfilDepth = 0;
  for (let sub = 0; sub < nSub; sub++) {
    ws.cellDirty.fill(0);
    for (let i = 0; i < cellCount; i++) {
      const zVal = z[i] ?? 0;
      const hVal = Math.max(0, readExact(h, hPrev, hCarry, i));
      const wetTop = params.coupleSurfaceHead && hVal > 0;
      ws.zTop[i] = zVal; ws.head[i] = wetTop ? zVal + hVal : zVal; ws.satAbove[i] = wetTop ? 1 : 0;
    }
    for (let k = 0; k < nLayers; k++) {
      const offset = k * cellCount;
      let layerMobile = false;
      for (let i = 0; i < cellCount; i++) {
        const idx = offset + i;
        const dz = layerDz[idx] ?? 0; const phi = layerPorosity[idx] ?? 0;
        const thetaExact = Math.max(0, readExact(layerTheta, tPrev, tCarry, idx));
        const zBottom = ws.zTop[i]! - dz;
        ws.zTop[i] = zBottom;
        if (thetaExact > phi) ws.cellDirty[i] = 1;
        const thetaFc = getFieldCapacity(layerMatId[idx] ?? 0, phi);
        const sy = phi - thetaFc;
        let hSatVal = 0; let drainVal = 0; let sDrain = 0;
        if (dz > 0 && sy > 1e-9 && thetaExact > thetaFc) {
          drainVal = (thetaExact - thetaFc) * dz;
          sDrain = Math.min(1, (thetaExact - thetaFc) / sy);
          hSatVal = sDrain * dz;
          layerMobile = true;
        }
        ws.hSat[i] = hSatVal; ws.wDrain[i] = drainVal;
        const localHead = zBottom + hSatVal;
        const pressurized = sDrain >= 1 - SAT_CONNECTION_TOL && ws.satAbove[i] === 1;
        ws.head[i] = pressurized && ws.head[i]! > localHead ? ws.head[i]! : localHead;
        ws.satAbove[i] = hSatVal > 0 ? 1 : 0;
      }
      if (!layerMobile) continue;
      ws.scaleOrOut.fill(0); ws.netDeltaW.fill(0);
      sweepLayerFaces(arena, ws, offset, params.horizontalAnisotropy, dtOverDx, false);
      for (let i = 0; i < cellCount; i++) {
        const out = ws.scaleOrOut[i]!;
        ws.scaleOrOut[i] = out > ws.wDrain[i]! && out > 0 ? ws.wDrain[i]! / out : 1;
      }
      lateralDepth += sweepLayerFaces(arena, ws, offset, params.horizontalAnisotropy, dtOverDx, true);
      for (let i = 0; i < cellCount; i++) {
        const dw = ws.netDeltaW[i]!;
        if (dw === 0) continue;
        const idx = offset + i; const dz = layerDz[idx] ?? 0;
        if (dz <= 0) continue;
        const tExact = Math.max(0, readExact(layerTheta, tPrev, tCarry, idx) + dw / dz);
        writeExact(layerTheta, tPrev, tCarry, idx, tExact);
        if (tExact > (layerPorosity[idx] ?? 0)) ws.cellDirty[i] = 1;
      }
    }
    const cascaded = cascadeUpwardAndExfiltrate(arena, ws, carry, activateTiles);
    upwardDepth += cascaded.upwardDepth; exfilDepth += cascaded.exfilDepth;
  }

  let exfiltratingCellCount = 0;
  for (let i = 0; i < cellCount; i++) if (ws.exfilCells[i] === 1) exfiltratingCellCount++;
  const cellArea = dx * dx;
  if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
  return {
    lateralVolumeM3: lateralDepth * cellArea, upwardCascadeVolumeM3: upwardDepth * cellArea,
    exfiltratedVolumeM3: exfilDepth * cellArea, exfiltratingCellCount, substepsUsed: nSub,
  };
}
