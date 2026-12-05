/**
 * Runtime parity probe (Session 27). The WebAssembly SWE friction kernel needs a cube root that is bit-identical
 * to this engine's `Math.cbrt`. Engines differ: Node 24's V8 uses fdlibm, Chrome 158's V8 a correctly rounded
 * routine (found live: fdlibm differed in 8.3 % of samples there, so Session 25's WebAssembly backend was not
 * bit-identical in current Chrome). The runtime builds both ports and keeps the one that matches `Math.cbrt` on
 * a fixed sample set; if neither matches (e.g. an engine calling a different C library), it keeps TypeScript.
 *
 * Current V8 forwards `pow`/`exp`/`log` to the in-tree llvm-libc, which rounds correctly (V8 `src/base/ieee754.cc`,
 * checked 2026-12-05; measured: an fdlibm `pow` port differs from Node's `Math.pow` in ~7–10 % of last bits). A
 * WebAssembly `pow` would therefore have to be correctly rounded itself to stay bit-exact — not done yet, so
 * percolation stays in TypeScript.
 */

const PROBE_SAMPLES = 4096;

function probeInputs(): Float64Array {
  const xs = new Float64Array(PROBE_SAMPLES + 8);
  let seed = 0x2545f491;
  for (let i = 0; i < PROBE_SAMPLES; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    // log-uniform over [1e-7, 1e5] m: friction depths (h >= 1e-4 m) and boundary q²/g values
    xs[i] = Math.pow(10, -7 + 12 * (seed / 4294967296));
  }
  xs.set([0, -0, 1, 8, 1e-300, 3e-310, -27, 1e300], PROBE_SAMPLES);
  return xs;
}

/** Returns null when `cbrt` matches `Math.cbrt` on every probe sample, else a short reason. */
export function checkCbrtParity(cbrt: (x: number) => number): string | null {
  const xs = probeInputs();
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i]!;
    if (!Object.is(cbrt(x), Math.cbrt(x))) {
      return `Math.cbrt differs from the WebAssembly port in this browser (x = ${x}); TypeScript engine used`;
    }
  }
  return null;
}
