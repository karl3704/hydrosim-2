import { type SimStateArena } from '../state/arena';
import { canopyFieldF32 } from '../vegetation/rainKernel';

/** Self-invalidating Kahan carry buffer eliminating Float32 trickle drift in arena.snowSwe. */
export interface SnowCarryState {
  readonly cellCount: number; readonly snowCarry: Float32Array; readonly snowPrev: Float32Array;
}

/** Session 27: the carries live next to `snowSwe` (backend memory when it placed the canopy/snow fields). */
export function createSnowCarryState(arena: SimStateArena): SnowCarryState {
  const snowPrev = canopyFieldF32(arena, arena.cellCount); snowPrev.set(arena.snowSwe);
  return { cellCount: arena.cellCount, snowCarry: canopyFieldF32(arena, arena.cellCount), snowPrev };
}

export function resetSnowCarryState(carry: SnowCarryState, arena: SimStateArena): void {
  validateSnowCarryState(carry, arena);
  carry.snowCarry.fill(0); carry.snowPrev.set(arena.snowSwe);
}

export function validateSnowCarryState(carry: SnowCarryState, arena: SimStateArena): void {
  if (carry.cellCount !== arena.cellCount || carry.snowCarry.length !== arena.cellCount || carry.snowPrev.length !== arena.cellCount) {
    throw new RangeError('SnowCarryState dimensions do not match SimStateArena.');
  }
}
