import { GRAVITY, H_EPS } from '../../swe/hllFlux';
import { H_DRY_MOMENTUM } from '../../swe/friction';
import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, and, bitsOfF64, call, cont, divU, eq, extendI32U, f64, f64OfBits, fround,
  ge, geU, get, gt, i32, i64, ifExpr, ifThen, le, loadF32, loadU8, lt, ltU, memFill, mul, ne, neg, or, ret, set,
  shl, shrU, sqrt, storeF32, storeF64At, sub, wrapI64, xor, div, forRange, type Expr, type Local, type Stmt,
} from './wasmDsl';

/**
 * Per-cell SWE kernels (CFL scan, scratch clear, conservative update, semi-implicit Manning friction)
 * written as exact mirrors of `friction.ts` / `sweKernelsJs.ts`. Every arithmetic expression keeps the
 * TypeScript evaluation order so the IEEE-754 rounding sequence — and thus every result bit — is identical.
 */

export const H_EPS_4 = H_EPS * H_EPS * H_EPS * H_EPS;
const SQRT2 = Math.SQRT2;
/** Function index of `cbrt` inside the assembled module (it is defined first). */
export const CBRT_FN_INDEX = 0;

export interface TileLoopLocals { readonly x0: Local; readonly y0: Local }

/** Common tile-grid parameters every kernel takes first: (nx, tilesX, tilesY, pActiveTiles). */
export function tileParams(fb: WasmFnBuilder): { nx: Local; tilesX: Local; tilesY: Local; pAct: Local } {
  return { nx: fb.param('nx', I32), tilesX: fb.param('tilesX', I32), tilesY: fb.param('tilesY', I32), pAct: fb.param('pAct', I32) };
}

/** `for ty, tx: if (activeTiles[ty*tilesX+tx] === TILE_INACTIVE) continue; body(x0, y0)` — same order as JS. */
export function tileLoop(
  fb: WasmFnBuilder, p: { tilesX: Local; tilesY: Local; pAct: Local }, body: (t: TileLoopLocals) => Stmt[],
): Stmt {
  const ty = fb.local('ty', I32); const tx = fb.local('tx', I32);
  const x0 = fb.local('x0', I32); const y0 = fb.local('y0', I32);
  return forRange(ty, i32(0), get(p.tilesY), [
    set(y0, shl(get(ty), i32(4))),
    forRange(tx, i32(0), get(p.tilesX), [
      ifThen(eq(loadU8(get(p.pAct), add(mul(get(ty), get(p.tilesX)), get(tx))), i32(0)), [cont('tile')]),
      set(x0, shl(get(tx), i32(4))),
      ...body({ x0, y0 }),
    ], 'tile'),
  ]);
}

/** `for ly, lx in 16x16: idx = (y0+ly)*nx + x0 + lx; body` with `cont('cell')` = continue. */
function cellLoop(fb: WasmFnBuilder, nx: Local, t: TileLoopLocals, idx: Local, body: Stmt[]): Stmt {
  const ly = fb.local('ly', I32); const lx = fb.local('lx', I32); const row = fb.local('row', I32);
  return forRange(ly, i32(0), i32(16), [
    set(row, add(mul(add(get(t.y0), get(ly)), get(nx)), get(t.x0))),
    forRange(lx, i32(0), i32(16), [set(idx, add(get(row), get(lx))), ...body], 'cell'),
  ]);
}

/**
 * Bit-exact port of fdlibm `cbrt` (= `Math.cbrt` of older V8, e.g. Node 24; verified on 6 M samples).
 * `name` lets the module export it as the active `cbrt` or as the `cbrtFdlibm` helper (Session 27).
 */
