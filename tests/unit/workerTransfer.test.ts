import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import {
  FrameBufferPool,
  collectFrameTransferables,
  getEdgeCurtainDimensions,
  packRenderFrame,
} from '../../src/worker/framePacker';
import { type RenderFrameTransfer, type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

/**
 * In-process Worker transport using real `structuredClone(..., { transfer })`.
 * Detaches transferred ArrayBuffers on the sender side identically to browser `postMessage`.
 */
function createTransferHarness(): {
  client: SimWorkerClient;
  runtime: SimWorkerRuntime;
  events: WorkerEvent[];
  lastWorkerToMainTransferCounts: number[];
  lastMainToWorkerTransferCounts: number[];
} {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const events: WorkerEvent[] = [];
  const lastWorkerToMainTransferCounts: number[] = [];
  const lastMainToWorkerTransferCounts: number[] = [];

  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      lastWorkerToMainTransferCounts.push(transfer.length);
      const delivered = structuredClone(event, { transfer });
      // Verify every transferred ArrayBuffer is detached on the Worker sender side
      if (event.type === 'FRAME') {
        expect(event.frame.waterDepth.buffer.byteLength).toBe(0);
        expect(event.frame.velX.buffer.byteLength).toBe(0);
        expect(event.frame.velY.buffer.byteLength).toBe(0);
        expect(event.frame.surfaceMoisture.buffer.byteLength).toBe(0);
        expect(event.frame.edgeCurtainRgba.buffer.byteLength).toBe(0);
        if (event.frame.elevation) expect(event.frame.elevation.buffer.byteLength).toBe(0);
        if (event.frame.landuse) expect(event.frame.landuse.buffer.byteLength).toBe(0);
      }
      events.push(delivered);
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const l of listeners) l(msgEv);
    },
  });

  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      lastMainToWorkerTransferCounts.push(xfer.length);
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };

  const client = new SimWorkerClient(port);
  return { client, runtime, events, lastWorkerToMainTransferCounts, lastMainToWorkerTransferCounts };
}

describe('FrameBufferPool & framePacker', () => {
  it('packs depth, desingularized velocity, surface moisture, and 4-edge RGBA curtain accurately', () => {
    const config = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 });
    const arena = createSimStateArena(config);
    applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    arena.h[0] = 0.5;
    arena.qx[0] = 1.0; // u = 2.0 m/s
    arena.qy[0] = -0.25; // v = -0.5 m/s
    arena.layerTheta[0] = arena.layerPorosity[0]!; // 100% saturated topsoil at cell (0,0)

    const pool = new FrameBufferPool(config);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(arena, slot, { simTimeSec: 12.5, terrainRevision: 3, includeTerrain: true });

    expect(frame.waterDepth[0]).toBeCloseTo(0.5, 6);
    expect(frame.velX[0]).toBeCloseTo(2.0, 6);
    expect(frame.velY[0]).toBeCloseTo(-0.5, 6);
    expect(frame.velX[1]).toBe(0);
    expect(frame.surfaceMoisture[0]).toBeCloseTo(1.0, 6);
    expect(frame.elevation?.length).toBe(256);
    expect(frame.landuse?.length).toBe(256);

    const dims = getEdgeCurtainDimensions(config);
    expect(frame.edgeCurtainCols).toBe(dims.cols);
    expect(frame.edgeCurtainRows).toBe(6);
    // North edge col 0, layer 0 corresponds to cell (0,0) which is 100% saturated -> alpha = 255
    expect(frame.edgeCurtainRgba[3]).toBe(255);
    // Cell (1,0) is at field capacity (< 100% saturated) -> alpha < 255
    expect(frame.edgeCurtainRgba[7]!).toBeLessThan(255);

    const xfer = collectFrameTransferables(frame);
    expect(xfer.length).toBe(7); // 5 reusable + elevation + landuse
  });

  it('rejects detached/duplicate buffer returns and safely drops stale-grid buffers', () => {
    const cfg16 = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 });
    const cfg32 = createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 6 });
    const pool = new FrameBufferPool(cfg16);
    const arena16 = createSimStateArena(cfg16);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(arena16, slot, { simTimeSec: 0, terrainRevision: 1, includeTerrain: false });

    // Stale grid return drops cleanly without error
    const pool32 = new FrameBufferPool(cfg32);
    expect(pool32.release(frame)).toBe(false);
    expect(pool32.getStats().droppedStaleCount).toBe(1);

    // Valid return succeeds; returning same buffer twice throws duplicate error
    expect(pool.release(frame)).toBe(true);
    expect(() => pool.release(frame)).toThrow(RangeError);

    // Detached return throws RangeError
    const slot2 = pool.acquire()!;
    const frame2 = packRenderFrame(arena16, slot2, { simTimeSec: 1, terrainRevision: 1, includeTerrain: false });
    structuredClone(frame2, { transfer: collectFrameTransferables(frame2) });
    expect(() => pool.release(frame2)).toThrow(RangeError);
  });
});

