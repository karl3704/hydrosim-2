import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../src/i18n/i18n';
import { deCore } from '../../src/i18n/deCore';
import { enCore } from '../../src/i18n/enCore';
import {
  buildCopernicusTileUrl,
  COPERNICUS_GLO30_BASE_URL,
  fetchOnlineDem,
  listCopernicusTiles,
  type FetchLike,
  type GeoBbox,
} from '../../src/io/openData/demFetcher';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { createAchievedSpeedTracker } from '../../src/ui/simControllerState';
import { formatAchievedSpeed, resolveSpeedPace } from '../../src/ui/speedPace';
import { PaceMeter, PACE_WINDOW_MS } from '../../src/worker/paceMeter';
import { type WorkerEvent } from '../../src/worker/protocol';
import {
  FRAME_EMIT_INTERVAL_MS,
  LIMITED_FRAME_EMIT_INTERVAL_MS,
  maxSimDebtSec,
  WorkerStepLoop,
  type TimerHandle,
} from '../../src/worker/stepLoop';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';
import { buildRangeFetchMock, buildSyntheticCogTile } from './openDataTestHelpers';

const noTimer = { setIntervalFn: () => 0 as unknown as TimerHandle, clearIntervalFn: () => undefined };

describe('Session 24.2 (a): Copernicus GLO-30 via the CORS-enabled OpenTopography mirror', () => {
  it('targets the key-less mirror, never the CORS-less AWS bucket', () => {
    const [ref] = listCopernicusTiles({ west: 11.39, south: 47.25, east: 11.42, north: 47.27 });
    expect(buildCopernicusTileUrl(ref!)).toBe(
      'https://opentopography.s3.sdsc.edu/raster/COP30/COP30_hh/Copernicus_DSM_10_N47_00_E011_00_DEM.tif',
    );
    expect(COPERNICUS_GLO30_BASE_URL).not.toMatch(/copernicus-dem-30m/);
  });

  it('calls fetch as a plain function (window.fetch throws "Illegal invocation" when bound to another object)', async () => {
    const bbox: GeoBbox = { west: 6.90, south: 50.50, east: 6.95, north: 50.54 };
    const [ref] = listCopernicusTiles(bbox);
    const inner = buildRangeFetchMock(new Map([[buildCopernicusTileUrl(ref!), buildSyntheticCogTile(6, 50, 100, 100)]]), []);
    let calls = 0;
    // Mirrors the browser: fetch must not be invoked with a foreign `this`.
    const strictFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch': Illegal invocation");
      calls++;
      return inner(input, init);
    } as FetchLike;
    const res = await fetchOnlineDem({ source: 'copernicus-glo30', bbox, fetchFn: strictFetch });
    expect(calls).toBeGreaterThan(0);
    expect(res.dem.sourceFormat).toBe('copernicus-glo30');
    expect(res.summary.maxElevationM).toBeGreaterThan(res.summary.minElevationM);
  });
});