export function buildCbrt(name = 'cbrt'): WasmFunctionDef {
  const fb = new WasmFnBuilder(name, [F64], true);
  const x = fb.param('x', F64);
  const hi = fb.local('hi', I32); const lo = fb.local('lo', I32); const sign = fb.local('sign', I32);
  const hx = fb.local('hx', I32); const high = fb.local('high', I32);
  const t = fb.local('t', F64); const r = fb.local('r', F64); const s = fb.local('s', F64); const w = fb.local('w', F64);
  const hiWordToF64 = (word: Expr): Expr => f64OfBits(shl(extendI32U(word), i64(32n)));
  const B1 = 715094163; const B2 = 696219795;
  // fdlibm polynomial |1/cbrt(x) - p(x)| < 2**-23.5 — shortest round-trip literals of the exact doubles
  // 0x3ffe03e60f61e692, 0xbffe28e092f02420, 0x3ff9f1604a49d6c2, 0xbfe844cbbee751d9, 0x3fc2b000d4e4edd7.
  const P0 = 1.87595182427177; const P1 = -1.8849797954337717; const P2 = 1.6214297201053545;
  const P3 = -0.758397934778766; const P4 = 0.14599619288661245;
  return fb.build([
    set(hi, wrapI64(shrU(bitsOfF64(get(x)), i64(32n)))),
    set(lo, wrapI64(bitsOfF64(get(x)))),
    set(sign, and(get(hi), i32(0x80000000))),
    set(hx, xor(get(hi), get(sign))),
    ifThen(geU(get(hx), i32(0x7ff00000)), [ret(add(get(x), get(x)))]),
    ifThen(ltU(get(hx), i32(0x00100000)), [
      ifThen(eq(or(get(hx), get(lo)), i32(0)), [ret(get(x))]),
      set(t, mul(hiWordToF64(i32(0x43500000)), get(x))),
      set(high, wrapI64(shrU(bitsOfF64(get(t)), i64(32n)))),
      set(t, hiWordToF64(or(get(sign), add(divU(and(get(high), i32(0x7fffffff)), i32(3)), i32(B2))))),
    ], [
      set(t, hiWordToF64(or(get(sign), add(divU(get(hx), i32(3)), i32(B1))))),
    ]),
    set(r, mul(mul(get(t), get(t)), div(get(t), get(x)))),
    set(t, mul(get(t), add(
      add(f64(P0), mul(get(r), add(f64(P1), mul(get(r), f64(P2))))),
      mul(mul(mul(get(r), get(r)), get(r)), add(f64(P3), mul(get(r), f64(P4)))),
    ))),
    set(t, f64OfBits(and(add(bitsOfF64(get(t)), i64(0x80000000n)), i64(0xffffffffc0000000n)))),
    set(s, mul(get(t), get(t))),
    set(r, div(get(x), get(s))),
    set(w, add(get(t), get(t))),
    set(r, div(sub(get(r), get(t)), add(get(w), get(r)))),
    set(t, add(get(t), mul(get(t), get(r)))),
    ret(get(t)),
  ]);
}

/** Kurganov-Petrova velocity factor exactly as written in friction.ts: (SQRT2*h)/sqrt(h2*h2 + H_EPS_4). */
const kpFactor = (h: Expr, h2: Local): Expr => div(mul(f64(SQRT2), h), sqrt(add(mul(get(h2), get(h2)), f64(H_EPS_4))));

/** computeCflTimestep scan: returns maxWaveSpeed, stores maxVelSq at pRes. */
export function buildCflScan(): WasmFunctionDef {
  const fb = new WasmFnBuilder('cflScan', [F64]);
  const p = tileParams(fb);
  const pH = fb.param('pH', I32); const pQx = fb.param('pQx', I32); const pQy = fb.param('pQy', I32);
  const pRes = fb.param('pRes', I32); const initMax = fb.param('initMax', F64);
  const idx = fb.local('idx', I32);
  const maxWs = fb.local('maxWs', F64); const maxV2 = fb.local('maxV2', F64);
  const hi = fb.local('hi', F64); const qxi = fb.local('qxi', F64); const qyi = fb.local('qyi', F64);
  const u = fb.local('u', F64); const v = fb.local('v', F64); const inv = fb.local('inv', F64); const h2 = fb.local('h2', F64);
  const c = fb.local('c', F64); const au = fb.local('au', F64); const av = fb.local('av', F64);
  const ws = fb.local('ws', F64); const v2 = fb.local('v2', F64);
  return fb.build([
    set(maxWs, get(initMax)), set(maxV2, f64(0)),
    tileLoop(fb, p, (t) => [cellLoop(fb, p.nx, t, idx, [
      set(hi, loadF32(get(pH), get(idx))),
      ifThen(le(get(hi), f64(0)), [cont('cell')]),
      set(qxi, loadF32(get(pQx), get(idx))), set(qyi, loadF32(get(pQy), get(idx))),
      set(u, f64(0)), set(v, f64(0)),
      ifThen(or(ne(get(qxi), f64(0)), ne(get(qyi), f64(0))), [
        ifThen(ge(get(hi), f64(H_EPS)), [
          set(inv, div(f64(1), get(hi))), set(u, mul(get(qxi), get(inv))), set(v, mul(get(qyi), get(inv))),
        ], [
          set(h2, mul(get(hi), get(hi))), set(inv, kpFactor(get(hi), h2)),
          set(u, mul(get(qxi), get(inv))), set(v, mul(get(qyi), get(inv))),
        ]),
      ]),
      set(c, sqrt(mul(f64(GRAVITY), get(hi)))),
      set(au, ifExpr(lt(get(u), f64(0)), neg(get(u)), get(u))),
      set(av, ifExpr(lt(get(v), f64(0)), neg(get(v)), get(v))),
      set(ws, add(ifExpr(gt(get(au), get(av)), get(au), get(av)), get(c))),
      ifThen(gt(get(ws), get(maxWs)), [set(maxWs, get(ws))]),
      set(v2, add(mul(get(u), get(u)), mul(get(v), get(v)))),
      ifThen(gt(get(v2), get(maxV2)), [set(maxV2, get(v2))]),
    ])]),
    storeF64At(get(pRes), get(maxV2)),
    ret(get(maxWs)),
  ]);
}

