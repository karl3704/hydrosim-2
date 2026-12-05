import { reconcileArenaMassBalance, type MassBalanceLedger } from '../hydro/massBalance';
import { type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import {
  createLateralFlowWorkspace,
  estimateActiveDiffusivity,
  getLayerFieldCapacity,
  readExactCarry,
  resolveLateralParams,
  validateLateralWorkspace,
  writeExactCarry,
  type LateralFlowParams,
  type LateralFlowWorkspace,
} from './darcyFlux';
import { validateCarryState, type SubsurfaceCarryState } from './infiltration';
import { type LateralFlowKernel, type LateralSubstepSums } from './soilKernels';

export {
  DEFAULT_LATERAL_FLOW_PARAMS,
  computeDarcyFaceFlux,
  computeFaceHarmonicKs,
  createLateralFlowWorkspace,
  type LateralFlowParams,
  type LateralFlowWorkspace,
} from './darcyFlux';

const SAT_CONNECTION_TOL = 1e-4;
const DIFFUSIVE_CFL_LIMIT = 0.22;
const REMAINING_DT_EPS = 1e-12;

export interface StepLateralFlowOptions {
  readonly params?: Partial<LateralFlowParams>;
  readonly ledger?: MassBalanceLedger | null;
  readonly carry?: SubsurfaceCarryState | null;
  readonly workspace?: LateralFlowWorkspace | null;
  /** Wake 16x16 SWE active tiles when Dunne exfiltration wets the surface (default true). */
  readonly activateTilesOnExfiltration?: boolean;
  /** Session 27.1: bit-identical accelerated estimate + substep (carry path only; declines → TypeScript). */
  readonly kernel?: LateralFlowKernel | null;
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

function sweepLayerFaces(
  arena: SimStateArena, ws: LateralFlowWorkspace, offset: number, aniso: number, dtOverDx: number, apply: boolean,
): number {
  const { nx, ny, dx } = arena.config;
  const { layerKs } = arena;
  const { hSat, head, scaleOrOut, netDeltaW } = ws;
  const anisoDtOverDx2 = (aniso * dtOverDx) / dx;
  let moved = 0;

  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    const ksRow = offset + row;
    for (let x = 0; x < nx - 1; x++) {
      const a = row + x;
      const b = a + 1;
      const hA = hSat[a]!;
      const hB = hSat[b]!;
      if (hA === 0 && hB === 0) continue;
      const dH = head[a]! - head[b]!;
      if (dH === 0) continue;
      const hUp = dH > 0 ? hA : hB;
      if (hUp <= 0) continue;
      const ksA = layerKs[ksRow + x]!;
      const ksB = layerKs[ksRow + x + 1]!;
      if (ksA <= 0 || ksB <= 0) continue;
      const raw = ((2 * ksA * ksB) / (ksA + ksB)) * hUp * dH * anisoDtOverDx2;
      if (!apply) {
        if (raw > 0) scaleOrOut[a] = scaleOrOut[a]! + raw;
        else scaleOrOut[b] = scaleOrOut[b]! - raw;
      } else if (raw > 0) {
        const f = raw * scaleOrOut[a]!;
        netDeltaW[a] = netDeltaW[a]! - f; netDeltaW[b] = netDeltaW[b]! + f;
        moved += f;
      } else {
        const f = -raw * scaleOrOut[b]!;
        netDeltaW[b] = netDeltaW[b]! - f; netDeltaW[a] = netDeltaW[a]! + f;
        moved += f;
      }
    }
  }
  for (let y = 0; y < ny - 1; y++) {
    const row = y * nx;
    const ksRow = offset + row;
    for (let x = 0; x < nx; x++) {
      const a = row + x;
      const b = a + nx;
      const hA = hSat[a]!;
      const hB = hSat[b]!;
      if (hA === 0 && hB === 0) continue;
      const dH = head[a]! - head[b]!;
      if (dH === 0) continue;
      const hUp = dH > 0 ? hA : hB;
      if (hUp <= 0) continue;
      const ksA = layerKs[ksRow + x]!;
      const ksB = layerKs[ksRow + x + nx]!;
      if (ksA <= 0 || ksB <= 0) continue;
      const raw = ((2 * ksA * ksB) / (ksA + ksB)) * hUp * dH * anisoDtOverDx2;
      if (!apply) {
        if (raw > 0) scaleOrOut[a] = scaleOrOut[a]! + raw;
        else scaleOrOut[b] = scaleOrOut[b]! - raw;
      } else if (raw > 0) {
        const f = raw * scaleOrOut[a]!;
        netDeltaW[a] = netDeltaW[a]! - f; netDeltaW[b] = netDeltaW[b]! + f;
        moved += f;
      } else {
        const f = -raw * scaleOrOut[b]!;
        netDeltaW[b] = netDeltaW[b]! - f; netDeltaW[a] = netDeltaW[a]! + f;
        moved += f;
      }
    }
  }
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
      const wNew = Math.max(0, readExactCarry(layerTheta, tPrev, tCarry, idx) * dz + excess);
      const cap = Math.max(0, phi * dz);
      const tExact = wNew > cap ? phi : wNew / dz;
      excess = wNew > cap ? wNew - cap : 0;
      if (excess > 0 && k > 0) upwardDepth += excess;
      writeExactCarry(layerTheta, tPrev, tCarry, idx, tExact);
    }
    if (excess > 0) {
      writeExactCarry(h, hPrev, hCarry, i, readExactCarry(h, hPrev, hCarry, i) + excess);
      exfilDepth += excess;
      ws.exfilCells[i] = 1;
      if (activateTiles) markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal');
    }
  }
  return { upwardDepth, exfilDepth };
}

