import { GRAVITY, HALF_GRAVITY, H_EPS } from '../../swe/hllFlux';
import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, and, cont, div, eq, f64, fmax, fmin, fround, ge, get, gt, i32, ifExpr, ifThen,
  le, loadF32, mul, ne, neg, or, set, sqrt, storeF32, sub, forRange, type Expr, type Local, type Stmt,
} from './wasmDsl';
import { H_EPS_4, tileLoop, tileParams } from './sweCellKernels';

/**
 * Interior-face flux accumulation (`accumulateInteriorFluxes` + inlined `computeAudusseHllFaceFlux`).
 * Mirrors the TypeScript reference operation by operation and face by face (same tile, row and face order),
 * so every scratch accumulation rounds to Float32 in exactly the same sequence as `CpuTsBackend`.
 */

const SQRT2 = Math.SQRT2;

interface FaceLocals {
  zL: Local; hL: Local; qnL: Local; qtL: Local; zR: Local; hR: Local; qnR: Local; qtR: Local; zB: Local;
  zFace: Local; hsL: Local; hsR: Local; srcL: Local; srcR: Local; fh: Local; fqn: Local; fqt: Local;
  unL: Local; utL: Local; unR: Local; utR: Local; inv: Local; qnsL: Local; qtsL: Local; qnsR: Local; qtsR: Local;
  cL: Local; cR: Local; sL: Local; sR: Local; flH: Local; flQn: Local; flQt: Local;
  frH: Local; frQn: Local; frQt: Local; invDs: Local; prod: Local;
}

function declareFaceLocals(fb: WasmFnBuilder): FaceLocals {
  const names = [
    'zL', 'hL', 'qnL', 'qtL', 'zR', 'hR', 'qnR', 'qtR', 'zB', 'zFace', 'hsL', 'hsR', 'srcL', 'srcR', 'fh', 'fqn', 'fqt',
    'unL', 'utL', 'unR', 'utR', 'inv', 'qnsL', 'qtsL', 'qnsR', 'qtsR', 'cL', 'cR', 'sL', 'sR', 'flH', 'flQn', 'flQt',
    'frH', 'frQn', 'frQt', 'invDs', 'prod',
  ] as const;
  const out: Record<string, Local> = {};
  for (const n of names) out[n] = fb.local(n, F64);
  return out as unknown as FaceLocals;
}

/** (SQRT2 * h) / sqrt(h*h*h*h + H_EPS_4) — the hllFlux.ts form (left-associative h^4). */
const invDepthKp = (h: Local): Expr =>
  div(mul(f64(SQRT2), get(h)), sqrt(add(mul(mul(mul(get(h), get(h)), get(h)), get(h)), f64(H_EPS_4))));

/** Velocity extraction for one side, mirroring `if (hStar > 0 && (qn !== 0 || qt !== 0)) {...}`. */
function sideVelocity(L: FaceLocals, hs: Local, h: Local, qn: Local, qt: Local, un: Local, ut: Local): Stmt[] {
  return [
    set(un, f64(0)), set(ut, f64(0)),
    ifThen(and(gt(get(hs), f64(0)), or(ne(get(qn), f64(0)), ne(get(qt), f64(0)))), [
      set(L.inv, ifExpr(ge(get(h), f64(H_EPS)), div(f64(1), get(h)), invDepthKp(h))),
      set(un, mul(get(qn), get(L.inv))),
      set(ut, mul(get(qt), get(L.inv))),
    ]),
  ];
}

