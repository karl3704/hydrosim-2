import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, cont, eq, f64, forRange, fround, ge, get, gt, i32, ifExpr, ifThen, le, loadF32, loadF64,
  loadU8, lt, ne, ret, set, storeF32, storeF64At, sub, and, mul,
} from './wasmDsl';

/**
 * Rain + canopy interception kernel (Session 27): a line-by-line mirror of `rainInterceptionCarryJs`
 * (`src/core/vegetation/rainKernel.ts`). It uses only `+ − ×`, comparisons and f32 rounding — each a single
 * correctly rounded IEEE-754 operation in both JavaScript and WebAssembly — and keeps the TypeScript evaluation
 * order and the cell order of the three Float64 sums, so every stored bit and every sum is identical.
 *
 * Signature: (cellCount, pLai, pVeg, pCan, pSPrev, pSBuf, pH, pHPrev, pHBuf, pMask, useMask, rainDepthM,
 * pTable, vegLen, pRes) → wetted cell count; the sums (total, intercepted, throughfall) go to pRes[0..2] as f64.
 */
export function buildRainInterception(): WasmFunctionDef {
  const fb = new WasmFnBuilder('rainInterception', [I32]);
  const cellCount = fb.param('cellCount', I32);
  const pLai = fb.param('pLai', I32); const pVeg = fb.param('pVeg', I32); const pCan = fb.param('pCan', I32);
  const pSPrev = fb.param('pSPrev', I32); const pSBuf = fb.param('pSBuf', I32);
  const pH = fb.param('pH', I32); const pHPrev = fb.param('pHPrev', I32); const pHBuf = fb.param('pHBuf', I32);
  const pMask = fb.param('pMask', I32); const useMask = fb.param('useMask', I32);
  const rain = fb.param('rainDepthM', F64);
  const pTable = fb.param('pTable', I32); const vegLen = fb.param('vegLen', I32); const pRes = fb.param('pRes', I32);

  const i = fb.local('i', I32); const vt = fb.local('vt', I32); const wetted = fb.local('wetted', I32);
  const laiVal = fb.local('laiVal', F64); const intercepted = fb.local('intercepted', F64);
  const throughfall = fb.local('throughfall', F64); const sMax = fb.local('sMax', F64);
  const sCur = fb.local('sCur', F64); const sExact = fb.local('sExact', F64); const space = fb.local('space', F64);
  const ex = fb.local('ex', F64); const nxt = fb.local('nxt', F64);
  const hCur = fb.local('hCur', F64); const hEx = fb.local('hEx', F64); const hNxt = fb.local('hNxt', F64);
  const sumTotal = fb.local('sumTotal', F64); const sumInt = fb.local('sumInt', F64); const sumThru = fb.local('sumThru', F64);

  return fb.build([
    set(sumTotal, f64(0)), set(sumInt, f64(0)), set(sumThru, f64(0)), set(wetted, i32(0)),
    forRange(i, i32(0), get(cellCount), [
      // if (dm !== null && dm[i] === 0) continue;
      ifThen(and(ne(get(useMask), i32(0)), eq(loadU8(get(pMask), get(i)), i32(0))), [cont('rain')]),
      set(laiVal, loadF32(get(pLai), get(i))),
      set(intercepted, f64(0)),
      set(throughfall, get(rain)),
      ifThen(gt(get(laiVal), f64(0)), [
        set(vt, loadU8(get(pVeg), get(i))),
        // sMax = VEG_CANOPY_K_INT_M[vt < vegLen ? vt : 0] * laiVal
        set(sMax, mul(loadF64(get(pTable), ifExpr(lt(get(vt), get(vegLen)), get(vt), i32(0))), get(laiVal))),
        set(sCur, loadF32(get(pCan), get(i))),
        set(sExact, ifExpr(eq(get(sCur), loadF32(get(pSPrev), get(i))), add(get(sCur), loadF32(get(pSBuf), get(i))), get(sCur))),
        set(space, ifExpr(gt(get(sMax), get(sExact)), sub(get(sMax), get(sExact)), f64(0))),
        set(intercepted, ifExpr(le(get(rain), get(space)), get(rain), get(space))),
        set(throughfall, sub(get(rain), get(intercepted))),
        ifThen(gt(get(intercepted), f64(0)), [
          set(ex, add(get(sExact), get(intercepted))),
          set(nxt, fround(get(ex))),
          storeF32(get(pCan), get(i), get(nxt)),
          storeF32(get(pSPrev), get(i), get(nxt)),
          storeF32(get(pSBuf), get(i), sub(get(ex), get(nxt))),
        ]),
      ]),
      ifThen(gt(get(throughfall), f64(0)), [
        set(hCur, loadF32(get(pH), get(i))),
        set(hEx, add(
          ifExpr(eq(get(hCur), loadF32(get(pHPrev), get(i))), add(get(hCur), loadF32(get(pHBuf), get(i))), get(hCur)),
          get(throughfall),
        )),
        set(hNxt, fround(get(hEx))),
        storeF32(get(pH), get(i), get(hNxt)),
        storeF32(get(pHPrev), get(i), get(hNxt)),
        storeF32(get(pHBuf), get(i), sub(get(hEx), get(hNxt))),
        set(wetted, add(get(wetted), i32(1))),
      ]),
      set(sumInt, add(get(sumInt), get(intercepted))),
      set(sumThru, add(get(sumThru), get(throughfall))),
      set(sumTotal, add(get(sumTotal), get(rain))),
    ], 'rain'),
    storeF64At(get(pRes), get(sumTotal)),
    storeF64At(add(get(pRes), i32(8)), get(sumInt)),
    storeF64At(add(get(pRes), i32(16)), get(sumThru)),
    ret(get(wetted)),
  ]);
}

/**
 * `stepSnow` pre-scan (mirror of `snowPresenceJs`): returns 1 at the first cell with `snowSwe > 0`, a positive
 * snow carry (if `useCarry`) or `z >= coldZ` (if `useZ`), else 0. Pure comparisons → identical by construction.
 */
export function buildSnowPresence(): WasmFunctionDef {
  const fb = new WasmFnBuilder('snowPresence', [I32]);
  const cellCount = fb.param('cellCount', I32); const pSnow = fb.param('pSnow', I32);
  const pCarry = fb.param('pCarry', I32); const useCarry = fb.param('useCarry', I32);
  const pZ = fb.param('pZ', I32); const useZ = fb.param('useZ', I32); const coldZ = fb.param('coldZ', F64);
  const i = fb.local('i', I32);
  return fb.build([
    forRange(i, i32(0), get(cellCount), [
      ifThen(gt(loadF32(get(pSnow), get(i)), f64(0)), [ret(i32(1))]),
      ifThen(ne(get(useCarry), i32(0)), [ifThen(gt(loadF32(get(pCarry), get(i)), f64(0)), [ret(i32(1))])]),
      ifThen(ne(get(useZ), i32(0)), [ifThen(ge(loadF32(get(pZ), get(i)), get(coldZ)), [ret(i32(1))])]),
    ]),
    ret(i32(0)),
  ]);
}
