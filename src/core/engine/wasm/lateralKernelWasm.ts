import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, and, call, callVoid, cont, drop, div, eq, f64, fmax, fmin, forRange, ge, get, gt, i32, ifExpr, ifThen,
  le, loadF32, loadF64, loadU8, memFill, mul, ne, or, ret, set, shl, shrU, storeF64, storeF64At, storeU8, sub,
  type Expr,
} from './wasmDsl';
import { fieldCapacity, readExact, writeExact, type SoilTablePtrs } from './soilWasmShared';

/**
 * Lateral Darcy/Dupuit throughflow in WebAssembly (Session 27.1): mirrors of `estimateActiveDiffusivity`
 * (`darcyFlux.ts`), `runSingleLateralSubstep` and `cascadeUpwardAndExfiltrate` (`lateralFlow.ts`) on the
 * engine's carry path. They use only `+ − × ÷`, `min`/`max`, comparisons and f32 rounding — each a single
 * correctly rounded IEEE-754 operation in JavaScript and WebAssembly — in the TypeScript order, so every
 * stored bit and every Float64 sum is identical. The substep count (`Math.ceil`) stays in TypeScript.
 */

const SAT_CONNECTION_LIMIT = 1 - 1e-4; // `1 - SAT_CONNECTION_TOL`, evaluated in JavaScript like the reference
const SY_EPS = 1e-9;

/** Signature: (cellCount, nLayers, pDz, pPor, pKs, pTheta, pTPrev, pTBuf, pMat, pResT, pFcT, matLen, aniso, pOut) → anyActive. */
export function buildLateralEstimate(): WasmFunctionDef {
  const fb = new WasmFnBuilder('lateralEstimate', [I32]);
  const cellCount = fb.param('cellCount', I32); const nLayers = fb.param('nLayers', I32);
  const pDz = fb.param('pDz', I32); const pPor = fb.param('pPor', I32); const pKs = fb.param('pKs', I32);
  const pTheta = fb.param('pTheta', I32); const pTPrev = fb.param('pTPrev', I32); const pTBuf = fb.param('pTBuf', I32);
  const pMat = fb.param('pMat', I32);
  const tab: SoilTablePtrs = { pRes: get(fb.param('pResT', I32)), pFc: get(fb.param('pFcT', I32)), matLen: get(fb.param('matLen', I32)) };
  const aniso = fb.param('aniso', F64); const pOut = fb.param('pOut', I32);
  const k = fb.local('k', I32); const i = fb.local('i', I32); const idx = fb.local('idx', I32); const offset = fb.local('offset', I32);
  const anyActive = fb.local('anyActive', I32); const mobile = fb.local('mobile', I32);
  const maxDiff = fb.local('maxDiff', F64); const layerMax = fb.local('layerMax', F64);
  const dz = fb.local('dz', F64); const phi = fb.local('phi', F64); const theta = fb.local('theta', F64); const cur = fb.local('cur', F64);
  const fc = fb.local('fc', F64); const sy = fb.local('sy', F64); const ks = fb.local('ks', F64); const diff = fb.local('diff', F64);
  const ta = fb.local('ta', F64); const tb = fb.local('tb', F64);
  return fb.build([
    set(maxDiff, f64(0)), set(anyActive, i32(0)),
    forRange(k, i32(0), get(nLayers), [
      set(offset, mul(get(k), get(cellCount))),
      set(layerMax, f64(0)), set(mobile, i32(0)),
      forRange(i, i32(0), get(cellCount), [
        set(idx, add(get(offset), get(i))),
        set(dz, loadF32(get(pDz), get(idx))),
        set(phi, loadF32(get(pPor), get(idx))),
        ...readExact(theta, cur, get(pTheta), get(pTPrev), get(pTBuf), get(idx)),
        ifThen(gt(get(theta), get(phi)), [set(anyActive, i32(1))]),
        ifThen(or(le(get(dz), f64(0)), le(get(phi), f64(0))), [cont('est')]),
        fieldCapacity(fc, loadU8(get(pMat), get(idx)), phi, tab, ta, tb),
        set(sy, sub(get(phi), get(fc))),
        ifThen(le(get(sy), f64(SY_EPS)), [cont('est')]),
        ifThen(gt(get(theta), get(fc)), [set(mobile, i32(1)), set(anyActive, i32(1))]),
        set(ks, loadF32(get(pKs), get(idx))),
        ifThen(gt(get(ks), f64(0)), [
          set(diff, div(mul(mul(get(aniso), get(ks)), get(dz)), get(sy))),
          ifThen(gt(get(diff), get(layerMax)), [set(layerMax, get(diff))]),
        ]),
      ], 'est'),
      ifThen(and(ne(get(mobile), i32(0)), gt(get(layerMax), get(maxDiff))), [set(maxDiff, get(layerMax))]),
    ]),
    storeF64At(get(pOut), get(maxDiff)),
    ret(get(anyActive)),
  ]);
}

