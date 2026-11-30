import { describe, expect, it } from 'vitest';
import {
  compileGauge,
  compileGauges,
  createGaugeHydrographStats,
  sampleGauge,
  sampleGauges,
  updateGaugeHydrographStats,
  type GaugeStationSpec,
} from '../../src/core/hydro/gauges';
import {
  barrierXIndex,
  cellIndex,
  createGridConfig,
  createSimStateArena,
} from '../../src/core/state/arena';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';

describe('Virtual gauging station transect integrator', () => {
  it('measures exact uniform discharge across vertical, horizontal, and diagonal transects', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2 });
    const arena = createSimStateArena(cfg);
    arena.h.fill(1.5);
    arena.qx.fill(3.0); // u = 2.0 m/s East
    arena.qy.fill(1.5); // v = 1.0 m/s South

    const gVert = compileGauge(cfg, { id: 'vert', labelKey: 'g.v', cellsA: [12, 4], cellsB: [12, 13] });
    const rVert = sampleGauge(arena, gVert);
    // 10 faces * dx(2) * qx(3) = 60 m^3/s
    expect(gVert.faceCount).toBe(10);
    expect(rVert.dischargeM3s).toBeCloseTo(60.0, 5);
    expect(rVert.maxDepthM).toBeCloseTo(1.5, 6);

    // Reversed vertical transect flips sign identically
    const gVertRev = compileGauge(cfg, { id: 'vertRev', labelKey: 'g.vr', cellsA: [12, 13], cellsB: [12, 4] });
    expect(sampleGauge(arena, gVertRev).dischargeM3s).toBeCloseTo(-60.0, 5);

    // Horizontal transect E -> W measures South (+y) flow as positive
    const gHoriz = compileGauge(cfg, { id: 'horiz', labelKey: 'g.h', cellsA: [15, 10], cellsB: [6, 10] });
    const rHoriz = sampleGauge(arena, gHoriz);
    // 10 faces * dx(2) * qy(1.5) = 30 m^3/s
    expect(gHoriz.faceCount).toBe(10);
    expect(rHoriz.dischargeM3s).toBeCloseTo(30.0, 5);

    // Diagonal transect from NE (20, 6) to SW (10, 16): normal vector = (+10, +10) * dx
    // Exact Euclidean flux = (qx * 10 + qy * 10) * dx = (30 + 15) * 2 = 90 m^3/s (zero staircase error!)
    const gDiag = compileGauge(cfg, { id: 'diag', labelKey: 'g.d', cellsA: [20, 6], cellsB: [10, 16] });
    const rDiag = sampleGauge(arena, gDiag);
    expect(gDiag.faceCount).toBe(20);
    expect(rDiag.dischargeM3s).toBeCloseTo(90.0, 5);
    expect(rDiag.maxDepthM).toBeCloseTo(1.5, 6);
  });

  it('respects sub-grid barriers and returns zero discharge on Lake-at-Rest', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2 });
    const arena = createSimStateArena(cfg);

    for (let y = 0; y < 16; y++) {
      arena.barrierX[barrierXIndex(16, 8, y)] = 2.0;
      for (let x = 0; x < 8; x++) {
        arena.h[cellIndex(16, x, y)] = 1.5;
        arena.qx[cellIndex(16, x, y)] = 2.0;
      }
    }

    const gWall = compileGauge(cfg, { id: 'wall', labelKey: 'g.w', cellsA: [8, 0], cellsB: [8, 15] });
    const rBlocked = sampleGauge(arena, gWall);
    expect(rBlocked.dischargeM3s).toBe(0);
    expect(rBlocked.maxDepthM).toBeCloseTo(1.5, 6);

    // Raise water above barrier crest -> positive overtopping discharge
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) {
        arena.h[cellIndex(16, x, y)] = 2.5;
      }
    }
    const rOvertop = sampleGauge(arena, gWall);
    expect(rOvertop.dischargeM3s).toBeGreaterThan(10);
    expect(rOvertop.maxDepthM).toBeCloseTo(2.5, 6);
  });

  it('matches exact control-volume change when integrated over SWE steps', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 2 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.03);

    // Wet reservoir on left half of domain; measure flux across x=16 into right half
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        arena.h[cellIndex(32, x, y)] = 1.2;
      }
    }

    const gauge = compileGauge(cfg, { id: 'mid', labelKey: 'g.mid', cellsA: [16, 0], cellsB: [16, 15] });
    const stats = createGaugeHydrographStats(gauge.id);
    const backend = new CpuTsBackend();
    backend.init(arena, []);

    for (let s = 0; s < 40; s++) {
      const preReading = sampleGauge(arena, gauge);
      const { dtUsed } = backend.stepSwe(arena, 0.5);
      updateGaugeHydrographStats(stats, preReading, backend.getSimTimeSec(), dtUsed);
    }

    // Actual water volume accumulated in right half [x=16..31]
    let rightVolM3 = 0;
    const cellArea = cfg.dx * cfg.dx;
    for (let y = 0; y < 16; y++) {
      for (let x = 16; x < 32; x++) {
        rightVolM3 += (arena.h[cellIndex(32, x, y)] ?? 0) * cellArea;
      }
    }

    expect(rightVolM3).toBeGreaterThan(200);
    expect(Math.abs(stats.cumVolumeM3 - rightVolM3) / rightVolM3).toBeLessThan(1e-6);
    expect(stats.peakDischargeM3s).toBeGreaterThan(0);
    expect(stats.maxDepthEverM).toBeGreaterThan(0.5);
    expect(stats.timeToPeakSec).toBeGreaterThan(0);
  });

  it('validates specs, rejects duplicate IDs or out-of-bounds coordinates, and handles single-cell gauges', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 1 });
    const arena = createSimStateArena(cfg);
    arena.h[cellIndex(16, 4, 4)] = 0.8;
    arena.qx[cellIndex(16, 4, 4)] = 1.6;
    arena.h[cellIndex(16, 5, 4)] = 0.8;
    arena.qx[cellIndex(16, 5, 4)] = 1.6;

    const specs: GaugeStationSpec[] = [
      { id: 'pt', labelKey: 'g.pt', cellsA: [5, 4], cellsB: [5, 4] },
      { id: 'edge', labelKey: 'g.edge', cellsA: [0, 2], cellsB: [0, 5] },
    ];
    const compiled = compileGauges(cfg, specs);
    const readings = sampleGauges(arena, compiled);
    expect(readings).toHaveLength(2);
    expect(readings[0]!.dischargeM3s).toBeCloseTo(1.6, 5);

    expect(() => compileGauge(cfg, { id: '', labelKey: 'k', cellsA: [1, 1], cellsB: [1, 2] })).toThrow(RangeError);
    expect(() => compileGauge(cfg, { id: 'oob', labelKey: 'k', cellsA: [16, 1], cellsB: [1, 2] })).toThrow(RangeError);
    expect(() =>
      compileGauges(cfg, [
        { id: 'dup', labelKey: 'a', cellsA: [2, 2], cellsB: [2, 4] },
        { id: 'dup', labelKey: 'b', cellsA: [4, 2], cellsB: [4, 4] },
      ]),
    ).toThrow(RangeError);
  });
});
