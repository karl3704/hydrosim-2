import { describe, expect, it } from 'vitest';
import { checkCbrtParity } from '../../src/core/engine/wasm/wasmParityProbe';
import { createWasmSweRuntime, getWasmSweUnsupportedReason } from '../../src/core/engine/wasm/wasmSweRuntime';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { TILE_ACTIVE, TILE_CORE_MARKER, TILE_INACTIVE, markCellActive } from '../../src/core/state/tileMask';
import { activateTilesWithWetCells } from '../../src/core/vegetation/rainKernel';

/** Session 27 — per-tile wake scan after rain and the runtime cbrt parity probe. */

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

describe('Session 27 — tile wake-up after rain', () => {
  it('per-tile scan gives exactly the tile flags of markCellActive per wet cell', () => {
    const cfg = createGridConfig({ nx: 96, ny: 80, dx: 1 });
    for (let seed = 1; seed <= 40; seed++) {
      const r = lcg(seed);
      const a = createSimStateArena(cfg); const b = createSimStateArena(cfg);
      const wetShare = [0, 0.0005, 0.01, 0.2, 1][seed % 5]!;
      for (let i = 0; i < a.cellCount; i++) {
        const u = r();
        const h = u < wetShare ? 0.01 * r() : u < wetShare + 0.01 ? -0 : u < wetShare + 0.02 ? Number.NaN : 0;
        a.h[i] = h; b.h[i] = h;
      }
      for (let t = 0; t < a.activeTiles.length; t++) {
        const v = [TILE_INACTIVE, TILE_INACTIVE, TILE_ACTIVE, TILE_CORE_MARKER][Math.floor(r() * 4)]!;
        a.activeTiles[t] = v; b.activeTiles[t] = v;
      }
      for (let i = 0; i < a.cellCount; i++) if ((a.h[i] ?? 0) > 0) markCellActive(a, i % cfg.nx, (i / cfg.nx) | 0, 'cardinal');
      activateTilesWithWetCells(b);
      expect(Array.from(b.activeTiles)).toEqual(Array.from(a.activeTiles));
    }
  });
});

describe('Session 27 — runtime cbrt parity probe', () => {
  it('accepts this engine (V8 Math.cbrt = fdlibm) and rejects a cbrt that is off by one bit', () => {
    expect(getWasmSweUnsupportedReason()).toBeNull();
    const runtime = createWasmSweRuntime(createGridConfig({ nx: 16, ny: 16, dx: 1 }))!;
    expect(checkCbrtParity(runtime.cbrt)).toBeNull();
    expect(checkCbrtParity(Math.cbrt)).toBeNull();
    const dv = new DataView(new ArrayBuffer(8));
    const offByOneUlp = (x: number): number => {
      const y = Math.cbrt(x);
      if (!(y > 1)) return y;
      dv.setFloat64(0, y); dv.setBigUint64(0, dv.getBigUint64(0) + 1n); return dv.getFloat64(0);
    };
    expect(checkCbrtParity(offByOneUlp)).toMatch(/Math\.cbrt differs/);
  });
});
