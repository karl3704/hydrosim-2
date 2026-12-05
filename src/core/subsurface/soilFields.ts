import { type SimStateArena } from '../state/arena';

/**
 * Zeroed views for soil-kernel buffers (Session 27.1): in the compute backend's memory when it placed the soil
 * fields there (so its WebAssembly kernels can read them zero-copy), else — or if that memory is full — on the
 * heap, where the TypeScript loops run with identical results.
 */
function soilAllocator(arena: SimStateArena) {
  const alloc = arena.sweAllocator;
  return alloc?.placesSoilFields === true ? alloc : null;
}

export function soilFieldF32(arena: SimStateArena, length: number): Float32Array {
  const alloc = soilAllocator(arena);
  if (alloc) try { return alloc.float32(length); } catch { /* memory full → heap */ }
  return new Float32Array(length);
}

export function soilFieldF64(arena: SimStateArena, length: number): Float64Array {
  const alloc = soilAllocator(arena);
  if (alloc?.float64) try { return alloc.float64(length); } catch { /* memory full → heap */ }
  return new Float64Array(length);
}

export function soilFieldU8(arena: SimStateArena, length: number): Uint8Array {
  const alloc = soilAllocator(arena);
  if (alloc) try { return alloc.uint8(length); } catch { /* memory full → heap */ }
  return new Uint8Array(length);
}