describe('Session 24.2 (b): honest real-time pacing', () => {
  it('PaceMeter flags compute limits only when the Worker is saturated and clearly short of the target', () => {
    const meter = new PaceMeter();
    meter.reset(0, 60);
    let now = 0;
    for (let i = 0; i < 3; i++) { now += PACE_WINDOW_MS; meter.record(now, 14, PACE_WINDOW_MS * 0.99); }
    const limited = meter.snapshot();
    expect(limited.computeLimited).toBe(true);
    expect(limited.achievedSpeed).toBeCloseTo(14, 5);
    expect(limited.busyFraction).toBeCloseTo(0.99, 5);

    // Worker gets headroom again (e.g. dry phase) -> flag clears.
    for (let i = 0; i < 6; i++) { now += PACE_WINDOW_MS; meter.record(now, 60, PACE_WINDOW_MS * 0.3); }
    expect(meter.snapshot().computeLimited).toBe(false);

    // Slow but idle (e.g. sim waiting) is never blamed on compute.
    meter.reset(now, 900);
    for (let i = 0; i < 3; i++) { now += PACE_WINDOW_MS; meter.record(now, 10, PACE_WINDOW_MS * 0.2); }
    expect(meter.snapshot().computeLimited).toBe(false);
  });

  it('WorkerStepLoop batches several steps per frame and drops to ~20 Hz frames when compute-limited', () => {
    let clock = 0;
    let emits = 0;
    const loop = new WorkerStepLoop({
      nowMs: () => clock,
      canStep: () => true,
      stepPhysics: () => { clock += 12; return 0.2; }, // 12 ms per 0.2 s step -> ~16x max
      emit: () => { emits++; clock += 1; },
      ...noTimer,
    });
    expect(loop.setRunState(true, 60)).toEqual({ running: true, speed: 60 });
    expect(loop.getFrameIntervalMs()).toBe(FRAME_EMIT_INTERVAL_MS);
    for (let i = 0; i < 80; i++) loop.tick();
    const pace = loop.getPace();
    expect(pace.computeLimited).toBe(true);
    expect(pace.achievedSpeed!).toBeGreaterThan(10);
    expect(pace.achievedSpeed!).toBeLessThan(20);
    expect(loop.getFrameIntervalMs()).toBe(LIMITED_FRAME_EMIT_INTERVAL_MS);
    expect(emits).toBe(80); // one frame per tick, each carrying >= 2 physics steps

    // Speed change restarts the measurement; pausing stops the loop.
    loop.setRunState(true, 10);
    expect(loop.getPace().achievedSpeed).toBeNull();
    expect(loop.setRunState(false, 10).running).toBe(false);
  });

  it('bounds the simulated-time backlog so a slow device never catches up in bursts', () => {
    expect(maxSimDebtSec(1)).toBe(0.5);
    expect(maxSimDebtSec(60)).toBe(15);
    expect(maxSimDebtSec(900)).toBe(180);
    expect(maxSimDebtSec(3600)).toBe(180);
  });

  it('runtime attaches pace only while playing and keeps mass error < 1e-6', () => {
    const events: WorkerEvent[] = [];
    const runtime: SimWorkerRuntime = new SimWorkerRuntime({
      postEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'FRAME') runtime.handleCommand({ type: 'RETURN_FRAME_BUFFER', buffers: ev.frame });
      },
      ...noTimer,
    });
    runtime.handleCommand({ type: 'LOAD_SCENARIO', scenario: createPresetScenario('pi5-valley-256', { nx: 64, ny: 64 }) });
    runtime.handleCommand({ type: 'STEP_ONCE' });
    const paused = events.filter((e) => e.type === 'FRAME');
    expect(paused.every((e) => e.type === 'FRAME' && e.pace === undefined)).toBe(true);

    runtime.handleCommand({ type: 'SET_RUN_STATE', running: true, speedMultiplier: 60 });
    for (let i = 0; i < 12; i++) runtime.tick();
    runtime.handleCommand({ type: 'SET_RUN_STATE', running: false, speedMultiplier: 60 });
    const live = events.filter((e) => e.type === 'FRAME' || e.type === 'TELEMETRY').slice(paused.length);
    expect(live.length).toBeGreaterThan(0);
    for (const ev of live) {
      if (ev.type !== 'FRAME' && ev.type !== 'TELEMETRY') continue;
      expect(ev.pace?.targetSpeed).toBe(60);
      expect(ev.telemetry.massBalance.relativeError).toBeLessThan(1e-6);
    }
    runtime.dispose();
  });

  it('UI prefers the Worker pace report and falls back to its own estimate', () => {
    const tracker = createAchievedSpeedTracker();
    const pace = { targetSpeed: 60, achievedSpeed: 13.6, busyFraction: 0.97, computeLimited: true };
    expect(resolveSpeedPace(tracker, pace, 10, 0, true, 60)).toEqual({ achievedSpeedMultiplier: 13.6, speedLimited: true });
    expect(resolveSpeedPace(tracker, pace, 20, 500, false, 60)).toEqual({ achievedSpeedMultiplier: null, speedLimited: false });

    const fallback = createAchievedSpeedTracker();
    resolveSpeedPace(fallback, undefined, 0, 0, true, 60);
    expect(resolveSpeedPace(fallback, undefined, 10, 1000, true, 60)).toEqual({ achievedSpeedMultiplier: 10, speedLimited: true });
    expect(formatAchievedSpeed(13.6)).toBe('14');
    expect(formatAchievedSpeed(8.46)).toBe('8.5');
  });

  it('shows the plain EN/DE hint "running at ~N× (target 60×)" and drops the old cryptic tag keys', () => {
    expect(createTranslator('en')('sim.paceLimited', { value: '14', target: 60 })).toBe('Running at ~14× (target 60×)');
    expect(createTranslator('de')('sim.paceLimited', { value: '14', target: 60 })).toBe('Läuft mit ~14× (Ziel 60×)');
    for (const dict of [enCore, deCore] as Record<string, string>[]) {
      expect(dict['sim.speedActual']).toBeUndefined();
      expect(dict['sim.paceLimitedWhy']?.length ?? 0).toBeGreaterThan(20);
      expect(dict['panel.openData.osmWaiting']).toContain('{seconds}');
    }
  });
});