describe('Zero-Copy Transferable Ping-Pong Worker Cycle', () => {
  it('enforces double-buffer ownership swap, detachment, backpressure, and terrainRevision gating', () => {
    const { client, runtime, events } = createTransferHarness();
    const scenario = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    const receivedFrames: RenderFrameTransfer[] = [];

    client.onEvent((ev) => {
      if (ev.type === 'FRAME') receivedFrames.push(ev.frame);
    });

    // 1. Load scenario -> SCENARIO_LOADED + initial FRAME (with elevation & landuse)
    client.loadScenario(scenario);
    expect(events[0]?.type).toBe('SCENARIO_LOADED');
    expect(receivedFrames.length).toBe(1);
    const frame0 = receivedFrames[0]!;
    expect(frame0.terrainRevision).toBe(1);
    expect(frame0.elevation?.length).toBe(32 * 32);
    expect(frame0.landuse?.length).toBe(32 * 32);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 1, inFlightCount: 1, totalAcquired: 1, totalReleased: 0 });

    // 2. Step while frame0 is still on Main Thread -> uses 2nd ping-pong slot, omits elevation/landuse
    client.stepOnce(1.0);
    expect(receivedFrames.length).toBe(2);
    const frame1 = receivedFrames[1]!;
    expect(frame1.elevation).toBeUndefined();
    expect(frame1.landuse).toBeUndefined();
    expect(frame1.simTimeSec).toBeGreaterThan(0);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 0, inFlightCount: 2, totalAcquired: 2, totalReleased: 0 });

    // 3. Step while BOTH slots are in-flight -> backpressure emits TELEMETRY (no 3rd allocation!)
    const prevEventCount = events.length;
    client.stepOnce(1.0);
    expect(receivedFrames.length).toBe(2);
    expect(events[prevEventCount]?.type).toBe('TELEMETRY');

    // 4. Main Thread returns frame0 -> Main Thread's ArrayBuffers MUST detach, Worker regains slot!
    client.returnFrameBuffer(frame0);
    expect(frame0.waterDepth.buffer.byteLength).toBe(0);
    expect(frame0.velX.buffer.byteLength).toBe(0);
    expect(frame0.velY.buffer.byteLength).toBe(0);
    expect(frame0.surfaceMoisture.buffer.byteLength).toBe(0);
    expect(frame0.edgeCurtainRgba.buffer.byteLength).toBe(0);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 1, inFlightCount: 1, totalAcquired: 2, totalReleased: 1 });

    // 5. Return frame1 as well, then execute 8 sustained ping-pong step-and-return cycles
    client.returnFrameBuffer(frame1);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 2, inFlightCount: 0 });

    for (let i = 0; i < 8; i++) {
      client.stepOnce(1.0);
      const latest = receivedFrames[receivedFrames.length - 1]!;
      expect(latest.waterDepth.buffer.byteLength).toBe(32 * 32 * 4);
      expect(latest.elevation).toBeUndefined();
      client.returnFrameBuffer(latest);
      expect(latest.waterDepth.buffer.byteLength).toBe(0);
    }

    const stats = runtime.getPoolStats()!;
    expect(stats.availableCount).toBe(2);
    expect(stats.inFlightCount).toBe(0);
    expect(stats.totalAcquired).toBe(10);
    expect(stats.totalReleased).toBe(10);

    // 6. Editor brush increments terrainRevision and re-sends elevation + landuse ONCE
    client.applyBrush({ kind: 'raise_lower', centerX: 16, centerY: 16, radiusCells: 3, deltaM: 2.5 });
    const brushFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(brushFrame.terrainRevision).toBe(2);
    expect(brushFrame.elevation?.length).toBe(32 * 32);
    expect(brushFrame.landuse?.length).toBe(32 * 32);
    client.returnFrameBuffer(brushFrame);

    client.applyBrush({
      kind: 'paint_landuse',
      centerX: 10,
      centerY: 10,
      radiusCells: 2,
      landuseId: VEG_TYPES.URBAN,
      vegType: VEG_TYPES.URBAN,
      vegAgeYears: 0,
    });
    const landuseFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(landuseFrame.terrainRevision).toBe(3);
    expect(landuseFrame.landuse?.[10 * 32 + 10]).toBe(VEG_TYPES.URBAN);
    client.returnFrameBuffer(landuseFrame);

    // Steady-state step after brush omits elevation/landuse again
    client.stepOnce(1.0);
    const steadyFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(steadyFrame.terrainRevision).toBe(3);
    expect(steadyFrame.elevation).toBeUndefined();
    expect(steadyFrame.landuse).toBeUndefined();
    client.returnFrameBuffer(steadyFrame);

    // 7. Run state, reset & error isolation
    client.setRunState(true, 4);
    expect(runtime.isRunning()).toBe(true);
    runtime.tick();
    client.setRunState(false, 4);
    expect(runtime.isRunning()).toBe(false);

    const lastTelemetryEvent = [...events].reverse().find((e) => e.type === 'FRAME' || e.type === 'TELEMETRY');
    expect(lastTelemetryEvent && 'telemetry' in lastTelemetryEvent ? lastTelemetryEvent.telemetry.massBalance.relativeError : 1).toBeLessThan(1e-6);

    client.dispose();
  });

  it('isolates command errors into ERROR events without crashing the runtime', () => {
    const { client, events } = createTransferHarness();
    client.stepOnce();
    expect(events[0]?.type).toBe('ERROR');
    if (events[0]?.type === 'ERROR') {
      expect(events[0].commandType).toBe('STEP_ONCE');
    }
    client.dispose();
  });
});
