import { describe, expect, it } from 'vitest';
import { checkCbrtParity } from '../../src/core/engine/wasm/wasmParityProbe';
import { buildSweWasmBytes, createWasmSweRuntime, getWasmCbrtVariant } from '../../src/core/engine/wasm/wasmSweRuntime';
import { createGridConfig } from '../../src/core/state/arena';

/**
 * Session 27 — the WebAssembly friction kernel's cube root must equal `Math.cbrt` of the running engine bit for
 * bit. Node 24 (older V8) uses fdlibm; Chrome 158 uses a correctly rounded cbrt (found in the live browser check:
 * fdlibm differed there in 8.3 % of samples). Both ports are proven here; the correctly rounded one against an
 * exact BigInt reference (any correctly rounded routine gives the same bits).
 */

const dv = new DataView(new ArrayBuffer(8));
const bitsOf = (x: number): bigint => { dv.setFloat64(0, x); return dv.getBigUint64(0); };
const fromBits = (b: bigint): number => { dv.setBigUint64(0, b); return dv.getFloat64(0); };

/** x > 0 finite → [M, E] with x = M · 2^E exactly. */
function decompose(x: number): [bigint, number] {
  const b = bitsOf(x); const e = Number((b >> 52n) & 0x7ffn); const m = b & 0xfffffffffffffn;
  return e === 0 ? [m, -1074] : [m | 0x10000000000000n, e - 1075];
}

/** Exact sign of ((a + b) / 2)³ − x for positive doubles a < b. */
function midCubeSign(a: number, b: number, x: number): number {
  const [ma, ea] = decompose(a); const [mb, eb] = decompose(b); const e = Math.min(ea, eb);
  const s = (ma << BigInt(ea - e)) + (mb << BigInt(eb - e));
  const [mx, ex] = decompose(x);
  let lhs = s * s * s; let rhs = mx; const d = 3 * (e - 1) - ex;
  if (d >= 0) lhs <<= BigInt(d); else rhs <<= BigInt(-d);
  return lhs === rhs ? 0 : lhs > rhs ? 1 : -1;
}

/** True iff y is the correctly rounded (nearest) double to the real cube root of x > 0. */
function isCorrectlyRounded(x: number, y: number): boolean {
  if (!(y > 0) || !Number.isFinite(y)) return false;
  return midCubeSign(y, fromBits(bitsOf(y) + 1n), x) > 0 && midCubeSign(fromBits(bitsOf(y) - 1n), y, x) < 0;
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** Inputs where Chrome 158's Math.cbrt (correctly rounded) and fdlibm disagree — recorded live 2026-12-05. */
const CHROME_158_CBRT: ReadonlyArray<readonly [bigint, bigint]> = [
  [0x3fc177fc7e91c849n, 0x3fe079ada6a042c4n],
  [0x3ec04ff81be6acfcn, 0x3f89900962cd7d50n],
  [0x3f4a6b8d04f34b85n, 0x3fb7d3b24534b79bn],
  [0x40489e090c7a8385n, 0x400d5233ae7130e7n],
  [0x3f941c5caf1fff5fn, 0x3fd1446a1acb4e10n],
  [0x3ef5ab0f6782893cn, 0x3f9c199f1feaef80n],
  [0x3f57bdbfe63eeb13n, 0x3fbcf813b64b4f0en],
  [0x3f20d6aede100ac0n, 0x3fa9d5a976c936fen],
  [0x3f34f6420e197d3an, 0x3fb181eac49da0fan],
  [0x3ee9d849d98eace1n, 0x3f97a71a0898f10en],
];

describe('Session 27 — WebAssembly cube roots (fdlibm + correctly rounded)', () => {
  const rt = createWasmSweRuntime(createGridConfig({ nx: 16, ny: 16, dx: 1 }))!;

  it('picks the variant that matches this engine’s Math.cbrt', () => {
    expect(checkCbrtParity(rt.cbrt)).toBeNull();
    expect(rt.cbrtVariant).toBe(getWasmCbrtVariant());
    const crHere = Array.from({ length: 2000 }, (_, i) => 1e-4 * 1.0071 ** i).every((x) => isCorrectlyRounded(x, Math.cbrt(x)));
    expect(rt.cbrtVariant).toBe(crHere ? 'correctly-rounded' : 'fdlibm');
    for (const v of ['fdlibm', 'correctly-rounded'] as const) expect(() => new WebAssembly.Module(buildSweWasmBytes(v) as BufferSource)).not.toThrow();
  });

  it('the correctly rounded port is exact on 400 000 inputs (all binades, subnormals, cubes, midpoints)', () => {
    const cr = rt.cbrtCorrectlyRounded;
    const r = lcg(2027);
    let checked = 0;
    const check = (x: number): void => {
      if (!(x > 0)) return; // zero/sign cases are checked separately below
      const y = cr(x);
      if (!isCorrectlyRounded(x, y)) throw new Error(`not correctly rounded at x = ${x}: ${y}`);
      if (!Object.is(cr(-x), -y)) throw new Error(`odd symmetry broken at x = ${x}`);
      checked++;
    };
    for (let i = 0; i < 200_000; i++) {
      const x = 2 ** (-1074 + 2097 * r()) * (1 + r());
      if (x > 0 && Number.isFinite(x)) check(x);
    }
    for (let k = 1; k < 30_000; k++) { check(k ** 3); check(k ** 3 + 1); check(k ** 3 - 1); check((k + 0.5) ** 3); }
    for (let i = 0; i < 80_000; i++) check(1e-4 + 100 * r()); // friction depths
    expect(checked).toBeGreaterThan(390_000);
    for (const x of [0, -0, Infinity, -Infinity]) expect(Object.is(cr(x), Math.cbrt(x))).toBe(true);
    expect(Number.isNaN(cr(NaN))).toBe(true);
    expect(cr(Number.MIN_VALUE)).toBe(2 ** -358); // 2^-1074 is an exact cube; result is exact
    expect(isCorrectlyRounded(Number.MAX_VALUE, cr(Number.MAX_VALUE))).toBe(true);
  }, 120_000);

  it('reproduces Chrome 158 Math.cbrt where fdlibm does not', () => {
    for (const [xb, yb] of CHROME_158_CBRT) {
      const x = fromBits(xb); const chrome = fromBits(yb);
      expect(Object.is(rt.cbrtCorrectlyRounded(x), chrome)).toBe(true);
      expect(Object.is(rt.cbrtFdlibm(x), chrome)).toBe(false);
      expect(isCorrectlyRounded(x, chrome)).toBe(true);
    }
  });
});
