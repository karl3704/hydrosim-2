import { describe, expect, it } from 'vitest';
import { createGridConfig } from '../../src/core/state/arena';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  MAX_UI_SPEED_MULTIPLIER,
  SPEED_PRESETS,
  clampUiSpeedMultiplier,
  formatDepthM,
  formatDischarge,
  formatDtSec,
  formatDurationCompact,
  formatScientific,
  formatSimTime,
  formatVolumeM3,
  isMassErrorHealthy,
} from '../../src/ui/formatters';
import {
  buildScenarioFilename,
  extractInstancedOverlayFromScenario,
  shouldWarnRamBudget,
} from '../../src/ui/scenarioOverlay';
import { SimController } from '../../src/ui/simController';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

/** Wires a real SimWorkerRuntime to a real SimWorkerClient via structuredClone Transferable semantics. */
function createInProcessWorkerPair(): {
  client: SimWorkerClient;
  runtime: SimWorkerRuntime;
} {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const listener of listeners) listener(msgEv);
    },
  });

  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };

  return { client: new SimWorkerClient(port), runtime };
}

describe('UI formatters & scenario overlay helpers', () => {
  it('formats simulation clock, scientific error, discharge, volumes, and RAM thresholds accurately', () => {
    expect(SPEED_PRESETS[0]).toBe(1);
    expect(SPEED_PRESETS[SPEED_PRESETS.length - 1]).toBe(3600);
    expect(clampUiSpeedMultiplier(0)).toBe(1);
    expect(clampUiSpeedMultiplier(3600)).toBe(MAX_UI_SPEED_MULTIPLIER);
    expect(clampUiSpeedMultiplier(99999)).toBe(3600);

    expect(formatSimTime(0)).toBe('00:00:00');
    expect(formatSimTime(3665)).toBe('01:01:05');
    expect(formatSimTime(90061)).toBe('1d 01:01:01');
    expect(formatScientific(0)).toBe('0.00e+0');
    expect(formatScientific(1.234e-8)).toBe('1.23e-8');
    expect(formatVolumeM3(1_500_000)).toBe('1.50M m³');
    expect(formatVolumeM3(24_500)).toBe('24.5k m³');
    expect(formatDischarge(0.456)).toBe('0.456 m³/s');
    expect(formatDischarge(12.345)).toBe('12.35 m³/s');
    expect(formatDepthM(1.234)).toBe('1.23 m');
    expect(formatDtSec(0.05)).toBe('50.0 ms');
    expect(formatDtSec(2.5)).toBe('2.50 s');
    expect(formatDurationCompact(null)).toBe('—');
    expect(formatDurationCompact(45)).toBe('45s');
    expect(formatDurationCompact(150)).toBe('2m 30s');
    expect(formatDurationCompact(7500)).toBe('2h 5m');
    expect(formatDurationCompact(93_600)).toBe('1d 2h');

    expect(isMassErrorHealthy(0)).toBe(true);
    expect(isMassErrorHealthy(9.9e-7)).toBe(true);
    expect(isMassErrorHealthy(1e-6)).toBe(false);
    expect(isMassErrorHealthy(Number.NaN)).toBe(false);

    expect(shouldWarnRamBudget(createGridConfig({ nx: 256, ny: 256, dx: 2, nLayers: 10 }))).toBe(false);
    expect(shouldWarnRamBudget(createGridConfig({ nx: 1024, ny: 1024, dx: 2, nLayers: 6 }))).toBe(false);
    expect(shouldWarnRamBudget(createGridConfig({ nx: 1024, ny: 1024, dx: 2, nLayers: 8 }))).toBe(true);
    expect(buildScenarioFilename('Pi5 Valley 256!')).toBe('pi5-valley-256.hydrosim.json');
  });
});

