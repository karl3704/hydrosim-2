import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import {
  compileGauge,
  createGaugeHydrographStats,
  sampleGauge,
  updateGaugeHydrographStats,
} from '../../src/core/hydro/gauges';
import {
  MASS_BALANCE_TOLERANCE,
  createMassBalanceLedgerFromArena,
  reconcileArenaMassBalance,
  recordMassFluxes,
} from '../../src/core/hydro/massBalance';
import { cellIndex, createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { GRAVITY, H_EPS, desingularizeVelocity } from '../../src/core/swe/hllFlux';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';

/** Exact Ritter (1892) dry-bed dam-break analytical depth h(x, t) for h_L > 0, h_R = 0. */
function ritterDepth(x: number, x0: number, t: number, hL: number): number {
  const cL = Math.sqrt(GRAVITY * hL);
  const xi = (x - x0) / t;
  if (xi <= -cL) return hL;
  if (xi >= 2 * cL) return 0;
  const term = 2 * cL - xi;
  return (term * term) / (9 * GRAVITY);
}

/** Solves exact Stoker (1957) wet-bed dam-break star depth h_* and shock speed S. */
function solveStokerState(hL: number, hR: number): { hStar: number; uStar: number; shockSpeed: number } {
  const cL = Math.sqrt(GRAVITY * hL);
  const cR = Math.sqrt(GRAVITY * hR);
  const hStarOfS = (s: number): number => 0.5 * hR * (Math.sqrt(1 + 8 * (s / cR) * (s / cR)) - 1);
  const residual = (s: number): number => {
    const hs = hStarOfS(s);
    return s * (1 - hR / hs) - 2 * (cL - Math.sqrt(GRAVITY * hs));
  };
  let lo = cR * 1.000001;
  let hi = 4 * cL;
  for (let iter = 0; iter < 80; iter++) {
    const mid = 0.5 * (lo + hi);
    if (residual(mid) < 0) lo = mid;
    else hi = mid;
  }
  const shockSpeed = 0.5 * (lo + hi);
  const hStar = hStarOfS(shockSpeed);
  const uStar = 2 * (cL - Math.sqrt(GRAVITY * hStar));
  return { hStar, uStar, shockSpeed };
}

function stokerDepth(
  x: number,
  x0: number,
  t: number,
  hL: number,
  hR: number,
  st: { hStar: number; uStar: number; shockSpeed: number },
): number {
  const cL = Math.sqrt(GRAVITY * hL);
  const cStar = Math.sqrt(GRAVITY * st.hStar);
  const xi = (x - x0) / t;
  if (xi <= -cL) return hL;
  if (xi < st.uStar - cStar) {
    const term = 2 * cL - xi;
    return (term * term) / (9 * GRAVITY);
  }
  if (xi < st.shockSpeed) return st.hStar;
  return hR;
}

/** Sub-cell interpolated wet-front radius along ray (dirX, dirY) from single-cell center (cx, cy). */
function measureRayFrontRadius(
  h: Float32Array,
  nx: number,
  dx: number,
  cx: number,
  cy: number,
  dirX: number,
  dirY: number,
  thresh: number,
): number {
  const stepDist = Math.hypot(dirX, dirY) * dx;
  let lastK = 0;
  let lastH = h[cellIndex(nx, cx, cy)] ?? 0;
  const maxSteps = Math.min(cx, nx - 1 - cx);
  for (let k = 1; k <= maxSteps; k++) {
    const hk = h[cellIndex(nx, cx + k * dirX, cy + k * dirY)] ?? 0;
    if (hk < thresh) {
      const frac = lastH > hk ? (lastH - thresh) / (lastH - hk) : 0;
      return (lastK + frac) * stepDist;
    }
    lastK = k;
    lastH = hk;
  }
  return maxSteps * stepDist;
}

describe('HydroSim 2D SWE Physics Benchmarks — EA Tests 4, 6A/Ritter & Steep Slope', () => {
  it('UK EA Test 4 (Flood Propagation Speed): rough plane celerity envelope & <5% 360° isotropy', () => {
    const cfg = createGridConfig({ nx: 64, ny: 64, dx: 2 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.05);

    const boundaries: BoundarySpec[] = [
      { side: 'W', rangeStart: 0, rangeEnd: 63, type: 'open' },
      { side: 'E', rangeStart: 0, rangeEnd: 63, type: 'open' },
      { side: 'N', rangeStart: 0, rangeEnd: 63, type: 'open' },
      { side: 'S', rangeStart: 0, rangeEnd: 63, type: 'open' },
    ];

    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, boundaries);

    // Single symmetric center point source at (32, 32)
    const cx = 32;
    const cy = 32;
    const srcIdx = cellIndex(64, cx, cy);
    const qPointM3s = 20.0;
    const cellArea = cfg.dx * cfg.dx;
    let tArr12 = -1;
    let tArr24 = -1;
    let r24Coarse = 0;
    let rAxialMid = 0;
    let rDiagMid = 0;

    while (backend.getSimTimeSec() < 72) {
      const { dtUsed } = backend.stepSwe(arena, 0.25);
      const dh = (qPointM3s * dtUsed) / cellArea;
      const prev = arena.h[srcIdx] ?? 0;
      const next = Math.fround(prev + dh);
      arena.h[srcIdx] = next;
      recordMassFluxes(ledger, { inflowM3: (next - prev) * cellArea });

      const t = backend.getSimTimeSec();
      if (tArr12 < 0 && (arena.h[cellIndex(64, cx + 6, cy)] ?? 0) > 0.02) tArr12 = t;
      if (tArr24 < 0 && (arena.h[cellIndex(64, cx + 12, cy)] ?? 0) > 0.02) tArr24 = t;
      if (r24Coarse === 0 && t >= 24) {
        r24Coarse = measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 1, 0, 0.02);
      }

      // Sample 360-degree radial isotropy once front is well-developed (R ~ 45 m, well clear of open perimeter)
      if (rAxialMid === 0 && t >= 48) {
        const axial = [
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 1, 0, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, -1, 0, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 0, 1, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 0, -1, 0.02),
        ];
        const diag = [
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 1, 1, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, -1, 1, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, 1, -1, 0.02),
          measureRayFrontRadius(arena.h, 64, cfg.dx, cx, cy, -1, -1, 0.02),
        ];
        expect(Math.max(...axial) - Math.min(...axial)).toBeLessThan(1e-4);
        expect(Math.max(...diag) - Math.min(...diag)).toBeLessThan(1e-4);
        rAxialMid = axial[0]!;
        rDiagMid = diag[0]!;
      }
    }

    // 2x refined reference (dx = 1 m, identical 2m x 2m source footprint) verifying quantitative wave speed
    const fineCfg = createGridConfig({ nx: 64, ny: 64, dx: 1 });
    const fineArena = createSimStateArena(fineCfg);
    fineArena.manningN.fill(0.05);
    const fineBackend = new CpuTsBackend();
    fineBackend.init(fineArena, boundaries);
    let tArr12Ref = -1;
    let tArr24Ref = -1;
    let r24Ref = 0;
    const fineSrc = [cellIndex(64, 31, 31), cellIndex(64, 32, 31), cellIndex(64, 31, 32), cellIndex(64, 32, 32)];
    const sampleFineAtR = (rM: number): number => {
      const x0 = 32 + rM - 1;
      const x1 = 32 + rM;
      return 0.25 * (
        (fineArena.h[cellIndex(64, x0, 31)] ?? 0) + (fineArena.h[cellIndex(64, x1, 31)] ?? 0) +
        (fineArena.h[cellIndex(64, x0, 32)] ?? 0) + (fineArena.h[cellIndex(64, x1, 32)] ?? 0)
      );
    };
    while (fineBackend.getSimTimeSec() < 26) {
      const { dtUsed } = fineBackend.stepSwe(fineArena, 0.25);
      const dhFine = (qPointM3s * dtUsed) / 4;
      for (const idx of fineSrc) fineArena.h[idx] = Math.fround((fineArena.h[idx] ?? 0) + dhFine);
      const t = fineBackend.getSimTimeSec();
      if (tArr12Ref < 0 && sampleFineAtR(12) > 0.02) tArr12Ref = t;
      if (tArr24Ref < 0 && sampleFineAtR(24) > 0.02) tArr24Ref = t;
      if (r24Ref === 0 && t >= 24) {
        r24Ref = measureRayFrontRadius(fineArena.h, 64, fineCfg.dx, 32, 32, 1, 0, 0.02) + 0.5;
      }
    }

    reconcileArenaMassBalance(ledger, arena);
    const meanR = 0.5 * (rAxialMid + rDiagMid);
    const isotropySpread = Math.abs(rDiagMid - rAxialMid) / meanR;

    expect(tArr12).toBeGreaterThan(0);
    expect(tArr24).toBeGreaterThan(tArr12);
    expect(Math.abs(tArr12 - tArr12Ref) / tArr12Ref).toBeLessThan(0.15);
    expect(Math.abs(tArr24 - tArr24Ref) / tArr24Ref).toBeLessThan(0.12);
    expect(Math.abs(r24Coarse - r24Ref) / r24Ref).toBeLessThan(0.1);
    expect(isotropySpread).toBeLessThan(0.05);
    expect(ledger.cumOutflowM3).toBeGreaterThan(0);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('UK EA Test 6A / Ritter & Stoker Dam Break: dry-bed and supercritical wet-bed L1 error < 5%', () => {
    const cfg = createGridConfig({ nx: 128, ny: 16, dx: 1 });
    const x0 = 64.0;

    // Part A: Dry-bed Ritter dam break (h_L = 1.0, h_R = 0.0)
    const dryArena = createSimStateArena(cfg);
    dryArena.manningN.fill(0);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 64; x++) dryArena.h[cellIndex(128, x, y)] = 1.0;
    }
    const dryLedger = createMassBalanceLedgerFromArena(dryArena);
    const dryBackend = new CpuTsBackend({ ledger: dryLedger });
    dryBackend.init(dryArena, []);
    while (dryBackend.getSimTimeSec() < 6.0) dryBackend.stepSwe(dryArena, 0.2);

    const tDry = dryBackend.getSimTimeSec();
    let dryErrSum = 0;
    let dryRefSum = 0;
    let dryMaxFr = 0;
    for (let x = 0; x < 128; x++) {
      const idx = cellIndex(128, x, 8);
      const hi = dryArena.h[idx] ?? 0;
      const ref = ritterDepth((x + 0.5) * cfg.dx, x0, tDry, 1.0);
      dryErrSum += Math.abs(hi - ref);
      dryRefSum += ref;
      if (hi > 0.02) {
        const u = desingularizeVelocity(hi, dryArena.qx[idx] ?? 0);
        dryMaxFr = Math.max(dryMaxFr, Math.abs(u) / Math.sqrt(GRAVITY * hi));
      }
      if (x > 0) expect(hi).toBeLessThanOrEqual((dryArena.h[cellIndex(128, x - 1, 8)] ?? 0) + 1e-4);
    }
    reconcileArenaMassBalance(dryLedger, dryArena);
    expect(dryErrSum / dryRefSum).toBeLessThan(0.05);
    expect(dryMaxFr).toBeGreaterThan(1.0);
    expect(dryLedger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // Part B: Wet-bed Stoker supercritical dam break (h_L = 2.0, h_R = 0.2 -> Fr_* > 1)
    const wetArena = createSimStateArena(cfg);
    wetArena.manningN.fill(0);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 128; x++) wetArena.h[cellIndex(128, x, y)] = x < 64 ? 2.0 : 0.2;
    }
    const wetLedger = createMassBalanceLedgerFromArena(wetArena);
    const wetBackend = new CpuTsBackend({ ledger: wetLedger });
    wetBackend.init(wetArena, []);
    while (wetBackend.getSimTimeSec() < 6.0) wetBackend.stepSwe(wetArena, 0.2);

    const tWet = wetBackend.getSimTimeSec();
    const stoker = solveStokerState(2.0, 0.2);
    let wetErrSum = 0;
    let wetRefSum = 0;
    let wetMaxFr = 0;
    for (let x = 0; x < 128; x++) {
      const idx = cellIndex(128, x, 8);
      const hi = wetArena.h[idx] ?? 0;
      const ref = stokerDepth((x + 0.5) * cfg.dx, x0, tWet, 2.0, 0.2, stoker);
      wetErrSum += Math.abs(hi - ref);
      wetRefSum += ref;
      const u = desingularizeVelocity(hi, wetArena.qx[idx] ?? 0);
      wetMaxFr = Math.max(wetMaxFr, Math.abs(u) / Math.sqrt(GRAVITY * hi));
      // Shock must remain bounded and oscillation-free (<= 0.1% of 2.0 m dam height)
      expect(hi).toBeGreaterThanOrEqual(0.2 - 1e-4);
      expect(hi).toBeLessThanOrEqual(2.0 + 1e-4);
      if (x > 0) expect(hi).toBeLessThanOrEqual((wetArena.h[cellIndex(128, x - 1, 8)] ?? 0) + 2e-3);
    }
    reconcileArenaMassBalance(wetLedger, wetArena);
    expect(wetErrSum / wetRefSum).toBeLessThan(0.05);
    expect(wetMaxFr).toBeGreaterThan(1.0);
    expect(wetLedger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('Steep-Slope (20%) Wetting & Drying: bounded Froude, smooth dry-out < h_eps & <1e-6 mass error', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 1 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.025);

    // 20% inclined channel descending from West (z = 6.2 m) to East (z = 0.0 m)
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 32; x++) arena.z[cellIndex(32, x, y)] = Math.fround(0.2 * (31 - x) * cfg.dx);
    }

    const boundaries: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'inflow',
        series: [
          { tSec: 0, value: 4.0 },
          { tSec: 6.0, value: 4.0 },
          { tSec: 8.0, value: 0.0 },
        ],
      },
      { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' },
    ];

    const gauge = compileGauge(cfg, { id: 'chute', labelKey: 'g.chute', cellsA: [16, 0], cellsB: [16, 15] });
    const stats = createGaugeHydrographStats(gauge.id);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, boundaries);

    let maxVelEver = 0;
    let maxFrEver = 0;

    while (backend.getSimTimeSec() < 2400) {
      const pre = sampleGauge(arena, gauge);
      const res = backend.stepSwe(arena, 0.5);
      updateGaugeHydrographStats(stats, pre, backend.getSimTimeSec(), res.dtUsed);
      if (res.maxVel > maxVelEver) maxVelEver = res.maxVel;
      for (let i = 0; i < arena.cellCount; i++) {
        const hi = arena.h[i] ?? 0;
        if (hi > H_EPS) {
          const vel = Math.hypot(
            desingularizeVelocity(hi, arena.qx[i] ?? 0),
            desingularizeVelocity(hi, arena.qy[i] ?? 0),
          );
          const fr = vel / Math.sqrt(GRAVITY * hi);
          if (fr > maxFrEver) maxFrEver = fr;
        }
      }
    }

    let maxFinalH = 0;
    for (let i = 0; i < arena.cellCount; i++) {
      const hi = arena.h[i] ?? 0;
      expect(Number.isFinite(hi) && hi >= 0).toBe(true);
      if (hi > maxFinalH) maxFinalH = hi;
    }

    reconcileArenaMassBalance(ledger, arena);
    expect(stats.peakDischargeM3s).toBeGreaterThan(3.0);
    expect(stats.lastDischargeM3s).toBeLessThan(1e-3);
    expect(maxVelEver).toBeLessThan(10.0);
    expect(maxFrEver).toBeLessThan(10.0);
    expect(maxFinalH).toBeLessThan(H_EPS);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });
});
