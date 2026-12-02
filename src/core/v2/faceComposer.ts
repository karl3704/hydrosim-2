import { NO_BARRIER, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';

export interface FaceContributionSource {
  getFaceCrest(axis: 'x' | 'y', faceIndex: number): number;
}

export interface ElevationModifierSource {
  getCellExcavationDepthM(cellIdx: number): number;
}

/**
 * Shared immutable-baseline composer for cell faces (`barrierX`/`barrierY`) and bed elevation (`z`).
 * Prevents buildings, flood defences, collapsed cellar pits, and terrain brushes from overwriting each other.
 */
export interface ArenaV2Composer {
  readonly nx: number;
  readonly ny: number;
  readonly baseBarriersX: Map<number, number>;
  readonly baseBarriersY: Map<number, number>;
  readonly baseElevation: Map<number, number>;
  buildingFaces: FaceContributionSource | null;
  defenceFaces: FaceContributionSource | null;
  buildingElevation: ElevationModifierSource | null;
  defenceElevation: ElevationModifierSource | null;
}

const arenaComposers = new WeakMap<SimStateArena, ArenaV2Composer>();

/** Returns the shared v2 face/elevation composer associated with a SimStateArena. */
export function getOrCreateArenaV2Composer(arena: SimStateArena): ArenaV2Composer {
  let composer = arenaComposers.get(arena);
  if (!composer || composer.nx !== arena.config.nx || composer.ny !== arena.config.ny) {
    composer = {
      nx: arena.config.nx,
      ny: arena.config.ny,
      baseBarriersX: new Map(),
      baseBarriersY: new Map(),
      baseElevation: new Map(),
      buildingFaces: null,
      defenceFaces: null,
      buildingElevation: null,
      defenceElevation: null,
    };
    arenaComposers.set(arena, composer);
  }
  return composer;
}

/** Captures the pre-v2 terrain barrier crest once before any building or defence modifies the face. */
export function recordBaseBarrierFace(
  composer: ArenaV2Composer,
  arena: SimStateArena,
  axis: 'x' | 'y',
  faceIndex: number,
): number {
  const baseMap = axis === 'x' ? composer.baseBarriersX : composer.baseBarriersY;
  const existing = baseMap.get(faceIndex);
  if (existing !== undefined) return existing;
  const barriers = axis === 'x' ? arena.barrierX : arena.barrierY;
  const baseVal = barriers[faceIndex] ?? NO_BARRIER;
  baseMap.set(faceIndex, baseVal);
  return baseVal;
}

/** Updates the terrain baseline barrier (for direct user draw_barrier edits) and recomposes the face. */
export function setBaseBarrierFace(
  arena: SimStateArena,
  axis: 'x' | 'y',
  faceIndex: number,
  crestM: number,
): void {
  const composer = getOrCreateArenaV2Composer(arena);
  const baseMap = axis === 'x' ? composer.baseBarriersX : composer.baseBarriersY;
  baseMap.set(faceIndex, crestM);
  recomposeBarrierFace(composer, arena, axis, faceIndex);
}

/** Captures the pre-v2 bed elevation once before any retention basin or collapse cellar pit lowers z. */
export function recordBaseElevation(
  composer: ArenaV2Composer,
  arena: SimStateArena,
  cellIdx: number,
): number {
  const existing = composer.baseElevation.get(cellIdx);
  if (existing !== undefined) return existing;
  const baseZ = arena.z[cellIdx] ?? 0;
  composer.baseElevation.set(cellIdx, baseZ);
  return baseZ;
}

/** Returns the pre-v2 baseline bed elevation for a cell without mutating the baseline map. */
export function getBaseElevation(composer: ArenaV2Composer, arena: SimStateArena, cellIdx: number): number {
  return composer.baseElevation.get(cellIdx) ?? (arena.z[cellIdx] ?? 0);
}

/** Shifts the terrain baseline elevation for a cell edited by a terrain brush (P2-1) and recomposes z. */
export function applyTerrainDeltaToBaseElevation(
  arena: SimStateArena,
  cellIdx: number,
  deltaM: number,
): void {
  const composer = arenaComposers.get(arena);
  if (composer && composer.baseElevation.has(cellIdx)) {
    composer.baseElevation.set(cellIdx, Math.fround(composer.baseElevation.get(cellIdx)! + deltaM));
    recomposeCellElevation(composer, arena, cellIdx);
  } else {
    arena.z[cellIdx] = Math.fround((arena.z[cellIdx] ?? 0) + deltaM);
  }
}

/** Replaces the live elevation of a cell (e.g. smooth brush) while preserving active v2 excavation offset. */
export function setEditedLiveElevation(
  arena: SimStateArena,
  cellIdx: number,
  newLiveZ: number,
): void {
  const composer = arenaComposers.get(arena);
  if (composer && composer.baseElevation.has(cellIdx)) {
    const offset = Math.max(
      composer.defenceElevation?.getCellExcavationDepthM(cellIdx) ?? 0,
      composer.buildingElevation?.getCellExcavationDepthM(cellIdx) ?? 0,
    );
    composer.baseElevation.set(cellIdx, Math.fround(newLiveZ + offset));
    recomposeCellElevation(composer, arena, cellIdx);
  } else {
    arena.z[cellIdx] = Math.fround(newLiveZ);
  }
}

/** Deterministically computes `max(base, activeDefences, intactBuildingWalls / collapsedRubble)` on one face. */
export function recomposeBarrierFace(
  composer: ArenaV2Composer,
  arena: SimStateArena,
  axis: 'x' | 'y',
  faceIndex: number,
): void {
  const baseMap = axis === 'x' ? composer.baseBarriersX : composer.baseBarriersY;
  const barriers = axis === 'x' ? arena.barrierX : arena.barrierY;
  let crest = baseMap.get(faceIndex) ?? (barriers[faceIndex] ?? NO_BARRIER);
  const defCrest = composer.defenceFaces?.getFaceCrest(axis, faceIndex) ?? NO_BARRIER;
  if (defCrest > crest) crest = defCrest;
  const bldgCrest = composer.buildingFaces?.getFaceCrest(axis, faceIndex) ?? NO_BARRIER;
  if (bldgCrest > crest) crest = bldgCrest;
  barriers[faceIndex] = crest;

  const { nx, ny } = arena.config;
  if (axis === 'x') {
    const x = faceIndex % (nx + 1);
    const y = (faceIndex - x) / (nx + 1);
    if (x > 0) markCellActive(arena, x - 1, y, 'cardinal');
    if (x < nx) markCellActive(arena, x, y, 'cardinal');
  } else {
    const x = faceIndex % nx;
    const y = (faceIndex - x) / nx;
    if (y > 0) markCellActive(arena, x, y - 1, 'cardinal');
    if (y < ny) markCellActive(arena, x, y, 'cardinal');
  }
}

/** Deterministically recomposes bed elevation `z = baseZ - max(basinExcavation, collapsedCellarPit)` for a cell. */
export function recomposeCellElevation(
  composer: ArenaV2Composer,
  arena: SimStateArena,
  cellIdx: number,
): void {
  const baseZ = composer.baseElevation.get(cellIdx);
  if (baseZ === undefined) return;
  const defDepth = composer.defenceElevation?.getCellExcavationDepthM(cellIdx) ?? 0;
  const bldgDepth = composer.buildingElevation?.getCellExcavationDepthM(cellIdx) ?? 0;
  const depth = Math.max(0, defDepth, bldgDepth);
  arena.z[cellIdx] = Math.fround(baseZ - depth);
  const nx = arena.config.nx;
  markCellActive(arena, cellIdx % nx, (cellIdx / nx) | 0, 'cardinal');
}

/** Recomposes every tracked barrier face in the composer (used on clear/reset). */
export function recomposeAllTrackedBarrierFaces(composer: ArenaV2Composer, arena: SimStateArena): void {
  for (const [fIdx] of composer.baseBarriersX) recomposeBarrierFace(composer, arena, 'x', fIdx);
  for (const [fIdx] of composer.baseBarriersY) recomposeBarrierFace(composer, arena, 'y', fIdx);
}

/** Recomposes every tracked cell elevation in the composer (used on clear/reset). */
export function recomposeAllTrackedElevations(composer: ArenaV2Composer, arena: SimStateArena): void {
  for (const [cellIdx] of composer.baseElevation) recomposeCellElevation(composer, arena, cellIdx);
}