describe('SimController integration with WorkerClient & SceneManager', () => {
  it('syncs presets, InstancedLayers overlays (barriers/gauges/season), ping-pong recycling, and mass balance', () => {
    const { client, runtime } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    // 1. Load levee preset -> syncs InstancedLayers barriers, gauges, and autumn season
    controller.loadPreset('floodplain-levee', { nx: 32, ny: 32, dx: 4 });
    const s0 = controller.getState();
    expect(s0.activePresetId).toBe('floodplain-levee');
    expect(s0.season).toBe('autumn');
    expect(s0.loading).toBe(false);
    expect(s0.frameCount).toBe(1);
    expect(s0.telemetry?.gauges.length).toBe(3);
    expect(s0.telemetry?.massBalance.relativeError).toBeLessThan(1e-6);

    const instStats0 = sceneManager.instancedLayers.getStats();
    expect(instStats0.season).toBe('autumn');
    expect(instStats0.leveeCount).toBeGreaterThan(0);
    expect(instStats0.gaugePostCount).toBeGreaterThan(0);
    expect(instStats0.treeBudget).toBe(400);

    // 2. Step 12 times and verify zero-copy RendererBridge ping-pong buffer recycling (never stalls!)
    for (let i = 0; i < 12; i++) {
      controller.stepOnce(1.0);
    }
    const sAfterSteps = controller.getState();
    expect(sAfterSteps.frameCount).toBe(13);
    expect(sAfterSteps.telemetry!.simTimeSec).toBeGreaterThan(0);
    expect(sAfterSteps.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);
    expect(sAfterSteps.hydrograph.samples.length).toBeGreaterThan(1);
    expect(sAfterSteps.hydrograph.lastTimeSec).toBeCloseTo(sAfterSteps.telemetry!.simTimeSec, 6);

    const poolStats = runtime.getPoolStats()!;
    expect(poolStats.inFlightCount).toBe(1); // Only the currently held SceneManager frame
    expect(poolStats.availableCount).toBe(1); // Other ping-pong buffer returned cleanly
    expect(poolStats.totalReleased).toBe(12);

    // 3. Switch quality tier (pi5 -> high) & season (autumn -> winter)
    controller.setQuality('high');
    expect(controller.getState().quality).toBe('high');
    expect(sceneManager.instancedLayers.getStats().treeBudget).toBe(4000);

    controller.setSeason('winter');
    expect(controller.getState().season).toBe('winter');
    expect(sceneManager.instancedLayers.getStats().season).toBe('winter');

    // 4. Playback & full 1x..3600x speed multiplier range honored by worker without clamping at 100x
    controller.setSpeedMultiplier(3600);
    controller.togglePlayPause();
    expect(controller.getState().running).toBe(true);
    expect(controller.getState().speedMultiplier).toBe(3600);
    expect(runtime.isRunning()).toBe(true);

    // Step pauses automatically and steps cleanly
    controller.stepOnce(0.5);
    expect(controller.getState().running).toBe(false);

    // 5. Switch to steep-gorge preset -> check-dam floodwall overlay & clean buffer swap
    controller.loadPreset('steep-gorge', { nx: 32, ny: 32, dx: 4 });
    const gorgeStats = sceneManager.instancedLayers.getStats();
    expect(gorgeStats.floodwallCount).toBeGreaterThan(0);
    expect(gorgeStats.gaugePostCount).toBeGreaterThan(0);

    // 6. Reset restores initial time = 0 and clears gauge peaks
    controller.stepOnce(1.0);
    expect(controller.getState().telemetry!.simTimeSec).toBeGreaterThan(0);
    controller.resetScenario();
    expect(controller.getState().telemetry!.simTimeSec).toBe(0);
    expect(controller.getState().hydrograph.samples.length).toBe(1);
    expect(controller.getState().hydrograph.lastTimeSec).toBe(0);
    expect(controller.getState().running).toBe(false);

    controller.dispose();
  });

  it('supports ScenarioFileV1 JSON export/import roundtrip and isolates invalid JSON errors cleanly', () => {
    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'balanced', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'balanced' });

    controller.loadPreset('forest-vs-urban', { nx: 32, ny: 32, dx: 4 });
    controller.setSeason('spring');

    const exported = controller.exportScenarioJson(true);
    expect(exported).not.toBeNull();
    expect(exported!.scenario.season).toBe('spring');
    expect(controller.getState().notice?.code).toBe('exported');

    // Verify overlay extractor preserves season & gauges
    const overlay = extractInstancedOverlayFromScenario(exported!.scenario);
    expect(overlay.season).toBe('spring');
    expect(overlay.gauges?.length).toBe(2);

    // Re-import exported JSON -> activePresetId becomes null (custom), season & gauges preserved
    const imported = controller.importScenarioJson(exported!.json);
    expect(imported).not.toBeNull();
    expect(controller.getState().activePresetId).toBeNull();
    expect(controller.getState().season).toBe('spring');
    expect(controller.getState().notice?.code).toBe('imported');
    expect(sceneManager.instancedLayers.getStats().season).toBe('spring');

    // Invalid JSON does not crash and surfaces localized import_error notice
    const bad = controller.importScenarioJson('{ not valid json');
    expect(bad).toBeNull();
    expect(controller.getState().notice?.kind).toBe('error');
    expect(controller.getState().notice?.code).toBe('import_not_json');

    controller.dispose();
  });
});
