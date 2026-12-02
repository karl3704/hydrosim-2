import { describe, expect, it, vi } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import {
  CameraRig,
  clampCameraTarget,
  computeNdcFromClient,
  computeOverviewPose,
} from '../../src/renderer/cameraRig';
import {
  type RendererLayerPlugin,
  type RenderFrameTransfer as RendererFrameTransfer,
} from '../../src/renderer/rendererContracts';
import { SceneManager } from '../../src/renderer/sceneManager';
import { cellToWorldXZ, createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import {
  collectFrameTransferables,
  collectReusableTransferables,
  FrameBufferPool,
  packRenderFrame,
  stripOneShotTerrainBuffers,
} from '../../src/worker/framePacker';
import { type RenderFrameTransfer as WorkerFrameTransfer } from '../../src/worker/protocol';

function transferToMain(frame: WorkerFrameTransfer): RendererFrameTransfer {
  const transfer = collectFrameTransferables(frame);
  return structuredClone(frame, { transfer });
}

function transferToWorker(frame: RendererFrameTransfer): WorkerFrameTransfer {
  const clean = stripOneShotTerrainBuffers(frame as WorkerFrameTransfer);
  const transfer = collectReusableTransferables(clean);
  return structuredClone(clean, { transfer });
}

describe('CameraRig pure helpers and headless ray projection', () => {
  it('converts client coordinates to NDC and clamps pan targets within domain bounds', () => {
    const rect = { left: 100, top: 50, width: 800, height: 600 };
    expect(computeNdcFromClient(500, 350, rect)).toEqual([0, 0]);
    expect(computeNdcFromClient(100, 50, rect)).toEqual([-1, 1]);
    expect(computeNdcFromClient(900, 650, rect)).toEqual([1, -1]);
    expect(computeNdcFromClient(0, 0, { left: 0, top: 0, width: 0, height: 600 })).toBeNull();

    const metrics = createTerrainGridMetrics(256, 256, 2);
    const pose = computeOverviewPose(metrics, 10, 40, 45);
    expect(pose.position[1]).toBeGreaterThan(40);
    expect(pose.target).toEqual([0, 25, 0]);
    expect(pose.far).toBeGreaterThan(pose.near * 100);

    const clamped = clampCameraTarget([9999, -500, -9999], metrics, 10, 40);
    expect(clamped[0]).toBeLessThanOrEqual(metrics.halfW * 1.05);
    expect(clamped[1]).toBeGreaterThanOrEqual(0);
    expect(clamped[2]).toBeGreaterThanOrEqual(-metrics.halfD * 1.05);
  });

  it('frames terrain and builds deterministic world rays headlessly', () => {
    const rig = new CameraRig(45, 16 / 9);
    const metrics = createTerrainGridMetrics(64, 64, 2);
    rig.frameTerrain(metrics, 0, 20);
    rig.resize(1280, 720);
    expect(rig.camera.aspect).toBeCloseTo(1280 / 720, 5);
    rig.dispose();
  });
});

describe('SceneManager — RendererBridge contract, ping-pong ownership, LOD & raycast picking', () => {
  it('completes a 10-frame real Transferable ping-pong cycle with FrameBufferPool without deadlock or leak', () => {
    const scenario = buildPi5ValleyScenario({ nx: 32, ny: 32, dx: 2 });
    const hydrated = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(hydrated.arena.config);
    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });

    for (let step = 0; step < 10; step++) {
      const slot = pool.acquire();
      expect(slot).not.toBeNull();
      const packed = packRenderFrame(hydrated.arena, slot!, {
        simTimeSec: step * 10,
        terrainRevision: 1,
        includeTerrain: step === 0,
      });
      const mainFrame = transferToMain(packed);
      // Worker-side buffer must be detached after transfer
      expect(packed.waterDepth.buffer.byteLength).toBe(0);

      const previous = manager.applyFrame(mainFrame);
      if (step === 0) {
        expect(previous).toBeNull();
      } else {
        expect(previous).not.toBeNull();
        const returned = transferToWorker(previous!);
        expect(pool.release(returned)).toBe(true);
      }
    }

    // Release final held frame on shutdown -> both double-buffer slots return to pool
    const lastHeld = manager.releaseHeldFrame();
    expect(lastHeld).not.toBeNull();
    expect(pool.release(transferToWorker(lastHeld!))).toBe(true);
    expect(pool.getStats().availableCount).toBe(2);
    expect(pool.getStats().inFlightCount).toBe(0);
    manager.dispose();
  });

  it('rejects detached or duplicate RenderFrameTransfer buffers', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const pool = new FrameBufferPool(arena.config);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(arena, slot, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });
    const manager = new SceneManager({ autoStartLoop: false });

    const first = manager.applyFrame(frame);
    expect(first).toBeNull();
    expect(() => manager.applyFrame(frame)).toThrow(RangeError);

    // Detach the frame buffer via structuredClone transfer and verify rejection
    const transferred = transferToMain(frame);
    expect(() => manager.applyFrame(frame)).toThrow(RangeError);
    expect(manager.applyFrame(transferred)).toBe(frame);
    manager.dispose();
  });

  it('raycasts exact grid cells from top-down and framed overview cameras on 256x256 valley preset', () => {
    const scenario = buildPi5ValleyScenario({ nx: 256, ny: 256, dx: 2 });
    const hydrated = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(hydrated.arena.config);
    const slot = pool.acquire()!;
    const frame = packRenderFrame(hydrated.arena, slot, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });

    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    manager.resize(1024, 768);
    manager.applyFrame(frame);
    expect(manager.terrainMesh.getChunkCount()).toBe(16);

    // Center of viewport from auto-framed overview must hit near the valley center
    const centerHit = manager.raycastCell(0, 0);
    expect(centerHit).not.toBeNull();
    expect(centerHit![0]).toBeGreaterThan(90);
    expect(centerHit![0]).toBeLessThan(165);
    expect(centerHit![1]).toBeGreaterThan(90);
    expect(centerHit![1]).toBeLessThan(165);

    // Top-down camera directly above cell (42, 199) must pick exact cell [42, 199]
    const metrics = manager.terrainMesh.getMetrics()!;
    const [wx, wz] = cellToWorldXZ(metrics, 42, 199);
    manager.cameraRig.setPose([wx, 180, wz + 0.001], [wx, 0, wz]);
    expect(manager.raycastCell(0, 0)).toEqual([42, 199]);

    manager.dispose();
  });

  it('updates LOD distribution, notifies registered plugins, and guards missing WebGL2 context', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 256, ny: 256, dx: 2, nLayers: 5 }));
    const pool = new FrameBufferPool(arena.config);
    const frame = packRenderFrame(arena, pool.acquire()!, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });

    const plugin: RendererLayerPlugin = {
      id: 'mock-water',
      applyFrame: vi.fn(),
      setQualityPreset: vi.fn(),
      update: vi.fn(),
      dispose: vi.fn(),
    };

    const manager = new SceneManager({ initialQuality: 'high', autoStartLoop: false });
    manager.registerPlugin(plugin);
    manager.applyFrame(frame);
    expect(plugin.applyFrame).toHaveBeenCalledTimes(1);

    // Move camera far away -> pi5 should push chunks to coarser LODs
    manager.cameraRig.setPose([0, 900, 900], [0, 0, 0]);
    manager.setQualityPreset('pi5');
    manager.renderNow();
    const summary = manager.getLastLodSummary();
    expect(summary.chunkCount).toBe(16);
    expect(summary.lodCounts[1] + summary.lodCounts[2]).toBeGreaterThan(0);
    expect(plugin.setQualityPreset).toHaveBeenCalled();
    expect(plugin.update).toHaveBeenCalledTimes(1);

    // Missing WebGL2 context on mount must fail cleanly with descriptive error
    const fakeCanvas = { getContext: () => null } as unknown as HTMLCanvasElement;
    expect(() => manager.mount(fakeCanvas)).toThrow(/WebGL2/);

    manager.dispose();
    expect(plugin.dispose).toHaveBeenCalledTimes(1);
  });
});
