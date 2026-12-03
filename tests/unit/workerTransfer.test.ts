import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { SceneManager } from '../../src/renderer/sceneManager';
import { SimController } from '../../src/ui/simController';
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
        const f = event.frame;
        for (const buf of [f.waterDepth, f.velX, f.velY, f.surfaceMoisture, f.snowSwe, f.edgeCurtainRgba]) {
          expect(buf.buffer.byteLength).toBe(0);
        }
        for (const opt of [f.elevation, f.landuse, f.topSoilMaterial, f.channelMask, f.edgeLayerDepthM]) {
          if (opt) expect(opt.buffer.byteLength).toBe(0);
        }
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
      runtime.handleCommand(xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command));
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };
  return { client: new SimWorkerClient(port), runtime, events, lastWorkerToMainTransferCounts, lastMainToWorkerTransferCounts };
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
    arena.snowSwe[0] = 0.14; // 140 mm SWE snowpack

    const pool = new FrameBufferPool(config);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(arena, slot, { simTimeSec: 12.5, terrainRevision: 3, includeTerrain: true });

    expect(frame.waterDepth[0]).toBeCloseTo(0.5, 6);
    expect(frame.velX[0]).toBeCloseTo(2.0, 6);
    expect(frame.velY[0]).toBeCloseTo(-0.5, 6);
    expect(frame.velX[1]).toBe(0);
    expect(frame.surfaceMoisture[0]).toBeCloseTo(1.0, 6);
    expect(frame.snowSwe[0]).toBeCloseTo(0.14, 6);
    expect(frame.snowSwe[1]).toBe(0);
    expect(frame.elevation?.length).toBe(256);
    expect(frame.landuse?.length).toBe(256);
    expect(frame.topSoilMaterial?.length).toBe(256);
    expect(frame.topSoilMaterial?.[0]).toBe(arena.layerMatId[0]);

    const dims = getEdgeCurtainDimensions(config);
    expect(frame.edgeCurtainCols).toBe(dims.cols);
    expect(frame.edgeCurtainRows).toBe(6);
    // North edge col 0, layer 0 corresponds to cell (0,0) which is 100% saturated -> alpha = 255
    expect(frame.edgeCurtainRgba[3]).toBe(255);
    // Cell (1,0) is at field capacity (< 100% saturated) -> alpha < 255
    expect(frame.edgeCurtainRgba[7]!).toBeLessThan(255);

    const xfer = collectFrameTransferables(frame);
    expect(xfer.length).toBe(11); // 6 reusable + elevation + landuse + topSoilMaterial + channelMask + edgeLayerDepthM
    expect(frame.channelMask?.length).toBe(256);
    expect(frame.edgeLayerDepthM?.length).toBe(dims.cols * 6);
  });

  it('rejects detached/duplicate buffer returns and safely drops stale-grid or foreign-epoch buffers', () => {
    const cfg16 = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 });
    const cfg32 = createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 6 });
    const pool = new FrameBufferPool(cfg16, 2, 1);
    const arena16 = createSimStateArena(cfg16);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(arena16, slot, { loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: false });

    // Stale grid return drops cleanly without error
    const pool32 = new FrameBufferPool(cfg32, 2, 1);
    expect(pool32.release(frame)).toBe(false);
    expect(pool32.getStats().droppedStaleCount).toBe(1);

    // Foreign loadEpoch return on same grid drops cleanly without expanding slot pool
    const poolEpoch2 = new FrameBufferPool(cfg16, 2, 2);
    expect(poolEpoch2.release(frame)).toBe(false);
    expect(poolEpoch2.getStats().droppedStaleCount).toBe(1);
    expect(poolEpoch2.getStats().availableCount).toBe(2);

    // Valid return succeeds; returning same buffer twice throws duplicate error
    expect(pool.release(frame)).toBe(true);
    expect(() => pool.release(frame)).toThrow(RangeError);

    // Detached return throws RangeError
    const slot2 = pool.acquire()!;
    const frame2 = packRenderFrame(arena16, slot2, { loadEpoch: 1, simTimeSec: 1, terrainRevision: 1, includeTerrain: false });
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
    expect(frame0.topSoilMaterial?.length).toBe(32 * 32);
    expect(frame0.channelMask?.length).toBe(32 * 32);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 1, inFlightCount: 1, totalAcquired: 1, totalReleased: 0 });

    // 2. Step while frame0 is still on Main Thread -> uses 2nd ping-pong slot, omits one-shot terrain buffers
    client.stepOnce(1.0);
    expect(receivedFrames.length).toBe(2);
    const frame1 = receivedFrames[1]!;
    expect(frame1.elevation).toBeUndefined();
    expect(frame1.landuse).toBeUndefined();
    expect(frame1.topSoilMaterial).toBeUndefined();
    expect(frame1.channelMask).toBeUndefined();
    expect(frame1.simTimeSec).toBeGreaterThan(0);
    expect(runtime.getPoolStats()).toMatchObject({ availableCount: 0, inFlightCount: 2, totalAcquired: 2, totalReleased: 0 });

    // 3. Step while BOTH slots are in-flight -> backpressure emits TELEMETRY (no 3rd allocation!)
    const prevEventCount = events.length;
    client.stepOnce(1.0);
    expect(receivedFrames.length).toBe(2);
    expect(events[prevEventCount]?.type).toBe('TELEMETRY');

    // 4. Main Thread returns frame0 -> Main Thread's ArrayBuffers MUST detach, Worker regains slot!
    client.returnFrameBuffer(frame0);
    for (const buf of [frame0.waterDepth, frame0.velX, frame0.velY, frame0.surfaceMoisture, frame0.snowSwe, frame0.edgeCurtainRgba]) {
      expect(buf.buffer.byteLength).toBe(0);
    }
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
      kind: 'paint_landuse', centerX: 10, centerY: 10, radiusCells: 2,
      landuseId: VEG_TYPES.URBAN, vegType: VEG_TYPES.URBAN, vegAgeYears: 0,
    });
    const landuseFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(landuseFrame.terrainRevision).toBe(3);
    expect(landuseFrame.landuse?.[10 * 32 + 10]).toBe(VEG_TYPES.URBAN);
    client.returnFrameBuffer(landuseFrame);

    client.applyBrush({
      kind: 'paint_soil', centerX: 0, centerY: 0, radiusCells: 2,
      layers: DEFAULT_SOIL_PROFILES.clayHillslope!.layers,
    });
    const soilFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(soilFrame.terrainRevision).toBe(4);
    expect(soilFrame.topSoilMaterial?.[0]).toBe(DEFAULT_SOIL_PROFILES.clayHillslope!.layers[0]!.materialId);
    expect(soilFrame.edgeLayerDepthM?.length).toBe(2 * (32 + 32) * 6);
    client.returnFrameBuffer(soilFrame);

    // Steady-state step after brush omits elevation/landuse/topSoilMaterial/edgeLayerDepthM again
    client.stepOnce(1.0);
    const steadyFrame = receivedFrames[receivedFrames.length - 1]!;
    expect(steadyFrame.terrainRevision).toBe(4);
    expect(steadyFrame.elevation).toBeUndefined();
    expect(steadyFrame.landuse).toBeUndefined();
    expect(steadyFrame.topSoilMaterial).toBeUndefined();
    expect(steadyFrame.edgeLayerDepthM).toBeUndefined();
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

  it('discards stale in-flight frames across async Reset without growing the FrameBufferPool beyond 2 slots', () => {
    const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
    const mainToWorkerQueue: WorkerCommand[] = [];
    const workerToMainQueue: WorkerEvent[] = [];

    const runtime = new SimWorkerRuntime({
      postEvent: (event, transfer) => {
        const delivered = structuredClone(event, { transfer });
        workerToMainQueue.push(delivered);
      },
    });
    const port: WorkerPortLike = {
      postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
        const xfer = transfer ?? [];
        const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
        mainToWorkerQueue.push(delivered);
      },
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
      terminate: () => runtime.dispose(),
    };

    const flushWorker = (): void => {
      while (mainToWorkerQueue.length > 0) runtime.handleCommand(mainToWorkerQueue.shift()!);
    };
    const flushMain = (): void => {
      while (workerToMainQueue.length > 0) {
        const ev = workerToMainQueue.shift()!;
        for (const l of listeners) l({ data: ev } as MessageEvent<WorkerEvent>);
      }
    };
    const flushAll = (): void => {
      while (mainToWorkerQueue.length > 0 || workerToMainQueue.length > 0) {
        flushWorker();
        flushMain();
      }
    };

    const client = new SimWorkerClient(port);
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: scene, initialQuality: 'pi5' });

    // Load scenario (epoch 1) and advance
    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    flushAll();
    expect(controller.getActiveLoadEpoch()).toBe(1);
    expect(runtime.getPoolStats()).toMatchObject({ loadEpoch: 1, availableCount: 1, inFlightCount: 1 });

    // Produce an in-flight FRAME from epoch 1 sitting in the Worker -> Main queue
    controller.stepOnce(2.0);
    flushWorker(); // Worker emits FRAME(epoch=1), queued in workerToMainQueue (NOT delivered to Main yet!)
    expect(workerToMainQueue.some((e) => e.type === 'FRAME' && e.loadEpoch === 1)).toBe(true);
    const frameCountBeforeReset = controller.getState().frameCount;

    // Trigger Reset on Main Thread WHILE the epoch-1 FRAME is still in-flight!
    controller.resetScenario();
    // Deliver the stale epoch-1 FRAME BEFORE Worker processes RESET_SCENARIO
    flushMain();
    expect(controller.getState().frameCount).toBe(frameCountBeforeReset); // Stale frame was discarded!

    // Now Worker processes RETURN_FRAME_BUFFER(epoch=1) and RESET_SCENARIO (creates epoch=2 pool)
    flushAll();
    expect(controller.getActiveLoadEpoch()).toBe(2);
    expect(controller.getState().telemetry!.simTimeSec).toBe(0);
    expect(controller.getState().frameCount).toBe(frameCountBeforeReset + 1);

    // Repeat 4 more async resets with in-flight frames -> pool MUST stay strictly 2 slots (1 avail + 1 held)
    for (let r = 0; r < 4; r++) {
      controller.stepOnce(1.0);
      flushWorker();
      controller.resetScenario();
      flushAll();
      const stats = runtime.getPoolStats()!;
      expect(stats.availableCount + stats.inFlightCount).toBe(2);
      expect(stats.inFlightCount).toBe(1);
      expect(stats.availableCount).toBe(1);
    }

    controller.dispose();
  });
});