function runSingleLateralSubstep(
  arena: SimStateArena, ws: LateralFlowWorkspace, params: LateralFlowParams,
  carry: SubsurfaceCarryState | null, dtOverDx: number, activateTiles: boolean,
): { lateralDepth: number; upwardDepth: number; exfilDepth: number } {
  const { nLayers } = arena.config;
  const { cellCount, z, h, layerDz, layerPorosity, layerTheta, layerMatId } = arena;
  const tPrev = carry?.thetaPrev ?? null; const tCarry = carry?.thetaCarry ?? null;
  const hPrev = carry?.hPrev ?? null; const hCarry = carry?.hCarry ?? null;
  let lateralDepth = 0;

  ws.cellDirty.fill(0);
  for (let i = 0; i < cellCount; i++) {
    const zVal = z[i] ?? 0;
    const hVal = Math.max(0, readExactCarry(h, hPrev, hCarry, i));
    const wetTop = params.coupleSurfaceHead && hVal > 0;
    ws.zTop[i] = zVal; ws.head[i] = wetTop ? zVal + hVal : zVal; ws.satAbove[i] = wetTop ? 1 : 0;
  }
  for (let k = 0; k < nLayers; k++) {
    const offset = k * cellCount;
    let layerMobile = false;
    for (let i = 0; i < cellCount; i++) {
      const idx = offset + i;
      const dz = layerDz[idx] ?? 0; const phi = layerPorosity[idx] ?? 0;
      const thetaExact = Math.max(0, readExactCarry(layerTheta, tPrev, tCarry, idx));
      const zBottom = ws.zTop[i]! - dz;
      ws.zTop[i] = zBottom;
      if (thetaExact > phi) ws.cellDirty[i] = 1;
      const thetaFc = getLayerFieldCapacity(layerMatId[idx] ?? 0, phi);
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
      const tExact = Math.max(0, readExactCarry(layerTheta, tPrev, tCarry, idx) + dw / dz);
      writeExactCarry(layerTheta, tPrev, tCarry, idx, tExact);
      if (tExact > (layerPorosity[idx] ?? 0)) ws.cellDirty[i] = 1;
    }
  }
  const cascaded = cascadeUpwardAndExfiltrate(arena, ws, carry, activateTiles);
  return { lateralDepth, upwardDepth: cascaded.upwardDepth, exfilDepth: cascaded.exfilDepth };
}

/** 2D lateral Darcy/Dupuit throughflow & baseflow with CFL-safe chunked substepping & Dunne exfiltration. */
export function stepLateralFlow(
  arena: SimStateArena, dtSub: number, options: StepLateralFlowOptions = {},
): LateralFlowStepResult {
  if (!Number.isFinite(dtSub) || dtSub < 0) throw new RangeError(`dtSub must be finite and >= 0, got ${dtSub}.`);
  const params = resolveLateralParams(options.params);
  const carry = options.carry ?? null;
  if (carry) validateCarryState(carry, arena);
  const ws = options.workspace ?? createLateralFlowWorkspace(arena);
  if (options.workspace) validateLateralWorkspace(ws, arena);
  if (dtSub === 0) {
    if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
    return EMPTY_LATERAL_RESULT;
  }

  const { dx } = arena.config;
  const activateTiles = options.activateTilesOnExfiltration ?? true;
  ws.exfilCells.fill(0);

  let remainingDt = dtSub;
  let totalSubsteps = 0;
  let lateralDepth = 0; let upwardDepth = 0; let exfilDepth = 0;
  const fast = carry && options.kernel ? options.kernel(arena, ws, carry) : null;
  const est = { anyActive: false, maxDiff: 0 };
  const res: LateralSubstepSums = { lateralDepth: 0, upwardDepth: 0, exfilDepth: 0 };

  while (remainingDt > REMAINING_DT_EPS) {
    if (fast) fast.estimate(params, est);
    else Object.assign(est, estimateActiveDiffusivity(arena, params, carry));
    if (!est.anyActive) break;
    const dtSafe = est.maxDiff > 0 ? (DIFFUSIVE_CFL_LIMIT * dx * dx) / est.maxDiff : remainingDt;
    const needed = Math.max(1, Math.ceil(remainingDt / dtSafe));
    const chunkSteps = Math.min(needed, params.maxSubsteps);
    const subDt = chunkSteps === needed ? remainingDt / chunkSteps : dtSafe;
    const dtOverDx = subDt / dx;
    for (let sub = 0; sub < chunkSteps; sub++) {
      if (fast) fast.substep(params, dtOverDx, activateTiles, res);
      else Object.assign(res, runSingleLateralSubstep(arena, ws, params, carry, dtOverDx, activateTiles));
      lateralDepth += res.lateralDepth; upwardDepth += res.upwardDepth; exfilDepth += res.exfilDepth;
    }
    totalSubsteps += chunkSteps;
    remainingDt = chunkSteps === needed ? 0 : Math.max(0, remainingDt - subDt * chunkSteps);
  }

  if (totalSubsteps === 0) {
    if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
    return EMPTY_LATERAL_RESULT;
  }

  let exfiltratingCellCount = 0;
  for (let i = 0; i < arena.cellCount; i++) if (ws.exfilCells[i] === 1) exfiltratingCellCount++;
  const cellArea = dx * dx;
  if (options.ledger) reconcileArenaMassBalance(options.ledger, arena);
  return {
    lateralVolumeM3: lateralDepth * cellArea, upwardCascadeVolumeM3: upwardDepth * cellArea,
    exfiltratedVolumeM3: exfilDepth * cellArea, exfiltratingCellCount, substepsUsed: totalSubsteps,
  };
}
