import { TILE_ACTIVE, TILE_INACTIVE } from '../../state/tileMask';
import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, divU, eq, f64, fround, get, geU, gt, i32, ifExpr, ifThen, loadF32, loadF64, loadU8,
  lt, ltU, mul, set, shrU, storeF32, storeU8, sub, type Expr, type Local, type Stmt,
} from './wasmDsl';

/**
 * Building blocks shared by the WebAssembly soil kernels (Session 27.1). Each one mirrors a TypeScript helper
 * line by line — `readExactCarry`, `writeExactCarry`, `getLayerFieldCapacity`, `markCellActive(…, 'cardinal')` —
 * using only comparisons, `+ −`, f32 rounding and table loads, so they are identical by construction.
 */

/** Soil material tables in linear memory: 256 f64 entries each (NaN past the last material). */
export const SOIL_TABLE_ENTRIES = 256;

/** `exact = cur === prev[idx] ? cur + carry[idx] : cur` with `cur = val[idx]` (mirror of `readExactCarry`). */
export function readExact(out: Local, cur: Local, pVal: Expr, pPrev: Expr, pBuf: Expr, idx: Expr): Stmt[] {
  return [
    set(cur, loadF32(pVal, idx)),
    set(out, ifExpr(eq(get(cur), loadF32(pPrev, idx)), add(get(cur), loadF32(pBuf, idx)), get(cur))),
  ];
}

/** `next = fround(exact); val = prev = next; carry = exact − next` (mirror of `writeExactCarry`). */
export function writeExact(exact: Local, next: Local, pVal: Expr, pPrev: Expr, pBuf: Expr, idx: Expr): Stmt[] {
  return [
    set(next, fround(get(exact))),
    storeF32(pVal, idx, get(next)),
    storeF32(pPrev, idx, get(next)),
    storeF32(pBuf, idx, sub(get(exact), get(next))),
  ];
}

export interface SoilTablePtrs {
  /** f64 residual θ per material. */
  readonly pRes: Expr;
  /** f64 of the f32-rounded field capacity per material. */
  readonly pFc: Expr;
  readonly matLen: Expr;
}

/** Mirror of `getLayerFieldCapacity(matId, phi)`; needs two scratch f64 locals `a`, `b`. */
export function fieldCapacity(out: Local, matId: Expr, phi: Local, t: SoilTablePtrs, a: Local, b: Local): Stmt {
  return ifThen(geU(matId, t.matLen), [set(out, get(phi))], [
    // lo = res < phi ? res : phi; hi = fc < phi ? fc : phi; out = hi > lo ? hi : lo
    set(a, loadF64(t.pRes, matId)),
    set(a, ifExpr(lt(get(a), get(phi)), get(a), get(phi))),
    set(b, loadF64(t.pFc, matId)),
    set(b, ifExpr(lt(get(b), get(phi)), get(b), get(phi))),
    set(out, ifExpr(gt(get(b), get(a)), get(b), get(a))),
  ]);
}

/**
 * `markCellActive(arena, i % nx, (i / nx) | 0, 'cardinal')`: the cell's tile becomes TILE_ACTIVE, its four
 * neighbours only if they were TILE_INACTIVE. Signature: (i, nx, tilesX, tilesY, pAct) → void.
 */
export function buildMarkCell(): WasmFunctionDef {
  const fb = new WasmFnBuilder('markCellCardinal', [], false);
  const i = fb.param('i', I32); const nx = fb.param('nx', I32);
  const tilesX = fb.param('tilesX', I32); const tilesY = fb.param('tilesY', I32); const pAct = fb.param('pAct', I32);
  const y = fb.local('y', I32); const tx = fb.local('tx', I32); const ty = fb.local('ty', I32); const t = fb.local('t', I32);
  const wake = (cond: Expr, idx: Expr): Stmt => ifThen(cond, [
    set(t, idx),
    ifThen(eq(loadU8(get(pAct), get(t)), i32(TILE_INACTIVE)), [storeU8(get(pAct), get(t), i32(TILE_ACTIVE))]),
  ]);
  return fb.build([
    set(y, divU(get(i), get(nx))),
    set(tx, shrU(sub(get(i), mul(get(y), get(nx))), i32(4))),
    set(ty, shrU(get(y), i32(4))),
    storeU8(get(pAct), add(mul(get(ty), get(tilesX)), get(tx)), i32(TILE_ACTIVE)),
    wake(gt(get(tx), i32(0)), sub(add(mul(get(ty), get(tilesX)), get(tx)), i32(1))),
    wake(ltU(add(get(tx), i32(1)), get(tilesX)), add(add(mul(get(ty), get(tilesX)), get(tx)), i32(1))),
    wake(gt(get(ty), i32(0)), add(mul(sub(get(ty), i32(1)), get(tilesX)), get(tx))),
    wake(ltU(add(get(ty), i32(1)), get(tilesY)), add(mul(add(get(ty), i32(1)), get(tilesX)), get(tx))),
  ]);
}

export { F64, I32, f64 };
