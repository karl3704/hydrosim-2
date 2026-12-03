/** Gravitational acceleration [m/s^2]. */
export const GRAVITY = 9.81;

/** Half of gravitational acceleration [m/s^2]. */
export const HALF_GRAVITY = 0.5 * GRAVITY;

/** Dry depth threshold for Kurganov-Petrova velocity desingularization [m]. */
export const H_EPS = 1e-4;

const H_EPS_4 = H_EPS * H_EPS * H_EPS * H_EPS;
const SQRT2 = Math.SQRT2;

/**
 * Reusable zero-allocation output container for a single cell-face Audusse/HLL evaluation.
 * Sign convention: positive `fh` transports mass from Left cell (L) to Right cell (R).
 */
export interface FaceFluxOut {
  /** Mass flux across face [m^2/s]. */
  fh: number;
  /** Normal momentum flux across face [m^3/s^2]. */
  fqn: number;
  /** Tangential momentum flux across face [m^3/s^2]. */
  fqt: number;
  /** Hydrostatic bed-slope source term for Left cell: 0.5 * g * (hStarL^2 - hL^2). */
  srcL: number;
  /** Hydrostatic bed-slope source term for Right cell: 0.5 * g * (hR^2 - hStarR^2). */
  srcR: number;
}

export function createFaceFluxOut(): FaceFluxOut {
  return { fh: 0, fqn: 0, fqt: 0, srcL: 0, srcR: 0 };
}

/**
 * Kurganov-Petrova velocity desingularization:
 *   u = (sqrt(2) * h * q) / sqrt(h^4 + max(h^4, h_eps^4))
 * Reduces identically to q / h for h >= h_eps and smoothly damps to 0 as h -> 0.
 */
export function desingularizeVelocity(h: number, q: number): number {
  if (h <= 0 || q === 0) {
    return 0;
  }
  if (h >= H_EPS) {
    return q / h;
  }
  const h2 = h * h;
  const h4 = h2 * h2;
  return (SQRT2 * h * q) / Math.sqrt(h4 + H_EPS_4);
}

/**
 * Computes the well-balanced Audusse hydrostatic reconstruction + HLL Riemann flux
 * across a single cell face with optional thin sub-grid barrier crest `zBarrier`.
 *
 * Guarantees:
 * - Exact Lake-at-Rest (C-property) on arbitrary slopes and partial wet/dry interfaces.
 * - Zero leakage when `zBarrier >= max(zL + hL, zR + hR)` and automatic overtopping above crest.
 * - Zero heap allocations (writes results directly into `out`).
 */
export function computeAudusseHllFaceFlux(
  zL: number,
  hL: number,
  qnL: number,
  qtL: number,
  zR: number,
  hR: number,
  qnR: number,
  qtR: number,
  zBarrier: number,
  out: FaceFluxOut,
): void {
  if (hL <= 0 && hR <= 0) {
    out.fh = 0;
    out.fqn = 0;
    out.fqt = 0;
    out.srcL = 0;
    out.srcR = 0;
    return;
  }

  const zFace = Math.max(zL, zR, zBarrier);
  const hStarL = Math.max(0, hL + zL - zFace);
  const hStarR = Math.max(0, hR + zR - zFace);

  out.srcL = HALF_GRAVITY * (hStarL * hStarL - hL * hL);
  out.srcR = HALF_GRAVITY * (hR * hR - hStarR * hStarR);

  if (hStarL <= 0 && hStarR <= 0) {
    out.fh = 0;
    out.fqn = 0;
    out.fqt = 0;
    return;
  }

  let unL = 0;
  let utL = 0;
  if (hStarL > 0 && (qnL !== 0 || qtL !== 0)) {
    const invL = hL >= H_EPS ? 1 / hL : (SQRT2 * hL) / Math.sqrt(hL * hL * hL * hL + H_EPS_4);
    unL = qnL * invL;
    utL = qtL * invL;
  }
  let unR = 0;
  let utR = 0;
  if (hStarR > 0 && (qnR !== 0 || qtR !== 0)) {
    const invR = hR >= H_EPS ? 1 / hR : (SQRT2 * hR) / Math.sqrt(hR * hR * hR * hR + H_EPS_4);
    unR = qnR * invR;
    utR = qtR * invR;
  }

  const qnStarL = hStarL * unL;
  const qtStarL = hStarL * utL;
  const qnStarR = hStarR * unR;
  const qtStarR = hStarR * utR;

  const cL = Math.sqrt(GRAVITY * hStarL);
  const cR = Math.sqrt(GRAVITY * hStarR);
  const sL = Math.min(unL - cL, unR - cR);
  const sR = Math.max(unL + cL, unR + cR);

  const flH = qnStarL;
  const flQn = qnStarL * unL + HALF_GRAVITY * hStarL * hStarL;
  const flQt = qnStarL * utL;

  if (sL >= 0) {
    out.fh = flH;
    out.fqn = flQn;
    out.fqt = flQt;
    return;
  }

  const frH = qnStarR;
  const frQn = qnStarR * unR + HALF_GRAVITY * hStarR * hStarR;
  const frQt = qnStarR * utR;

  if (sR <= 0) {
    out.fh = frH;
    out.fqn = frQn;
    out.fqt = frQt;
    return;
  }

  const invDs = 1 / (sR - sL);
  const prod = sL * sR;
  out.fh = (sR * flH - sL * frH + prod * (hStarR - hStarL)) * invDs;
  out.fqn = (sR * flQn - sL * frQn + prod * (qnStarR - qnStarL)) * invDs;
  out.fqt = (sR * flQt - sL * frQt + prod * (qtStarR - qtStarL)) * invDs;
}
