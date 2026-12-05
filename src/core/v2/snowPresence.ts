import { type SimStateArena } from '../state/arena';

/**
 * Per-step "does any cell need snow logic?" pre-scan of `stepSnow` (Session 27). Pure comparisons, stopping
 * at the first hit, so an accelerated port (WebAssembly, `engine/wasm/snowScanWasm.ts`) is identical by
 * construction. `coldZ = null` checks only stored snow; otherwise cells at `z >= coldZ` count as well.
 */
export type SnowPresenceScanner = (
  arena: SimStateArena, snowCarry: Float32Array | null, coldZ: number | null,
) => boolean | null; // null = cannot run on these arrays → caller uses `snowPresenceJs`

/** TypeScript reference: true iff some cell has `snowSwe > 0`, a positive snow carry, or `z >= coldZ`. */
export function snowPresenceJs(arena: SimStateArena, snowCarry: Float32Array | null, coldZ: number | null): boolean {
  const { snowSwe, z, cellCount } = arena;
  for (let i = 0; i < cellCount; i++) {
    if (snowSwe[i]! > 0 || (snowCarry !== null && snowCarry[i]! > 0) || (coldZ !== null && z[i]! >= coldZ)) return true;
  }
  return false;
}
