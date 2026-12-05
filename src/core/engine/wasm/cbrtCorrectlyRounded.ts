import { type WasmFunctionDef } from './wasmBinary';
import {
  F64, I32, WasmFnBuilder, add, bitsOfF64, call, eq, f64, f64OfBits, fabs, get, gt, i32, i64, ifExpr, ifThen, lt, mul,
  ne, neg, or, ret, set, sub, type Expr, type Local, type Stmt,
} from './wasmDsl';

/**
 * Correctly rounded cube root (Session 27). Newer V8 (e.g. Chrome 158) computes `Math.cbrt` with the correctly
 * rounded llvm-libc routine instead of fdlibm (measured: identical to an exact BigInt reference on 19,932 of
 * 19,932 samples). Any correctly rounded implementation returns the same bits, so this port matches it exactly.
 *
 * Method: fdlibm's estimate `y` is within 0.67 ulp of the true root, so the correctly rounded result is `y` or
 * one of its neighbours. The midpoints `m = y ± ulp/2` decide which: the root lies above `m` iff `x > m³`.
 * The sign of `m³ − x` is computed EXACTLY — `m³` expanded into twelve doubles with Dekker products, summed
 * as a Shewchuk expansion whose largest non-zero component carries the sign. Only `+ − ×` are used. Inputs are
 * first scaled by 2^±600 (exact) so no intermediate under- or overflows.
 */

const SPLIT = 134_217_729; // 2^27 + 1 (Dekker split)

/** sign((a + h)³ − x) as −1 / 0 / +1, exact (requires 2^-200 ≤ a ≤ 2^200 and h a power of two ≈ ulp(a)/2). */
export function buildCbrtMidSign(name = 'cbrtMidSign'): WasmFunctionDef {
  const fb = new WasmFnBuilder(name, [I32], false);
  const a = fb.param('a', F64); const h = fb.param('h', F64); const x = fb.param('x', F64);
  const L = (n: string): Local => fb.local(n, F64);
  const [c, ah, al, bh, bl, pv, tmp, s, bb] = ['c', 'ah', 'al', 'bh', 'bl', 'pv', 'tmp', 's', 'bb'].map(L) as [Local, Local, Local, Local, Local, Local, Local, Local, Local];
  const terms = Array.from({ length: 12 }, (_, i) => L(`t${i}`));
  const e = Array.from({ length: 12 }, (_, i) => L(`e${i}`));
  const q = L('q'); const sgn = fb.local('sgn', I32);

  /** (hi, lo) = exact product a·b (Dekker / Veltkamp, no FMA). */
  const twoProd = (hi: Local, lo: Local, ea: Expr, eb: Expr): Stmt[] => [
    set(tmp, eb), set(pv, ea), set(hi, mul(get(pv), get(tmp))),
    set(c, mul(f64(SPLIT), get(pv))), set(ah, sub(get(c), sub(get(c), get(pv)))), set(al, sub(get(pv), get(ah))),
    set(c, mul(f64(SPLIT), get(tmp))), set(bh, sub(get(c), sub(get(c), get(tmp)))), set(bl, sub(get(tmp), get(bh))),
    set(lo, add(add(add(sub(mul(get(ah), get(bh)), get(hi)), mul(get(ah), get(bl))), mul(get(al), get(bh))), mul(get(al), get(bl)))),
  ];
  const [P, p] = [terms[10]!, terms[11]!]; // reused as scratch before the last two terms are written
  const body: Stmt[] = [
    ...twoProd(P, p, get(a), get(a)), //                          a² = P + p
    ...twoProd(terms[0]!, terms[1]!, get(P), get(a)), //          a³ = t0 + t1 + t2 + t3
    ...twoProd(terms[2]!, terms[3]!, get(p), get(a)),
    ...twoProd(terms[4]!, terms[5]!, f64(3), mul(get(P), get(h))), // 3a²h = t4 + … + t7 (P·h, p·h exact)
    ...twoProd(terms[6]!, terms[7]!, f64(3), mul(get(p), get(h))),
    ...twoProd(terms[8]!, terms[9]!, f64(3), mul(mul(get(a), get(h)), get(h))), // 3ah² = t8 + t9
    set(terms[10]!, mul(mul(get(h), get(h)), get(h))), //        h³ (exact)
    set(terms[11]!, neg(get(x))), //                              − x
  ];
  // Shewchuk Grow-Expansion: add each term to the non-overlapping expansion e[0..k) with exact TwoSums.
  for (let k = 0; k < 12; k++) {
    body.push(set(q, get(terms[k]!)));
    for (let i = 0; i < k; i++) {
      body.push(
        set(s, add(get(q), get(e[i]!))), set(bb, sub(get(s), get(q))),
        set(e[i]!, add(sub(get(q), sub(get(s), get(bb))), sub(get(e[i]!), get(bb)))), set(q, get(s)),
      );
    }
    body.push(set(e[k]!, get(q)));
  }
  // The most significant non-zero component carries the sign of the exact sum.
  body.push(set(sgn, i32(0)));
  for (let i = 0; i < 12; i++) {
    body.push(ifThen(ne(get(e[i]!), f64(0)), [set(sgn, ifExpr(gt(get(e[i]!), f64(0)), i32(1), i32(-1)))]));
  }
  body.push(ret(get(sgn)));
  return fb.build(body);
}

/** Correctly rounded cbrt; calls the fdlibm estimate at `fdlibmIndex` and the midpoint sign at `midSignIndex`. */
export function buildCbrtCorrectlyRounded(name: string, fdlibmIndex: number, midSignIndex: number): WasmFunctionDef {
  const fb = new WasmFnBuilder(name, [F64], true);
  const x = fb.param('x', F64);
  const ax = fb.local('ax', F64); const xs = fb.local('xs', F64); const scale = fb.local('scale', F64);
  const y = fb.local('y', F64); const up = fb.local('up', F64); const dn = fb.local('dn', F64);
  const fdlibm = (v: Expr): Expr => call(fdlibmIndex, F64, [v]);
  const midSign = (aE: Expr, hE: Expr, xE: Expr): Expr => call(midSignIndex, I32, [aE, hE, xE]);
  return fb.build([
    // NaN, ±Infinity (x − x is NaN) and ±0: fdlibm already returns the exact IEEE result
    ifThen(or(ne(sub(get(x), get(x)), f64(0)), eq(get(x), f64(0))), [ret(fdlibm(get(x)))]),
    set(ax, fabs(get(x))), set(xs, get(ax)), set(scale, f64(1)),
    ifThen(lt(get(ax), f64(2 ** -600)), [set(xs, mul(get(ax), f64(2 ** 600))), set(scale, f64(2 ** -200))], [
      ifThen(gt(get(ax), f64(2 ** 600)), [set(xs, mul(get(ax), f64(2 ** -600))), set(scale, f64(2 ** 200))]),
    ]),
    set(y, fdlibm(get(xs))),
    set(up, f64OfBits(add(bitsOfF64(get(y)), i64(1n)))),
    set(dn, f64OfBits(sub(bitsOfF64(get(y)), i64(1n)))),
    ifThen(lt(midSign(get(y), mul(sub(get(up), get(y)), f64(0.5)), get(xs)), i32(0)), [set(y, get(up))], [
      ifThen(gt(midSign(get(y), mul(sub(get(dn), get(y)), f64(0.5)), get(xs)), i32(0)), [set(y, get(dn))]),
    ]),
    set(y, mul(get(y), get(scale))),
    ret(ifExpr(lt(get(x), f64(0)), neg(get(y)), get(y))),
  ]);
}
