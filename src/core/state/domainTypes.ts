/**
 * Map domain mask types (Session 25.1). Dependency-free so `arena.ts`, `tileMask.ts` and `domainMask.ts`
 * can share them without import cycles.
 */
export type DomainEdgeMode = 'wall' | 'outfall';

export const DOMAIN_OUTSIDE = 0;
export const DOMAIN_INSIDE = 1;

export interface DomainMaskState {
  /** Owned copy, 1 = inside, 0 = outside [cellCount]. */
  readonly mask: Uint8Array;
  readonly edge: DomainEdgeMode;
  readonly insideCount: number;
  /** 1 = tile contains an inside cell or a ring cell (the only tiles the SWE step may visit). */
  readonly relevantTiles: Uint8Array;
  /** Outside cells 4-adjacent to the map (drained every SWE step in `'outfall'` mode; outlet cells only for `'wall'`). */
  readonly drainCells: Int32Array;
  /** `'wall'` edge only: ring cells left open as a free outfall (catchment outlet, Session 25.2), sorted, may be empty. */
  readonly outletCells: Int32Array;
}

/** Mutable per-arena holder (the arena object itself is frozen). `null` = whole rectangle is the map. */
export interface DomainSlot {
  state: DomainMaskState | null;
}

export function createDomainSlot(): DomainSlot {
  return { state: null };
}
