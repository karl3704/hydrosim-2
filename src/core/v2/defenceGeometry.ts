import { NO_BARRIER, barrierXIndex, barrierYIndex, cellIndex, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import { type Season, type VegTypeId } from '../state/vegetationSpecs';
import { applyVegetationToCell, computeCanopyCapacityM } from '../vegetation/interception';
import { type DefenceCostBreakdown, type DefenceFaceInput, type DefenceKind } from './defenceCatalog';

export interface ResolvedDefenceFace {
  readonly axis: 'x' | 'y';
  readonly x: number;
  readonly y: number;
  readonly faceIndex: number;
  readonly crestM: number;
  readonly heightAboveBedM: number;
}

export interface CellVegetationSnapshot {
  readonly landuseId: number;
  readonly vegType: VegTypeId;
  readonly vegAge: number;
  readonly lai: number;
  readonly manningN: number;
}

export interface AppliedDefenceState {
  readonly id: string;
  readonly kind: DefenceKind;
  readonly faces: readonly ResolvedDefenceFace[];
  readonly cellIndices: Uint32Array;
  readonly excavationDepthM: number;
  readonly vegType: VegTypeId | null;
  readonly vegAgeYears: number;
  readonly capexOverrideEur?: number;
  readonly annualOpexOverrideEur?: number;
  deployed: boolean;
  deploymentCount: number;
  cost: DefenceCostBreakdown;
}

export interface DefenceSystem {
  readonly nx: number;
  readonly ny: number;
  budgetCapEur: number | null;
  horizonYears: number;
  discountRate: number;
  readonly defences: AppliedDefenceState[];
  readonly byId: Map<string, AppliedDefenceState>;
  readonly baseBarriersX: Map<number, number>;
  readonly baseBarriersY: Map<number, number>;
  readonly baseElevation: Map<number, number>;
  readonly baseVegetation: Map<number, CellVegetationSnapshot>;
}

function getBaseZ(arena: SimStateArena, system: DefenceSystem, idx: number): number {
  return system.baseElevation.get(idx) ?? (arena.z[idx] ?? 0);
}

/** Validates, deduplicates, and resolves defence faces against pre-defence arena elevations. */
export function resolveDefenceFaces(
  arena: SimStateArena, system: DefenceSystem, inputs: readonly DefenceFaceInput[], defaultHeightM: number,
): ResolvedDefenceFace[] {
  const { nx, ny } = arena.config;
  const seen = new Set<string>();
  const resolved: ResolvedDefenceFace[] = [];
  for (const f of inputs) {
    if (!Number.isInteger(f.x) || !Number.isInteger(f.y)) {
      throw new RangeError(`Defence face coordinates must be integers, got (${f.x}, ${f.y}).`);
    }
    let faceIndex: number;
    let zEdgeMax = -Infinity;
    if (f.axis === 'x') {
      if (f.x < 0 || f.x > nx || f.y < 0 || f.y >= ny) {
        throw new RangeError(`X-face (${f.x}, ${f.y}) outside [0..${nx}] x [0..${ny - 1}].`);
      }
      faceIndex = barrierXIndex(nx, f.x, f.y);
      if (f.x > 0) zEdgeMax = Math.max(zEdgeMax, getBaseZ(arena, system, cellIndex(nx, f.x - 1, f.y)));
      if (f.x < nx) zEdgeMax = Math.max(zEdgeMax, getBaseZ(arena, system, cellIndex(nx, f.x, f.y)));
    } else {
      if (f.x < 0 || f.x >= nx || f.y < 0 || f.y > ny) {
        throw new RangeError(`Y-face (${f.x}, ${f.y}) outside [0..${nx - 1}] x [0..${ny}].`);
      }
      faceIndex = barrierYIndex(nx, f.x, f.y);
      if (f.y > 0) zEdgeMax = Math.max(zEdgeMax, getBaseZ(arena, system, cellIndex(nx, f.x, f.y - 1)));
      if (f.y < ny) zEdgeMax = Math.max(zEdgeMax, getBaseZ(arena, system, cellIndex(nx, f.x, f.y)));
    }
    const key = `${f.axis}:${faceIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const crestM = f.crestM !== undefined ? Math.fround(f.crestM) : Math.fround(zEdgeMax + defaultHeightM);
    if (!Number.isFinite(crestM)) throw new RangeError(`Barrier crestM must be finite, got ${f.crestM}.`);
    const baseMap = f.axis === 'x' ? system.baseBarriersX : system.baseBarriersY;
    const barriers = f.axis === 'x' ? arena.barrierX : arena.barrierY;
    if (!baseMap.has(faceIndex)) baseMap.set(faceIndex, barriers[faceIndex] ?? NO_BARRIER);
    resolved.push({ axis: f.axis, x: f.x, y: f.y, faceIndex, crestM, heightAboveBedM: Math.max(0, crestM - zEdgeMax) });
  }
  return resolved;
}

/** Validates and deduplicates grid cell coordinates into flat indices. */
export function resolveDefenceCells(arena: SimStateArena, cells: readonly (readonly [number, number])[]): Uint32Array {
  const { nx, ny } = arena.config;
  const unique = new Set<number>();
  for (const [x, y] of cells) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= nx || y < 0 || y >= ny) {
      throw new RangeError(`Defence cell (${x}, ${y}) outside [0..${nx - 1}] x [0..${ny - 1}].`);
    }
    unique.add(cellIndex(nx, x, y));
  }
  return Uint32Array.from(unique);
}

function dripExcessCanopyConservatively(arena: SimStateArena, idx: number, vegType: number, lai: number): void {
  const sOld = arena.canopyStorage[idx] ?? 0;
  if (sOld <= 0) return;
  const sMax = computeCanopyCapacityM(vegType, lai);
  if (sOld <= sMax) return;
  const sNew = Math.fround(sMax);
  const drip = sOld - sNew;
  arena.canopyStorage[idx] = sNew;
  arena.h[idx] = Math.fround((arena.h[idx] ?? 0) + drip);
  const nx = arena.config.nx;
  markCellActive(arena, idx % nx, (idx / nx) | 0, 'cardinal');
}

/** Deterministically recomputes all defence-touched arena faces, elevations & vegetation from baselines. */
export function recomputeArenaFromDefences(arena: SimStateArena, system: DefenceSystem, season: Season): void {
  const { nx, ny } = arena.config;
  for (const [fIdx, base] of system.baseBarriersX) arena.barrierX[fIdx] = base;
  for (const [fIdx, base] of system.baseBarriersY) arena.barrierY[fIdx] = base;
  for (const [idx, baseZ] of system.baseElevation) arena.z[idx] = baseZ;
  for (const [idx, snap] of system.baseVegetation) {
    arena.landuseId[idx] = snap.landuseId;
    arena.vegType[idx] = snap.vegType;
    arena.vegAge[idx] = snap.vegAge;
    arena.lai[idx] = snap.lai;
    arena.manningN[idx] = snap.manningN;
  }

  const maxDepthByCell = new Map<number, number>();
  for (const d of system.defences) {
    if (d.kind === 'retention_basin') {
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        if (d.excavationDepthM > (maxDepthByCell.get(idx) ?? 0)) maxDepthByCell.set(idx, d.excavationDepthM);
      }
    }
    if (d.deployed) {
      for (const f of d.faces) {
        const barriers = f.axis === 'x' ? arena.barrierX : arena.barrierY;
        barriers[f.faceIndex] = Math.max(barriers[f.faceIndex] ?? NO_BARRIER, f.crestM);
      }
    }
    if (d.kind === 'afforestation' && d.vegType !== null) {
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        arena.landuseId[idx] = d.vegType;
        applyVegetationToCell(arena, idx, d.vegType, d.vegAgeYears, season, true);
      }
    }
  }

  for (const [idx, depth] of maxDepthByCell) {
    arena.z[idx] = Math.fround((system.baseElevation.get(idx) ?? (arena.z[idx] ?? 0)) - depth);
  }
  for (const [idx] of system.baseElevation) markCellActive(arena, idx % nx, (idx / nx) | 0, 'cardinal');
  for (const [idx] of system.baseVegetation) {
    dripExcessCanopyConservatively(arena, idx, arena.vegType[idx] ?? 0, arena.lai[idx] ?? 0);
    markCellActive(arena, idx % nx, (idx / nx) | 0, 'cardinal');
  }
  for (const [fIdx] of system.baseBarriersX) {
    const x = fIdx % (nx + 1);
    const y = (fIdx - x) / (nx + 1);
    if (x > 0) markCellActive(arena, x - 1, y, 'cardinal');
    if (x < nx) markCellActive(arena, x, y, 'cardinal');
  }
  for (const [fIdx] of system.baseBarriersY) {
    const x = fIdx % nx;
    const y = (fIdx - x) / nx;
    if (y > 0) markCellActive(arena, x, y - 1, 'cardinal');
    if (y < ny) markCellActive(arena, x, y, 'cardinal');
  }
}