/** Zeroes the three scratch flux arrays on active tiles (same cells as clearActiveTileScratch). */
export function buildClearScratch(): WasmFunctionDef {
  const fb = new WasmFnBuilder('clearScratch', []);
  const p = tileParams(fb);
  const pA = fb.param('pA', I32); const pB = fb.param('pB', I32); const pC = fb.param('pC', I32);
  const ly = fb.local('ly', I32); const off = fb.local('off', I32);
  return fb.build([
    tileLoop(fb, p, (t) => [forRange(ly, i32(0), i32(16), [
      set(off, shl(add(mul(add(get(t.y0), get(ly)), get(p.nx)), get(t.x0)), i32(2))),
      memFill(add(get(pA), get(off)), i32(0), i32(64)),
      memFill(add(get(pB), get(off)), i32(0), i32(64)),
      memFill(add(get(pC), get(off)), i32(0), i32(64)),
    ])]),
  ]);
}

/** applyConservativeUpdateActiveTiles: returns clampedNegDepthSum (caller multiplies by dx^2). */
export function buildConservativeUpdate(): WasmFunctionDef {
  const fb = new WasmFnBuilder('conservativeUpdate', [F64]);
  const p = tileParams(fb);
  const pH = fb.param('pH', I32); const pQx = fb.param('pQx', I32); const pQy = fb.param('pQy', I32);
  const pSH = fb.param('pSH', I32); const pSQx = fb.param('pSQx', I32); const pSQy = fb.param('pSQy', I32);
  const pCarry = fb.param('pCarry', I32); const pPrev = fb.param('pPrev', I32); const useCarry = fb.param('useCarry', I32);
  const dtOverDx = fb.param('dtOverDx', F64);
  const idx = fb.local('idx', I32);
  const sum = fb.local('sum', F64); const hCur = fb.local('hCur', F64); const carry = fb.local('carry', F64);
  const exactH = fb.local('exactH', F64); const hNext = fb.local('hNext', F64);
  const carryOn = ne(get(useCarry), i32(0));
  return fb.build([
    set(sum, f64(0)),
    tileLoop(fb, p, (t) => [cellLoop(fb, p.nx, t, idx, [
      set(hCur, loadF32(get(pH), get(idx))),
      set(carry, f64(0)),
      ifThen(carryOn, [ifThen(eq(get(hCur), loadF32(get(pPrev), get(idx))), [set(carry, loadF32(get(pCarry), get(idx)))])]),
      set(exactH, add(add(get(hCur), get(carry)), mul(get(dtOverDx), loadF32(get(pSH), get(idx))))),
      ifThen(le(get(exactH), f64(0)), [
        ifThen(lt(get(exactH), f64(0)), [set(sum, sub(get(sum), get(exactH)))]),
        storeF32(get(pH), get(idx), f64(0)),
        ifThen(carryOn, [storeF32(get(pPrev), get(idx), f64(0)), storeF32(get(pCarry), get(idx), f64(0))]),
        storeF32(get(pQx), get(idx), f64(0)),
        storeF32(get(pQy), get(idx), f64(0)),
      ], [
        set(hNext, fround(get(exactH))),
        storeF32(get(pH), get(idx), get(hNext)),
        ifThen(carryOn, [
          storeF32(get(pPrev), get(idx), get(hNext)),
          storeF32(get(pCarry), get(idx), sub(get(exactH), get(hNext))),
        ]),
        storeF32(get(pQx), get(idx), add(loadF32(get(pQx), get(idx)), mul(get(dtOverDx), loadF32(get(pSQx), get(idx))))),
        storeF32(get(pQy), get(idx), add(loadF32(get(pQy), get(idx)), mul(get(dtOverDx), loadF32(get(pSQy), get(idx))))),
      ]),
    ])]),
    ret(get(sum)),
  ]);
}

