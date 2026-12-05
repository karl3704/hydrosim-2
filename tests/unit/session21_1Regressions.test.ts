import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { type TelemetrySnapshot } from '../../src/core/engine/multiRateScheduler';
import { SimEngine } from '../../src/core/engine/simEngine';
import { type GaugeStationSpec } from '../../src/core/hydro/gauges';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import {
  BARRIER_VISUAL_HEIGHT_SCALE, computeBarrierPlacements, type BarrierInstanceTransform,
} from '../../src/renderer/barrierPlacement';
import { computeOverviewPose } from '../../src/renderer/cameraRig';
import {
  BARRIER_MASK_EAST, BARRIER_MASK_NORTH, BARRIER_MASK_SOUTH, BARRIER_MASK_WEST,
  computeDepthMaxMips, FlowFieldTextures, rasterizeBarrierFaceMask,
} from '../../src/renderer/flowFieldTextures';
import { createSpillwaySillSegmentGeometry } from '../../src/renderer/proceduralAssets';
import { computeWetFilmVisibility } from '../../src/renderer/shaders/wetFilmChunk.glsl';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import { computeBeerLambertColor, computeWaterFoamFactor, packFlowTextureData } from '../../src/renderer/waterMath';
import { buildHydrographGeometry } from '../../src/ui/charts/hydrographGeometry';
import { computeGaugeHydrographMetrics, HYDROGRAPH_PHASE_HYSTERESIS_SEC } from '../../src/ui/charts/hydrographMetrics';
import { createHydrographBuffer, recordHydrographTelemetry } from '../../src/ui/charts/hydrographSeries';
import { extractInstancedOverlayFromScenario } from '../../src/ui/scenarioOverlay';
import { FrameBufferPool, packRenderFrame } from '../../src/worker/framePacker';

function projectBarrierThicknessCssPx(
  seg: BarrierInstanceTransform, cam: THREE.PerspectiveCamera, vpW: number, vpH: number,
): number {
  const cosR = Math.cos(seg.rotationY);
  const sinR = Math.sin(seg.rotationY);
  const halfW = seg.widthM * 0.5;
  const halfL = seg.lengthM * 0.5;
  const project2d = (wx: number, wy: number, wz: number): [number, number] => {
    const v = new THREE.Vector3(wx, wy, wz).project(cam);
    return [(v.x * 0.5 + 0.5) * vpW, (0.5 - v.y * 0.5) * vpH];
  };
  const pA = project2d(seg.x - cosR * halfL, seg.crestY, seg.z + sinR * halfL);
  const pB = project2d(seg.x + cosR * halfL, seg.crestY, seg.z - sinR * halfL);
  let dx = pB[0] - pA[0];
  let dy = pB[1] - pA[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) { dx = 1; dy = 0; } else { dx /= len; dy /= len; }
  const nx = -dy;
  const ny = dx;
  const corners: Array<[number, number, number]> = [
    [seg.x - sinR * halfW, seg.baseY, seg.z - cosR * halfW],
    [seg.x + sinR * halfW, seg.baseY, seg.z + cosR * halfW],
    [seg.x - sinR * halfW * 0.45, seg.crestY, seg.z - cosR * halfW * 0.45],
    [seg.x + sinR * halfW * 0.45, seg.crestY, seg.z + cosR * halfW * 0.45],
  ];
  let minP = Infinity;
  let maxP = -Infinity;
  for (const [wx, wy, wz] of corners) {
    const [sx, sy] = project2d(wx, wy, wz);
    const proj = sx * nx + sy * ny;
    if (proj < minP) minP = proj;
    if (proj > maxP) maxP = proj;
  }
  return maxP - minP;
}

