import { TILE_CORE_MARKER, TILE_INACTIVE } from '../../state/tileMask';
import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, cont, f64, forRange, get, gt, i32, ifThen, loadF32, mul, ne, or, set, shl,
  type Stmt,
} from './wasmDsl';
import { tileParams } from './sweCellKernels';

/**
 * Wet-tile scan for `rebuildActiveTiles` (mirror of `isTileWet`): a tile becomes TILE_CORE_MARKER as soon as
 * one cell has `h > wetEps`, `qx !== 0` or `qy !== 0` (NaN momentum counts as wet, exactly like `!==`).
 * Pure comparisons — no rounding involved — so the result is identical by construction.
 */
export function buildWetTileScan(): WasmFunctionDef {
  const fb = new WasmFnBuilder('wetTileScan', []);
  const p = tileParams(fb);
  const pH = fb.param('pH', I32); const pQx = fb.param('pQx', I32); const pQy = fb.param('pQy', I32);
  const wetEps = fb.param('wetEps', F64);
  const ty = fb.local('ty', I32); const tx = fb.local('tx', I32); const ly = fb.local('ly', I32); const lx = fb.local('lx', I32);
  const row = fb.local('row', I32); const idx = fb.local('idx', I32); const tIdx = fb.local('tIdx', I32);
  const wet = fb.local('wet', I32);
  const storeTile = (value: number): Stmt => (c) => {
    add(get(p.pAct), get(tIdx)).emit(c); i32(value).emit(c); c.out.push(0x3a, 0x00, 0x00);
  };
  return fb.build([
    forRange(ty, i32(0), get(p.tilesY), [
      forRange(tx, i32(0), get(p.tilesX), [
        set(tIdx, add(mul(get(ty), get(p.tilesX)), get(tx))),
        set(wet, i32(0)),
        forRange(ly, i32(0), i32(16), [
          set(row, add(mul(add(shl(get(ty), i32(4)), get(ly)), get(p.nx)), shl(get(tx), i32(4)))),
          forRange(lx, i32(0), i32(16), [
            set(idx, add(get(row), get(lx))),
            ifThen(or(or(
              gt(loadF32(get(pH), get(idx)), get(wetEps)),
              ne(loadF32(get(pQx), get(idx)), f64(0))),
              ne(loadF32(get(pQy), get(idx)), f64(0))), [set(wet, i32(1))]),
          ]),
          ifThen(ne(get(wet), i32(0)), [storeTile(TILE_CORE_MARKER), cont('tileScan')]),
        ]),
        storeTile(TILE_INACTIVE),
      ], 'tileScan'),
    ]),
  ]);
}