/** Audusse hydrostatic reconstruction + HLL flux into L.fh/fqn/fqt/srcL/srcR. */
function hllFace(L: FaceLocals): Stmt[] {
  const g = (l: Local): Expr => get(l);
  return [
    set(L.zFace, fmax(fmax(g(L.zL), g(L.zR)), g(L.zB))),
    set(L.hsL, fmax(f64(0), sub(add(g(L.hL), g(L.zL)), g(L.zFace)))),
    set(L.hsR, fmax(f64(0), sub(add(g(L.hR), g(L.zR)), g(L.zFace)))),
    set(L.srcL, mul(f64(HALF_GRAVITY), sub(mul(g(L.hsL), g(L.hsL)), mul(g(L.hL), g(L.hL))))),
    set(L.srcR, mul(f64(HALF_GRAVITY), sub(mul(g(L.hR), g(L.hR)), mul(g(L.hsR), g(L.hsR))))),
    ifThen(and(le(g(L.hsL), f64(0)), le(g(L.hsR), f64(0))), [
      set(L.fh, f64(0)), set(L.fqn, f64(0)), set(L.fqt, f64(0)),
    ], [
      ...sideVelocity(L, L.hsL, L.hL, L.qnL, L.qtL, L.unL, L.utL),
      ...sideVelocity(L, L.hsR, L.hR, L.qnR, L.qtR, L.unR, L.utR),
      set(L.qnsL, mul(g(L.hsL), g(L.unL))), set(L.qtsL, mul(g(L.hsL), g(L.utL))),
      set(L.qnsR, mul(g(L.hsR), g(L.unR))), set(L.qtsR, mul(g(L.hsR), g(L.utR))),
      set(L.cL, sqrt(mul(f64(GRAVITY), g(L.hsL)))),
      set(L.cR, sqrt(mul(f64(GRAVITY), g(L.hsR)))),
      set(L.sL, fmin(sub(g(L.unL), g(L.cL)), sub(g(L.unR), g(L.cR)))),
      set(L.sR, fmax(add(g(L.unL), g(L.cL)), add(g(L.unR), g(L.cR)))),
      set(L.flH, g(L.qnsL)),
      set(L.flQn, add(mul(g(L.qnsL), g(L.unL)), mul(mul(f64(HALF_GRAVITY), g(L.hsL)), g(L.hsL)))),
      set(L.flQt, mul(g(L.qnsL), g(L.utL))),
      ifThen(ge(g(L.sL), f64(0)), [
        set(L.fh, g(L.flH)), set(L.fqn, g(L.flQn)), set(L.fqt, g(L.flQt)),
      ], [
        set(L.frH, g(L.qnsR)),
        set(L.frQn, add(mul(g(L.qnsR), g(L.unR)), mul(mul(f64(HALF_GRAVITY), g(L.hsR)), g(L.hsR)))),
        set(L.frQt, mul(g(L.qnsR), g(L.utR))),
        ifThen(le(g(L.sR), f64(0)), [
          set(L.fh, g(L.frH)), set(L.fqn, g(L.frQn)), set(L.fqt, g(L.frQt)),
        ], [
          set(L.invDs, div(f64(1), sub(g(L.sR), g(L.sL)))),
          set(L.prod, mul(g(L.sL), g(L.sR))),
          set(L.fh, mul(add(sub(mul(g(L.sR), g(L.flH)), mul(g(L.sL), g(L.frH))), mul(g(L.prod), sub(g(L.hsR), g(L.hsL)))), g(L.invDs))),
          set(L.fqn, mul(add(sub(mul(g(L.sR), g(L.flQn)), mul(g(L.sL), g(L.frQn))), mul(g(L.prod), sub(g(L.qnsR), g(L.qnsL)))), g(L.invDs))),
          set(L.fqt, mul(add(sub(mul(g(L.sR), g(L.flQt)), mul(g(L.sL), g(L.frQt))), mul(g(L.prod), sub(g(L.qtsR), g(L.qtsL)))), g(L.invDs))),
        ]),
      ]),
    ]),
  ];
}

/** Scatter of one face flux into the scratch arrays (identical statement order to stepSwe.ts). */
function scatter(L: FaceLocals, pSH: Local, pSQn: Local, pSQt: Local, iA: Local, iB: Local): Stmt[] {
  const ld = (p: Local, i: Local): Expr => loadF32(get(p), get(i));
  return [
    storeF32(get(pSH), get(iA), sub(ld(pSH, iA), get(L.fh))),
    storeF32(get(pSH), get(iB), add(ld(pSH, iB), get(L.fh))),
    storeF32(get(pSQn), get(iA), add(ld(pSQn, iA), fround(add(neg(get(L.fqn)), get(L.srcL))))),
    storeF32(get(pSQn), get(iB), add(ld(pSQn, iB), fround(add(get(L.fqn), get(L.srcR))))),
    storeF32(get(pSQt), get(iA), sub(ld(pSQt, iA), get(L.fqt))),
    storeF32(get(pSQt), get(iB), add(ld(pSQt, iB), get(L.fqt))),
  ];
}

