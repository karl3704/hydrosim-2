import { NO_BARRIER, barrierXIndex, barrierYIndex, cellIndex, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import { type Season, type VegTypeId } from '../state/vegetationSpecs';
import { applyVegetationToCell, computeCanopyCapacityM } from '../vegetation/interception';
import { type DefenceCostBreakdown, type DefenceFaceInput, type DefenceKind } from './defenceCatalog';
import {
  getBaseElevation,
  getOrCreateArenaV2Composer,
  recomposeBarrierFace,
  recomposeCellElevation,
  recordBaseBarrierFace,
  recordBaseElevation,
  type ArenaV2Composer,
} from './faceComposer';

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
  readonly faceRefsX: Map<number, Array<{ readonly defence: AppliedDefenceState; readonly crestM: number }>>;
  readonly faceRefsY: Map<number, Array<{ readonly defence: AppliedDefenceState; readonly crestM: number }>>;
  readonly basinDepthByCell: Map<number, number>;
  readonly baseVegetation: Map<number, CellVegetationSnapshot>;
}

export interface DefenceCarryOptions {
  readonly hCarry?: Float32Array | null;
  readonly hPrev?: Float32Array | null;
}

/** Attaches a DefenceSystem to the shared ArenaV2Composer for deterministic face/elevation composition. */
export function attachDefenceComposerSources(arena: SimStateArena, system: DefenceSystem): ArenaV2Composer {
  const composer = getOrCreateArenaV2Composer(arena);
  composer.defenceFaces = {
    getFaceCrest(axis, faceIndex) {
      const refs = axis === 'x' ? system.faceRefsX.get(faceIndex) : system.faceRefsY.get(faceIndex);
      if (!refs || refs.length === 0) return NO_BARRIER;
      let crest = NO_BARRIER;
      for (let i = 0; i < refs.length; i++) {
        const entry = refs[i]!;
        if (entry.defence.deployed && entry.crestM > crest) crest = entry.crestM;
      }
      return crest;
    },
  };
  composer.defenceElevation = {
    getCellExcavationDepthM(cellIdx) {
      return system.basinDepthByCell.get(cellIdx) ?? 0;
    },
  };
  return composer;
}