/** applyManningFrictionActiveTiles: returns maxVelSq (caller takes the square root). */
export function buildFriction(): WasmFunctionDef {
  const fb = new WasmFnBuilder('friction', [F64]);
  const p = tileParams(fb);
  const pH = fb.param('pH', I32); const pQx = fb.param('pQx', I32); const pQy = fb.param('pQy', I32);
  const pN = fb.param('pN', I32); const dtG = fb.param('dtG', F64);
  const idx = fb.local('idx', I32);
  const maxV2 = fb.local('maxV2', F64); const hi = fb.local('hi', F64);
  const qxi = fb.local('qxi', F64); const qyi = fb.local('qyi', F64); const nVal = fb.local('nVal', F64);
  const qMag = fb.local('qMag', F64); const hEff = fb.local('hEff', F64); const denom = fb.local('denom', F64);
  const inv = fb.local('inv', F64); const u = fb.local('u', F64); const v = fb.local('v', F64);
  const h2 = fb.local('h2', F64); const v2 = fb.local('v2', F64);
  const notFinite = (e: Expr): Expr => eq(lt(sub(e, e), f64(Number.POSITIVE_INFINITY)), i32(0));
  return fb.build([
    set(maxV2, f64(0)),
    tileLoop(fb, p, (t) => [cellLoop(fb, p.nx, t, idx, [
      set(hi, loadF32(get(pH), get(idx))),
      ifThen(le(get(hi), f64(H_DRY_MOMENTUM)), [
        storeF32(get(pQx), get(idx), f64(0)), storeF32(get(pQy), get(idx), f64(0)), cont('cell'),
      ]),
      set(qxi, loadF32(get(pQx), get(idx))), set(qyi, loadF32(get(pQy), get(idx))),
      ifThen(or(ne(get(qxi), f64(0)), ne(get(qyi), f64(0))), [
        set(nVal, loadF32(get(pN), get(idx))),
        ifThen(and(gt(get(dtG), f64(0)), gt(get(nVal), f64(0))), [
          set(qMag, sqrt(add(mul(get(qxi), get(qxi)), mul(get(qyi), get(qyi))))),
          set(hEff, ifExpr(gt(get(hi), f64(H_EPS)), get(hi), f64(H_EPS))),
          set(denom, add(f64(1), div(
            mul(mul(mul(get(dtG), get(nVal)), get(nVal)), get(qMag)),
            mul(mul(get(hEff), get(hEff)), call(CBRT_FN_INDEX, F64, [get(hEff)])),
          ))),
          ifThen(or(notFinite(get(denom)), lt(get(denom), f64(1))), [set(qxi, f64(0)), set(qyi, f64(0))], [
            ifThen(gt(get(denom), f64(1)), [
              set(inv, div(f64(1), get(denom))), set(qxi, mul(get(qxi), get(inv))), set(qyi, mul(get(qyi), get(inv))),
            ]),
          ]),
        ]),
        storeF32(get(pQx), get(idx), get(qxi)), storeF32(get(pQy), get(idx), get(qyi)),
        ifThen(ge(get(hi), f64(H_EPS)), [
          set(inv, div(f64(1), get(hi))), set(u, mul(get(qxi), get(inv))), set(v, mul(get(qyi), get(inv))),
        ], [
          set(h2, mul(get(hi), get(hi))), set(inv, kpFactor(get(hi), h2)),
          set(u, mul(get(qxi), get(inv))), set(v, mul(get(qyi), get(inv))),
        ]),
        set(v2, add(mul(get(u), get(u)), mul(get(v), get(v)))),
        ifThen(gt(get(v2), get(maxV2)), [set(maxV2, get(v2))]),
      ]),
    ])]),
    ret(get(maxV2)),
  ]);
}

