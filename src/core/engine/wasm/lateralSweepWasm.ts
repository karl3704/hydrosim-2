import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, cont, div, eq, f64, forRange, get, gt, i32, ifExpr, ifThen, le, loadF32, loadF64, mul,
  neg, ret, set, storeF64, sub, and, type Local, type Stmt,
} from './wasmDsl';

/**
 * Lateral Darcy/Dupuit face sweep (Session 27.1): line-by-line mirror of `sweepLayerFaces` in
 * `src/core/subsurface/lateralFlow.ts` — x faces row by row, then y faces, the same upwinding, the same
 * left-to-right operation order and the same face order for the Float64 sums. Only `+ − × ÷` and
 * comparisons, so every result bit matches TypeScript.
 *
 * Signature: (nx, ny, offset, pKs, pHSat, pHead, pScale, pNet, anisoDtOverDx2, apply) → moved (f64).
 * `apply = 0` sums each cell's potential outflow into `scaleOrOut`; `apply = 1` moves the scaled fluxes.
 */
export function buildLateralSweep(): WasmFunctionDef {
  const fb = new WasmFnBuilder('lateralSweep', [F64], false);
  const nx = fb.param('nx', I32); const ny = fb.param('ny', I32); const offset = fb.param('offset', I32);
  const pKs = fb.param('pKs', I32); const pHSat = fb.param('pHSat', I32); const pHead = fb.param('pHead', I32);
  const pScale = fb.param('pScale', I32); const pNet = fb.param('pNet', I32);
  const aniso2 = fb.param('anisoDtOverDx2', F64); const apply = fb.param('apply', I32);
  const y = fb.local('y', I32); const x = fb.local('x', I32); const row = fb.local('row', I32);
  const ksRow = fb.local('ksRow', I32); const a = fb.local('a', I32); const b = fb.local('b', I32);
  const xEnd = fb.local('xEnd', I32); const yEnd = fb.local('yEnd', I32);
  const hA = fb.local('hA', F64); const hB = fb.local('hB', F64); const dH = fb.local('dH', F64);
  const hUp = fb.local('hUp', F64); const ksA = fb.local('ksA', F64); const ksB = fb.local('ksB', F64);
  const raw = fb.local('raw', F64); const f = fb.local('f', F64); const moved = fb.local('moved', F64);

  /** Face between cells a and b = a + step; Ks of b at ksRow + x + step. */
  const face = (step: number | Local, label: string): Stmt[] => {
    const stepExpr = typeof step === 'number' ? i32(step) : get(step);
    return [
      set(a, add(get(row), get(x))),
      set(b, add(get(a), stepExpr)),
      set(hA, loadF64(get(pHSat), get(a))),
      set(hB, loadF64(get(pHSat), get(b))),
      ifThen(and(eq(get(hA), f64(0)), eq(get(hB), f64(0))), [cont(label)]),
      set(dH, sub(loadF64(get(pHead), get(a)), loadF64(get(pHead), get(b)))),
      ifThen(eq(get(dH), f64(0)), [cont(label)]),
      set(hUp, ifExpr(gt(get(dH), f64(0)), get(hA), get(hB))),
      ifThen(le(get(hUp), f64(0)), [cont(label)]),
      set(ksA, loadF32(get(pKs), add(get(ksRow), get(x)))),
      set(ksB, loadF32(get(pKs), add(add(get(ksRow), get(x)), stepExpr))),
      ifThen(le(get(ksA), f64(0)), [cont(label)]),
      ifThen(le(get(ksB), f64(0)), [cont(label)]),
      // raw = ((2 * ksA * ksB) / (ksA + ksB)) * hUp * dH * anisoDtOverDx2
      set(raw, mul(mul(mul(div(mul(mul(f64(2), get(ksA)), get(ksB)), add(get(ksA), get(ksB))), get(hUp)), get(dH)), get(aniso2))),
      ifThen(eq(get(apply), i32(0)), [
        ifThen(gt(get(raw), f64(0)), [
          storeF64(get(pScale), get(a), add(loadF64(get(pScale), get(a)), get(raw))),
        ], [
          storeF64(get(pScale), get(b), sub(loadF64(get(pScale), get(b)), get(raw))),
        ]),
      ], [
        ifThen(gt(get(raw), f64(0)), [
          set(f, mul(get(raw), loadF64(get(pScale), get(a)))),
          storeF64(get(pNet), get(a), sub(loadF64(get(pNet), get(a)), get(f))),
          storeF64(get(pNet), get(b), add(loadF64(get(pNet), get(b)), get(f))),
          set(moved, add(get(moved), get(f))),
        ], [
          set(f, mul(neg(get(raw)), loadF64(get(pScale), get(b)))),
          storeF64(get(pNet), get(b), sub(loadF64(get(pNet), get(b)), get(f))),
          storeF64(get(pNet), get(a), add(loadF64(get(pNet), get(a)), get(f))),
          set(moved, add(get(moved), get(f))),
        ]),
      ]),
    ];
  };

  return fb.build([
    set(moved, f64(0)),
    set(xEnd, sub(get(nx), i32(1))),
    set(yEnd, sub(get(ny), i32(1))),
    forRange(y, i32(0), get(ny), [
      set(row, mul(get(y), get(nx))),
      set(ksRow, add(get(offset), get(row))),
      forRange(x, i32(0), get(xEnd), face(1, 'fx'), 'fx'),
    ]),
    forRange(y, i32(0), get(yEnd), [
      set(row, mul(get(y), get(nx))),
      set(ksRow, add(get(offset), get(row))),
      forRange(x, i32(0), get(nx), face(nx, 'fy'), 'fy'),
    ]),
    ret(get(moved)),
  ]);
}