export function buildFluxAccumulate(): WasmFunctionDef {
  const fb = new WasmFnBuilder('fluxAccumulate', []);
  const p = tileParams(fb);
  const pZ = fb.param('pZ', I32); const pH = fb.param('pH', I32); const pQx = fb.param('pQx', I32);
  const pQy = fb.param('pQy', I32); const pBX = fb.param('pBX', I32); const pBY = fb.param('pBY', I32);
  const pSH = fb.param('pSH', I32); const pSQx = fb.param('pSQx', I32); const pSQy = fb.param('pSQy', I32);
  const y = fb.local('y', I32); const fx = fb.local('fx', I32); const fy = fb.local('fy', I32); const x = fb.local('x', I32);
  const row = fb.local('rowF', I32); const rowN = fb.local('rowN', I32); const bRow = fb.local('bRow', I32);
  const fxStart = fb.local('fxStart', I32); const fyStart = fb.local('fyStart', I32);
  const iA = fb.local('iA', I32); const iB = fb.local('iB', I32);
  const L = declareFaceLocals(fb);
  const ld = (ptr: Local, i: Local): Expr => loadF32(get(ptr), get(i));
  const dryPair = and(le(get(L.hL), f64(0)), le(get(L.hR), f64(0)));

  return fb.build([
    tileLoop(fb, p, (t) => [
      set(fxStart, ifExpr(eq(get(t.x0), i32(0)), i32(1), get(t.x0))),
      set(fyStart, ifExpr(eq(get(t.y0), i32(0)), i32(1), get(t.y0))),
      forRange(y, get(t.y0), add(get(t.y0), i32(16)), [
        set(row, mul(get(y), get(p.nx))),
        set(bRow, mul(get(y), add(get(p.nx), i32(1)))),
        forRange(fx, get(fxStart), add(get(t.x0), i32(16)), [
          set(iA, sub(add(get(row), get(fx)), i32(1))),
          set(iB, add(get(iA), i32(1))),
          set(L.hL, ld(pH, iA)), set(L.hR, ld(pH, iB)),
          ifThen(dryPair, [cont('xf')]),
          set(L.zL, ld(pZ, iA)), set(L.qnL, ld(pQx, iA)), set(L.qtL, ld(pQy, iA)),
          set(L.zR, ld(pZ, iB)), set(L.qnR, ld(pQx, iB)), set(L.qtR, ld(pQy, iB)),
          set(L.zB, loadF32(get(pBX), add(get(bRow), get(fx)))),
          ...hllFace(L),
          ...scatter(L, pSH, pSQx, pSQy, iA, iB),
        ], 'xf'),
      ]),
      forRange(fy, get(fyStart), add(get(t.y0), i32(16)), [
        set(rowN, mul(sub(get(fy), i32(1)), get(p.nx))),
        set(row, mul(get(fy), get(p.nx))),
        forRange(x, get(t.x0), add(get(t.x0), i32(16)), [
          set(iA, add(get(rowN), get(x))),
          set(iB, add(get(row), get(x))),
          set(L.hL, ld(pH, iA)), set(L.hR, ld(pH, iB)),
          ifThen(dryPair, [cont('yf')]),
          set(L.zL, ld(pZ, iA)), set(L.qnL, ld(pQy, iA)), set(L.qtL, ld(pQx, iA)),
          set(L.zR, ld(pZ, iB)), set(L.qnR, ld(pQy, iB)), set(L.qtR, ld(pQx, iB)),
          set(L.zB, loadF32(get(pBY), add(get(row), get(x)))),
          ...hllFace(L),
          ...scatter(L, pSH, pSQy, pSQx, iA, iB),
        ], 'yf'),
      ]),
    ]),
  ]);
}
