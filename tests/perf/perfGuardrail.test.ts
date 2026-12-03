import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import {
  DOUBLE_BUFFER_SLOTS,
  FrameBufferPool,
  packRenderFrame,
} from '../../src/worker/framePacker';

const MAX_MEAN_STEP_MS = 250;
const MAX_MEAN_EMIT_MS = 40;
const MAX_STEADY_HEAP_GROWTH_BYTES = 64 * 1024 * 1024;
const MIN_WET_REALTIME_FACTOR = 8; // Conservative CI floor (reference ARM64 laptop reaches ~25-40x)
const MIN_DRY_FF_REALTIME_FACTOR = 60;

describe('256x256 Performance & Memory Guardrails (Pi 5 / CI)', () => {
  it('keeps 256x256 step time, telemetry+frame emit time, and steady-state heap growth within budget', () => {
    const scenario = buildPi5ValleyScenario({ nx: 256, ny: 256, dx: 2 });
    const { arena } = hydrateScenarioToArena(scenario);
    const engine = new SimEngine({
      arena,
      boundaries: scenario.boundaries,
      gauges: scenario.gauges,
      hyetograph: scenario.hyetograph,
      season: scenario.season,
      backend: new CpuTsBackend(),
      syncVegetationOnInit: false,
    });
    const pool = new FrameBufferPool(arena.config, DOUBLE_BUFFER_SLOTS, 1);

    // JIT warm-up (initial terrain/stratigraphy frame + 3 coupled steps)
    const warmSlot = pool.acquire()!;
    const warmFrame = packRenderFrame(arena, warmSlot, {
      loadEpoch: 1,
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });
    expect(pool.release(warmFrame)).toBe(true);
    for (let i = 0; i < 3; i++) engine.step(0.5, { reconcileMassBalance: false });

    // Measure 20 coupled 256x256 physics steps (without per-step full-grid reconciliation, matching Worker loop)
    const stepCount = 20;
    const tStepStart = performance.now();
    let simElapsedSec = 0;
    for (let i = 0; i < stepCount; i++) {
      simElapsedSec += engine.step(0.5, { reconcileMassBalance: false }).dtUsedSec;
    }
    const stepWallMs = performance.now() - tStepStart;
    const meanStepMs = stepWallMs / stepCount;
    const achievedWetRtf = simElapsedSec / Math.max(1e-6, stepWallMs / 1000);

    // Measure 30 steady-state getTelemetry + packRenderFrame + release ping-pong cycles
    const emitCount = 30;
    const heapBefore = process.memoryUsage().heapUsed;
    const tEmitStart = performance.now();
    let lastError = 1;
    for (let i = 0; i < emitCount; i++) {
      const telemetry = engine.getTelemetry(meanStepMs);
      lastError = telemetry.massBalance.relativeError;
      const slot = pool.acquire();
      expect(slot).not.toBeNull();
      const frame = packRenderFrame(arena, slot!, {
        loadEpoch: 1,
        simTimeSec: engine.getSimTimeSec(),
        terrainRevision: 1,
        includeTerrain: false,
      });
      expect(frame.elevation).toBeUndefined();
      expect(frame.edgeLayerDepthM).toBeUndefined();
      expect(pool.release(frame)).toBe(true);
    }
    const meanEmitMs = (performance.now() - tEmitStart) / emitCount;
    const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;

    const stats = pool.getStats();
    expect(stats.availableCount).toBe(DOUBLE_BUFFER_SLOTS);
    expect(stats.inFlightCount).toBe(0);
    expect(stats.totalAcquired).toBe(emitCount + 1);
    expect(stats.totalReleased).toBe(emitCount + 1);

    expect(lastError).toBeLessThan(1e-6);
    expect(meanStepMs).toBeLessThan(MAX_MEAN_STEP_MS);
    expect(achievedWetRtf).toBeGreaterThanOrEqual(MIN_WET_REALTIME_FACTOR);
    expect(meanEmitMs).toBeLessThan(MAX_MEAN_EMIT_MS);
    expect(heapDeltaBytes).toBeLessThan(MAX_STEADY_HEAP_GROWTH_BYTES);

    engine.dispose();
  });

  it('achieves >= 60x realtime factor during dry 256x256 fast-forward prelude (P0-1 guardrail)', () => {
    const scenario = buildPi5ValleyScenario({ nx: 256, ny: 256, dx: 2 });
    const dryScenario = {
      ...scenario,
      boundaries: [],
      hyetograph: { segments: [{ durationSec: 3600, intensityMmPerHr: 0, tempC: 18 }] },
      waterTableInit: { enabled: true, depthBelowSurfaceM: 5.0, seedRiverDepthM: 0 },
      rasters: { ...scenario.rasters, initialDepthB64: undefined },
    };
    const { arena } = hydrateScenarioToArena(dryScenario);
    const engine = new SimEngine({
      arena,
      boundaries: [],
      gauges: dryScenario.gauges,
      hyetograph: dryScenario.hyetograph,
      season: dryScenario.season,
      backend: new CpuTsBackend(),
      syncVegetationOnInit: false,
    });
    const t0 = performance.now();
    let simSec = 0;
    for (let i = 0; i < 6; i++) {
      simSec += engine.step(300, { reconcileMassBalance: false }).dtUsedSec;
    }
    const wallSec = Math.max(1e-6, (performance.now() - t0) / 1000);
    expect(simSec).toBeGreaterThanOrEqual(1800 - 1e-6);
    expect(simSec / wallSec).toBeGreaterThanOrEqual(MIN_DRY_FF_REALTIME_FACTOR);
    expect(engine.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    engine.dispose();
  });
});