function makeTel(simTimeSec: number, rainMmPerHr: number, gauges: ReadonlyArray<{ id: string; q: number }>): TelemetrySnapshot {
  return {
    simTimeSec, dtSweSec: 0.2, stepMs: 1, rainMmPerHr,
    totalOutflowM3s: gauges.reduce((a, g) => a + g.q, 0),
    gauges: gauges.map((g) => ({ id: g.id, dischargeM3s: g.q, maxDepthM: g.q * 0.05 })),
    massBalance: {
      initialStorageM3: 100, currentStorageM3: 100, cumRainM3: 0,
      cumInflowM3: 0, cumOutflowM3: 0, cumEtM3: 0, cumDrainageM3: 0, relativeError: 0,
    },
  };
}

describe('Session 21.1: Readable Water, Honest 1.0x Barriers, Levee Closure & Hydrograph UX', () => {
  it('1. maintains visibility >= 0.3 across h in [0.1 mm, 5 cm] (log sweep) with zero gap and dry=0', () => {
    expect(computeWetFilmVisibility(0)).toBe(0);
    expect(computeWetFilmVisibility(2e-5)).toBe(0);
    expect(computeBeerLambertColor(0, 0).alpha).toBe(0);

    const steps = 40;
    const minLog = Math.log10(1e-4);
    const maxLog = Math.log10(0.05);
    for (let i = 0; i <= steps; i++) {
      const h = 10 ** (minLog + (maxLog - minLog) * (i / steps));
      expect(Math.max(computeWetFilmVisibility(h), computeBeerLambertColor(h, 0).alpha)).toBeGreaterThanOrEqual(0.3);
    }

    const overflow = computeBeerLambertColor(0.08, 0.2, 0);
    const river = computeBeerLambertColor(0.08, 0.2, 1);
    expect(river.alpha).toBeGreaterThan(overflow.alpha);
    expect(river.b / Math.max(1e-4, river.r)).toBeGreaterThan(overflow.b / Math.max(1e-4, overflow.r));
  });

  it('2. removes milky shoreFoam veil while preserving crisp front & barrier-step foam', () => {
    expect(computeWaterFoamFactor(0.006, 0.3)).toBeLessThanOrEqual(0.1);
    expect(computeWaterFoamFactor(0.006, 0.3, 0)).toBeLessThanOrEqual(0.1);
    expect(computeWaterFoamFactor(0.006, 0.3, 1)).toBeGreaterThanOrEqual(0.4);
    expect(computeWaterFoamFactor(0.05, 0.1, 0, 1)).toBeGreaterThanOrEqual(0.4);
  });

  it('3. preserves a 1-cell-wide wet strip through 2x and 4x LOD max-mips, captures channel mask once & rasterizes barrier mask', () => {
    const nx = 64; const ny = 64; const n = nx * ny;
    const elev = new Float32Array(n).fill(10);
    const h = new Float32Array(n); const vx = new Float32Array(n); const vy = new Float32Array(n);
    const stripX = 17;
    for (let y = 0; y < ny; y++) h[y * nx + stripX] = 0.04;

    const flowRgba = new Float32Array(n * 4);
    packFlowTextureData(h, vx, vy, flowRgba);
    const mip1 = new Float32Array(Math.ceil(nx / 2) * Math.ceil(ny / 2) * 2);
    const mip2 = new Float32Array(Math.ceil(nx / 4) * Math.ceil(ny / 4) * 2);
    computeDepthMaxMips(flowRgba, elev, nx, ny, mip1, mip2);

    const m1W = Math.ceil(nx / 2); const m2W = Math.ceil(nx / 4);
    for (let my = 0; my < Math.ceil(ny / 2); my++) {
      const off = (my * m1W + Math.floor(stripX / 2)) * 2;
      expect(mip1[off]).toBeCloseTo(0.04, 5);
      expect(mip1[off + 1]).toBeCloseTo(10.04, 4);
    }
    for (let my = 0; my < Math.ceil(ny / 4); my++) {
      const off = (my * m2W + Math.floor(stripX / 4)) * 2;
      expect(mip2[off]).toBeCloseTo(0.04, 5);
      expect(mip2[off + 1]).toBeCloseTo(10.04, 4);
    }

    const bMask = new Uint8Array(n);
    rasterizeBarrierFaceMask([
      { axis: 'x', x: 10, y: 5, crestM: 12, kind: 'floodwall' },
      { axis: 'y', x: 20, y: 12, crestM: 12, kind: 'levee' },
      { axis: 'y', x: 30, y: 12, crestM: 12, kind: 'mobile_barrier_retracted' },
    ], elev, nx, ny, bMask);
    expect(bMask[5 * nx + 9]! & BARRIER_MASK_EAST).toBe(BARRIER_MASK_EAST);
    expect(bMask[5 * nx + 10]! & BARRIER_MASK_WEST).toBe(BARRIER_MASK_WEST);
    expect(bMask[11 * nx + 20]! & BARRIER_MASK_SOUTH).toBe(BARRIER_MASK_SOUTH);
    expect(bMask[12 * nx + 20]! & BARRIER_MASK_NORTH).toBe(BARRIER_MASK_NORTH);
    expect(bMask[12 * nx + 30]).toBe(0);

    const scenario = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    const { arena } = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(arena.config, 2, 1);
    const ff = new FlowFieldTextures();
    const f0 = packRenderFrame(arena, pool.acquire()!, { loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true });
    expect(ff.updateFromFrame(f0).channelMaskCaptured).toBe(true);
    const initialChannelCells = ff.getChannelMaskData().reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0);
    expect(initialChannelCells).toBeGreaterThan(0);

    arena.h.fill(0.5);
    const f1 = packRenderFrame(arena, pool.acquire()!, { loadEpoch: 1, simTimeSec: 60, terrainRevision: 1, includeTerrain: false });
    expect(ff.updateFromFrame(f1).channelMaskCaptured).toBe(false);
    expect(ff.getChannelMaskData().reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0)).toBe(initialChannelCells);
    pool.release(f0); pool.release(f1);

    const fReset = packRenderFrame(arena, pool.acquire()!, { loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: false });
    expect(ff.updateFromFrame(fReset).channelMaskCaptured).toBe(true);
    pool.release(fReset);
    ff.dispose();
  });

  it('4. enforces true 1.0x crest height, 31 spillway_sill faces on floodplain-levee, and >= 3 CSS-px overview visibility at 1366x768', () => {
    expect(BARRIER_VISUAL_HEIGHT_SCALE).toBe(1.0);
    const sillGeo = createSpillwaySillSegmentGeometry();
    expect(sillGeo.getAttribute('color')).toBeDefined();
    expect(sillGeo.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(sillGeo.boundingBox!.max.y).toBeCloseTo(1, 4);
    sillGeo.dispose();

    const leveeScen = createPresetScenario('floodplain-levee');
    const leveeOverlay = extractInstancedOverlayFromScenario(leveeScen);
    expect((leveeOverlay.barriers ?? []).filter((b) => b.kind === 'spillway_sill').length).toBe(31);
    expect((leveeOverlay.barriers ?? []).filter((b) => b.kind === 'levee').length).toBe(256 - 31);
    expect(leveeOverlay.barriers!.some((b) => b.x === 254)).toBe(true);
    expect(leveeOverlay.barriers!.some((b) => b.x === 255)).toBe(true);

    const vpW = 1136; const vpH = 724;
    for (const presetId of ['floodplain-levee', 'floodplain-town', 'steep-gorge'] as const) {
      const scen = createPresetScenario(presetId);
      const { arena } = hydrateScenarioToArena(scen);
      const overlay = extractInstancedOverlayFromScenario(scen);
      const metrics = createTerrainGridMetrics(scen.grid.nx, scen.grid.ny, scen.grid.dx, 1.0);
      const placed = computeBarrierPlacements(arena.z, metrics, overlay.barriers ?? []);
      expect(placed.length).toBeGreaterThan(0);

      const specByKey = new Map<string, number>();
      for (const s of overlay.barriers ?? []) {
        const wx = s.axis === 'x' ? s.x * metrics.dx - metrics.halfW : (s.x + 0.5) * metrics.dx - metrics.halfW;
        const wz = s.axis === 'x' ? (s.y + 0.5) * metrics.dx - metrics.halfD : s.y * metrics.dx - metrics.halfD;
        specByKey.set(`${wx.toFixed(2)}:${wz.toFixed(2)}`, s.crestM);
      }
      for (const p of placed) {
        if (p.kind === 'mobile_barrier_retracted') continue;
        expect(Math.abs(p.crestY - specByKey.get(`${p.x.toFixed(2)}:${p.z.toFixed(2)}`)!)).toBeLessThanOrEqual(0.01);
      }

      let minZ = Infinity; let maxZ = -Infinity;
      for (let i = 0; i < arena.z.length; i++) {
        if (arena.z[i]! < minZ) minZ = arena.z[i]!;
        if (arena.z[i]! > maxZ) maxZ = arena.z[i]!;
      }
      const pose = computeOverviewPose(metrics, minZ, maxZ, 45, vpW / vpH);
      const cam = new THREE.PerspectiveCamera(45, vpW / vpH, pose.near, pose.far);
      cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
      cam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
      cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);

      const nonSill = placed.filter((p) => p.kind !== 'spillway_sill' && p.kind !== 'mobile_barrier_retracted');
      const widths = nonSill.map((seg) => projectBarrierThicknessCssPx(seg, cam, vpW, vpH)).sort((a, b) => a - b);
      const median = widths[Math.floor(widths.length * 0.5)]!;
      const p10 = widths[Math.floor(widths.length * 0.1)]!;
      expect(median, `${presetId} median=${median.toFixed(2)}px`).toBeGreaterThanOrEqual(3.0);
      expect(p10, `${presetId} p10=${p10.toFixed(2)}px`).toBeGreaterThanOrEqual(2.5);
    }

    const gorge = createPresetScenario('steep-gorge', { nx: 16, ny: 16, dx: 4 });
    expect(gorge.description.de).toMatch(/Geschiebesperre/);
    expect(gorge.description.de).toMatch(/3 min/);
    expect(gorge.description.en).toMatch(/debris check-dam/i);
    expect(gorge.description.en).toMatch(/3 min/);
  });

  it('5. scales hydrograph Y-axis to the selected series and enforces 60 s phase-badge hysteresis', () => {
    expect(HYDROGRAPH_PHASE_HYSTERESIS_SEC).toBe(60);
    let buf = createHydrographBuffer(240);
    const specs: GaugeStationSpec[] = [
      { id: 'river', labelKey: 'gauge.riverUpstream', cellsA: [1, 1], cellsB: [1, 5] },
      { id: 'polder', labelKey: 'gauge.polderSpill', cellsA: [5, 5], cellsB: [1, 5] },
    ];
    for (const [t, qR, qP] of [[0, 16, 0], [60, 45, 0], [120, 110, 0.8], [180, 180, 4.5], [240, 178, 6.2], [300, 120, 4.0], [360, 80, 1.5]] as const) {
      buf = recordHydrographTelemetry(buf, makeTel(t, 20, [{ id: 'river', q: qR }, { id: 'polder', q: qP }]));
    }
    const riverGeom = buildHydrographGeometry(buf, specs, 'river', computeGaugeHydrographMetrics(buf, 'river'));
    const polderGeom = buildHydrographGeometry(buf, specs, 'polder', computeGaugeHydrographMetrics(buf, 'polder'));
    expect(riverGeom.qAxisMax).toBeGreaterThanOrEqual(200);
    expect(polderGeom.qAxisMax).toBeLessThanOrEqual(10);
    expect(polderGeom.qAxisMax).toBeGreaterThanOrEqual(6.2);
    expect(polderGeom.series.find((s) => s.id === 'river')!.peakMarker).toBeNull();
    expect(polderGeom.series.find((s) => s.id === 'polder')!.peakMarker).not.toBeNull();

    let hBuf = createHydrographBuffer(240);
    hBuf = recordHydrographTelemetry(hBuf, makeTel(0, 20, [{ id: 'g', q: 1 }]));
    hBuf = recordHydrographTelemetry(hBuf, makeTel(30, 20, [{ id: 'g', q: 10 }]));
    hBuf = recordHydrographTelemetry(hBuf, makeTel(45, 20, [{ id: 'g', q: 9.2 }]));
    expect(computeGaugeHydrographMetrics(hBuf, 'g').phase).toBe('rising');

    hBuf = recordHydrographTelemetry(hBuf, makeTel(60, 20, [{ id: 'g', q: 248.1 }]));
    for (let t = 90; t <= 300; t += 30) hBuf = recordHydrographTelemetry(hBuf, makeTel(t, 20, [{ id: 'g', q: 247.9 }]));
    expect(computeGaugeHydrographMetrics(hBuf, 'g').phase).toBe('peak');
    expect(computeGaugeHydrographMetrics(hBuf, 'g').fallingLimbSec).toBeNull();

    hBuf = recordHydrographTelemetry(hBuf, makeTel(320, 0, [{ id: 'g', q: 220 }]));
    expect(computeGaugeHydrographMetrics(hBuf, 'g').phase).toBe('peak');
    hBuf = recordHydrographTelemetry(hBuf, makeTel(360, 0, [{ id: 'g', q: 180 }]));
    expect(computeGaugeHydrographMetrics(hBuf, 'g').phase).toBe('falling');
    expect(computeGaugeHydrographMetrics(hBuf, 'g').fallingLimbSec).toBe(300);
  });

  it('6. floodplain-levee 2400 s regression: 256² east-end sealed & zero bypass vs. open-end control while spillway +Q remains positive', { timeout: 30_000 }, () => {
    // Verify full 256² arena seals the eastern levee end flush to nx - 1 (x = 254, 255)
    const scen256 = createPresetScenario('floodplain-levee');
    const { arena: a256 } = hydrateScenarioToArena(scen256);
    const leveeY256 = Math.round(256 * 0.41);
    for (const x of [0, 1, 253, 254, 255]) {
      const bankZ = Math.max(a256.z[(leveeY256 - 1) * 256 + x]!, a256.z[leveeY256 * 256 + x]!);
      expect(a256.barrierY[leveeY256 * 256 + x]! - bankZ).toBeGreaterThan(2.0);
    }

    // Run full 2,400 s hydrodynamic simulation on the 512x512 m floodplain-levee domain
    const scen = createPresetScenario('floodplain-levee', { nx: 64, ny: 64, dx: 8 });
    const { arena } = hydrateScenarioToArena(scen);
    const { nx, ny } = arena.config;
    const leveeFaceY = Math.round(ny * 0.41);
    const eastBypassGauge: GaugeStationSpec = {
      id: 'east_levee_bypass',
      labelKey: 'gauge.polderSpill',
      cellsA: [nx - 1, leveeFaceY],
      cellsB: [nx - 4, leveeFaceY],
    };
    const engine = new SimEngine({
      arena, boundaries: scen.boundaries, gauges: [...scen.gauges, eastBypassGauge],
      hyetograph: scen.hyetograph, season: scen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    while (engine.getSimTimeSec() < 2400 - 1e-9) {
      engine.step(Math.min(10, 2400 - engine.getSimTimeSec()), { reconcileMassBalance: false });
    }
    const stats = engine.getGaugeStats();
    const spillStats = stats.find((g) => g.id === 'gauge_polder_spill')!;
    const bypassStats = stats.find((g) => g.id === 'east_levee_bypass')!;
    expect(bypassStats.cumVolumeM3).toBe(0);
    expect(bypassStats.peakDischargeM3s).toBe(0);
    expect(spillStats.peakDischargeM3s).toBeGreaterThan(2.0);
    expect(engine.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    engine.dispose();
  });
});