/** Pure validation & resolution of defence faces BEFORE recording any baselines (P2-10). */
export function validateAndResolveDefenceFaces(
  arena: SimStateArena, inputs: readonly DefenceFaceInput[], defaultHeightM: number,
): ResolvedDefenceFace[] {
  const { nx, ny } = arena.config;
  const composer = getOrCreateArenaV2Composer(arena);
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
      if (f.x > 0) zEdgeMax = Math.max(zEdgeMax, getBaseElevation(composer, arena, cellIndex(nx, f.x - 1, f.y)));
      if (f.x < nx) zEdgeMax = Math.max(zEdgeMax, getBaseElevation(composer, arena, cellIndex(nx, f.x, f.y)));
    } else if (f.axis === 'y') {
      if (f.x < 0 || f.x >= nx || f.y < 0 || f.y > ny) {
        throw new RangeError(`Y-face (${f.x}, ${f.y}) outside [0..${nx - 1}] x [0..${ny}].`);
      }
      faceIndex = barrierYIndex(nx, f.x, f.y);
      if (f.y > 0) zEdgeMax = Math.max(zEdgeMax, getBaseElevation(composer, arena, cellIndex(nx, f.x, f.y - 1)));
      if (f.y < ny) zEdgeMax = Math.max(zEdgeMax, getBaseElevation(composer, arena, cellIndex(nx, f.x, f.y)));
    } else {
      throw new RangeError(`Defence face axis must be "x" or "y", got "${String(f.axis)}".`);
    }
    const key = `${f.axis}:${faceIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const crestM = f.crestM !== undefined ? Math.fround(f.crestM) : Math.fround(zEdgeMax + defaultHeightM);
    if (!Number.isFinite(crestM)) throw new RangeError(`Barrier crestM must be finite, got ${f.crestM}.`);
    resolved.push({ axis: f.axis, x: f.x, y: f.y, faceIndex, crestM, heightAboveBedM: Math.max(0, crestM - zEdgeMax) });
  }
  return resolved;
}

/** Validates and deduplicates grid cell coordinates into flat indices (pure, side-effect-free). */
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

/** Updates defence baseline vegetation when a user explicitly paints landuse onto a tracked cell (P2-1). */
export function updateDefenceBaseVegetationCell(
  arena: SimStateArena, system: DefenceSystem | null | undefined, idx: number,
): void {
  if (!system || !system.baseVegetation.has(idx)) return;
  system.baseVegetation.set(idx, {
    landuseId: arena.landuseId[idx] ?? 0,
    vegType: (arena.vegType[idx] ?? 0) as VegTypeId,
    vegAge: arena.vegAge[idx] ?? 0,
    lai: arena.lai[idx] ?? 0,
    manningN: arena.manningN[idx] ?? 0.03,
  });
}

function dripExcessCanopyConservatively(
  arena: SimStateArena, idx: number, vegType: number, lai: number, carry?: DefenceCarryOptions,
): void {
  const sOld = arena.canopyStorage[idx] ?? 0;
  if (sOld <= 0) return;
  const sMax = computeCanopyCapacityM(vegType, lai);
  if (sOld <= sMax) return;
  const sNew = Math.fround(sMax);
  const drip = sOld - sNew;
  arena.canopyStorage[idx] = sNew;
  const hCarry = carry?.hCarry ?? null;
  const hPrev = carry?.hPrev ?? null;
  if (hCarry && hPrev) {
    const hCur = arena.h[idx] ?? 0;
    const hC = hCur === (hPrev[idx] ?? 0) ? (hCarry[idx] ?? 0) : 0;
    const hExact = hCur + hC + drip;
    const hNext = Math.fround(hExact);
    arena.h[idx] = hNext; hPrev[idx] = hNext; hCarry[idx] = hExact - hNext;
  } else {
    arena.h[idx] = Math.fround((arena.h[idx] ?? 0) + drip);
  }
  const nx = arena.config.nx;
  markCellActive(arena, idx % nx, (idx / nx) | 0, 'cardinal');
}

/** Rebuilds defence face/basin indexes & deterministically recomposes all touched faces, z, and veg. */
export function recomputeArenaFromDefences(
  arena: SimStateArena,
  system: DefenceSystem,
  season: Season,
  extraTouched?: {
    readonly facesX?: readonly number[];
    readonly facesY?: readonly number[];
    readonly cellsZ?: readonly number[];
    readonly carry?: DefenceCarryOptions;
  },
): void {
  const composer = attachDefenceComposerSources(arena, system);
  const touchedX = new Set<number>(extraTouched?.facesX ?? []);
  const touchedY = new Set<number>(extraTouched?.facesY ?? []);
  const touchedZ = new Set<number>(extraTouched?.cellsZ ?? []);
  for (const [fIdx] of system.faceRefsX) touchedX.add(fIdx);
  for (const [fIdx] of system.faceRefsY) touchedY.add(fIdx);
  for (const [cellIdx] of system.basinDepthByCell) touchedZ.add(cellIdx);

  system.faceRefsX.clear();
  system.faceRefsY.clear();
  system.basinDepthByCell.clear();

  for (const [idx, snap] of system.baseVegetation) {
    arena.landuseId[idx] = snap.landuseId;
    arena.vegType[idx] = snap.vegType;
    arena.vegAge[idx] = snap.vegAge;
    arena.lai[idx] = snap.lai;
    arena.manningN[idx] = snap.manningN;
  }

  for (const d of system.defences) {
    if (d.kind === 'retention_basin') {
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        recordBaseElevation(composer, arena, idx);
        touchedZ.add(idx);
        if (d.excavationDepthM > (system.basinDepthByCell.get(idx) ?? 0)) {
          system.basinDepthByCell.set(idx, d.excavationDepthM);
        }
      }
    }
    for (const f of d.faces) {
      recordBaseBarrierFace(composer, arena, f.axis, f.faceIndex);
      const map = f.axis === 'x' ? system.faceRefsX : system.faceRefsY;
      const list = map.get(f.faceIndex);
      if (list) list.push({ defence: d, crestM: f.crestM });
      else map.set(f.faceIndex, [{ defence: d, crestM: f.crestM }]);
      if (f.axis === 'x') touchedX.add(f.faceIndex);
      else touchedY.add(f.faceIndex);
    }
    if (d.kind === 'afforestation' && d.vegType !== null) {
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        arena.landuseId[idx] = d.vegType;
        applyVegetationToCell(arena, idx, d.vegType, d.vegAgeYears, season, true);
      }
    }
  }

  for (const fIdx of touchedX) recomposeBarrierFace(composer, arena, 'x', fIdx);
  for (const fIdx of touchedY) recomposeBarrierFace(composer, arena, 'y', fIdx);
  for (const cellIdx of touchedZ) recomposeCellElevation(composer, arena, cellIdx);

  const nx = arena.config.nx;
  for (const [idx] of system.baseVegetation) {
    dripExcessCanopyConservatively(arena, idx, arena.vegType[idx] ?? 0, arena.lai[idx] ?? 0, extraTouched?.carry);
    markCellActive(arena, idx % nx, (idx / nx) | 0, 'cardinal');
  }
}