/**
 * One lateral substep incl. the upward cascade / Dunne exfiltration. Function indices of the face sweep and
 * the tile marker are passed in. Sums (lateral, upward, exfiltrated depth) go to pOut[0..2] as f64.
 */
export function buildLateralSubstep(sweepFn: number, markFn: number): WasmFunctionDef {
  const fb = new WasmFnBuilder('lateralSubstep', []);
  const P = (n: string): Expr => get(fb.param(n, I32));
  const nx = P('nx'); const ny = P('ny'); const nLayers = P('nLayers');
  const pZ = P('pZ'); const pH = P('pH'); const pHPrev = P('pHPrev'); const pHBuf = P('pHBuf');
  const pDz = P('pDz'); const pPor = P('pPor'); const pKs = P('pKs');
  const pTheta = P('pTheta'); const pTPrev = P('pTPrev'); const pTBuf = P('pTBuf'); const pMat = P('pMat');
  const tab: SoilTablePtrs = { pRes: P('pResT'), pFc: P('pFcT'), matLen: P('matLen') };
  const pZTop = P('pZTop'); const pHead = P('pHead'); const pHSat = P('pHSat'); const pWDrain = P('pWDrain');
  const pScale = P('pScale'); const pNet = P('pNet'); const pSatAbove = P('pSatAbove'); const pDirty = P('pDirty');
  const pExfil = P('pExfil'); const pAct = P('pAct'); const couple = P('couple');
  const aniso2 = get(fb.param('anisoDtOverDx2', F64));
  const activate = P('activate'); const pOut = P('pOut');
  const L = (n: string) => fb.local(n, I32); const D = (n: string) => fb.local(n, F64);
  const i = L('i'); const k = L('k'); const idx = L('idx'); const offset = L('offset'); const cells = L('cells');
  const mobile = L('mobile');
  const zVal = D('zVal'); const hVal = D('hVal'); const cur = D('cur'); const ex = D('ex'); const nxt = D('nxt');
  const dz = D('dz'); const phi = D('phi'); const th = D('th'); const zBottom = D('zBottom'); const fc = D('fc');
  const sy = D('sy'); const hSatV = D('hSatV'); const drainV = D('drainV'); const sDrain = D('sDrain');
  const localHead = D('localHead'); const ta = D('ta'); const tb = D('tb'); const out = D('out'); const dw = D('dw');
  const lateral = D('lateral'); const upward = D('upward'); const exfil = D('exfil'); const excess = D('excess');
  const wNew = D('wNew'); const cap = D('cap');
  const wetTop = and(ne(couple, i32(0)), gt(get(hVal), f64(0)));

  return fb.build([
    set(cells, mul(nx, ny)),
    set(lateral, f64(0)), set(upward, f64(0)), set(exfil, f64(0)),
    memFill(pDirty, i32(0), get(cells)),
    forRange(i, i32(0), get(cells), [
      set(zVal, loadF32(pZ, get(i))),
      ...readExact(hVal, cur, pH, pHPrev, pHBuf, get(i)),
      set(hVal, fmax(f64(0), get(hVal))),
      storeF64(pZTop, get(i), get(zVal)),
      storeF64(pHead, get(i), ifExpr(wetTop, add(get(zVal), get(hVal)), get(zVal))),
      storeU8(pSatAbove, get(i), ifExpr(wetTop, i32(1), i32(0))),
    ]),
    forRange(k, i32(0), nLayers, [
      set(offset, mul(get(k), get(cells))),
      set(mobile, i32(0)),
      forRange(i, i32(0), get(cells), [
        set(idx, add(get(offset), get(i))),
        set(dz, loadF32(pDz, get(idx))), set(phi, loadF32(pPor, get(idx))),
        ...readExact(th, cur, pTheta, pTPrev, pTBuf, get(idx)),
        set(th, fmax(f64(0), get(th))),
        set(zBottom, sub(loadF64(pZTop, get(i)), get(dz))),
        storeF64(pZTop, get(i), get(zBottom)),
        ifThen(gt(get(th), get(phi)), [storeU8(pDirty, get(i), i32(1))]),
        fieldCapacity(fc, loadU8(pMat, get(idx)), phi, tab, ta, tb),
        set(sy, sub(get(phi), get(fc))),
        set(hSatV, f64(0)), set(drainV, f64(0)), set(sDrain, f64(0)),
        ifThen(and(and(gt(get(dz), f64(0)), gt(get(sy), f64(SY_EPS))), gt(get(th), get(fc))), [
          set(drainV, mul(sub(get(th), get(fc)), get(dz))),
          set(sDrain, fmin(f64(1), div(sub(get(th), get(fc)), get(sy)))),
          set(hSatV, mul(get(sDrain), get(dz))),
          set(mobile, i32(1)),
        ]),
        storeF64(pHSat, get(i), get(hSatV)), storeF64(pWDrain, get(i), get(drainV)),
        set(localHead, add(get(zBottom), get(hSatV))),
        // head = pressurized && head > localHead ? head : localHead
        set(out, loadF64(pHead, get(i))),
        storeF64(pHead, get(i), ifExpr(
          and(and(ge(get(sDrain), f64(SAT_CONNECTION_LIMIT)), eq(loadU8(pSatAbove, get(i)), i32(1))), gt(get(out), get(localHead))),
          get(out), get(localHead),
        )),
        storeU8(pSatAbove, get(i), ifExpr(gt(get(hSatV), f64(0)), i32(1), i32(0))),
      ]),
      ifThen(eq(get(mobile), i32(0)), [cont('layer')]),
      memFill(pScale, i32(0), shl(get(cells), i32(3))),
      memFill(pNet, i32(0), shl(get(cells), i32(3))),
      drop(call(sweepFn, F64, [nx, ny, get(offset), pKs, pHSat, pHead, pScale, pNet, aniso2, i32(0)])),
      forRange(i, i32(0), get(cells), [
        set(out, loadF64(pScale, get(i))),
        storeF64(pScale, get(i), ifExpr(
          and(gt(get(out), loadF64(pWDrain, get(i))), gt(get(out), f64(0))), div(loadF64(pWDrain, get(i)), get(out)), f64(1),
        )),
      ]),
      set(lateral, add(get(lateral), call(sweepFn, F64, [nx, ny, get(offset), pKs, pHSat, pHead, pScale, pNet, aniso2, i32(1)]))),
      forRange(i, i32(0), get(cells), [
        set(dw, loadF64(pNet, get(i))),
        ifThen(eq(get(dw), f64(0)), [cont('apply')]),
        set(idx, add(get(offset), get(i))),
        set(dz, loadF32(pDz, get(idx))),
        ifThen(le(get(dz), f64(0)), [cont('apply')]),
        ...readExact(ex, cur, pTheta, pTPrev, pTBuf, get(idx)),
        set(ex, fmax(f64(0), add(get(ex), div(get(dw), get(dz))))),
        ...writeExact(ex, nxt, pTheta, pTPrev, pTBuf, get(idx)),
        ifThen(gt(get(ex), loadF32(pPor, get(idx))), [storeU8(pDirty, get(i), i32(1))]),
      ], 'apply'),
    ], 'layer'),
    // cascadeUpwardAndExfiltrate
    forRange(i, i32(0), get(cells), [
      ifThen(eq(loadU8(pDirty, get(i)), i32(0)), [cont('cas')]),
      set(excess, f64(0)),
      forRange(k, i32(0), nLayers, [
        set(idx, add(mul(sub(sub(nLayers, i32(1)), get(k)), get(cells)), get(i))),
        set(dz, loadF32(pDz, get(idx))), set(phi, loadF32(pPor, get(idx))),
        ifThen(le(get(dz), f64(0)), [cont('casK')]),
        ...readExact(ex, cur, pTheta, pTPrev, pTBuf, get(idx)),
        set(wNew, fmax(f64(0), add(mul(get(ex), get(dz)), get(excess)))),
        set(cap, fmax(f64(0), mul(get(phi), get(dz)))),
        set(ex, ifExpr(gt(get(wNew), get(cap)), get(phi), div(get(wNew), get(dz)))),
        set(excess, ifExpr(gt(get(wNew), get(cap)), sub(get(wNew), get(cap)), f64(0))),
        // k_ref = nLayers - 1 - k > 0
        ifThen(and(gt(get(excess), f64(0)), gt(sub(sub(nLayers, i32(1)), get(k)), i32(0))), [set(upward, add(get(upward), get(excess)))]),
        ...writeExact(ex, nxt, pTheta, pTPrev, pTBuf, get(idx)),
      ], 'casK'),
      ifThen(gt(get(excess), f64(0)), [
        ...readExact(ex, cur, pH, pHPrev, pHBuf, get(i)),
        set(ex, add(get(ex), get(excess))),
        ...writeExact(ex, nxt, pH, pHPrev, pHBuf, get(i)),
        set(exfil, add(get(exfil), get(excess))),
        storeU8(pExfil, get(i), i32(1)),
        ifThen(ne(activate, i32(0)), [callVoid(markFn, [get(i), nx, shrU(nx, i32(4)), shrU(ny, i32(4)), pAct])]),
      ]),
    ], 'cas'),
    storeF64At(pOut, get(lateral)),
    storeF64At(add(pOut, i32(8)), get(upward)),
    storeF64At(add(pOut, i32(16)), get(exfil)),
  ]);
}
