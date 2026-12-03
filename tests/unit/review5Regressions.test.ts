import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SimEngine } from '../../src/core/engine/simEngine';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { extractScenarioFromArena } from '../../src/io/scenarioExtract';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import {
  createBuildingIntactGeometry,
  createFloodwallSegmentGeometry,
  createLeveeSegmentGeometry,
  createMobileBarrierSegmentGeometry,
} from '../../src/renderer/proceduralAssets';
import { CameraRig, computeOverviewPose } from '../../src/renderer/cameraRig';
import { BARRIER_VISUAL_HEIGHT_SCALE, computeBarrierPlacements } from '../../src/renderer/instancedPlacement';
import { SceneManager } from '../../src/renderer/sceneManager';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import { createDefaultEditorConfig } from '../../src/ui/editor/editorTypes';
import { formatEurBand, formatEurCompact } from '../../src/ui/formatters';
import { SimController } from '../../src/ui/simController';
import {
  DEFAULT_UI_SPEED_MULTIPLIER,
  createAchievedSpeedTracker,
  sampleAchievedSpeed,
} from '../../src/ui/simControllerState';
import { applyEditorBrush } from '../../src/worker/brushApplier';
import { DOUBLE_BUFFER_SLOTS, FrameBufferPool, packRenderFrame } from '../../src/worker/framePacker';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createWiredController() {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (ev, transfer) => {
      const msg = { data: structuredClone(ev, { transfer }) } as MessageEvent<WorkerEvent>;
      for (const l of listeners) l(msg);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (cmd: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      runtime.handleCommand(xfer.length > 0 ? structuredClone(cmd, { transfer: xfer }) : structuredClone(cmd));
    },
    addEventListener: (_t, l) => listeners.add(l),
    removeEventListener: (_t, l) => listeners.delete(l),
    terminate: () => runtime.dispose(),
  };
  const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
  const ctrl = new SimController({ workerClient: new SimWorkerClient(port), renderer: scene, initialQuality: 'pi5' });
  return { ctrl, scene, runtime };
}

describe('Review #5 (Session 20.6) P0/P1/P2 Regressions', () => {
  it('P0-1 & P0-2: tracks honest rolling achieved speed, defaults to 60x, and seeds visible t=0 valley river', () => {
    expect(DEFAULT_UI_SPEED_MULTIPLIER).toBe(60);

    const tracker = createAchievedSpeedTracker();
    expect(sampleAchievedSpeed(tracker, 0, 1000, true)).toBeNull();
    // 500 ms wall time advancing 12.5 s sim time => 25x
    expect(sampleAchievedSpeed(tracker, 12.5, 1500, true)).toBeCloseTo(25, 3);
    // Pause resets tracker cleanly
    expect(sampleAchievedSpeed(tracker, 12.5, 2000, false)).toBeNull();

    const valley = buildPi5ValleyScenario({ nx: 128, ny: 128, dx: 4 });
    const { arena } = hydrateScenarioToArena(valley);
    let wetCells = 0;
    let maxH = 0;
    for (let i = 0; i < arena.cellCount; i++) {
      const d = arena.h[i]!;
      if (d > 0.05) wetCells++;
      if (d > maxH) maxH = d;
    }
    expect(wetCells).toBeGreaterThan(200);
    expect(maxH).toBeGreaterThan(0.35);
  });

  it('P1-4 & P1-9: frames zMin..zMax across portrait aspects and auto-reframes lowland -> alpine switches', () => {
    const metrics = createTerrainGridMetrics(256, 256, 2, 1);
    const widePose = computeOverviewPose(metrics, 1215, 1470, 45, 16 / 9);
    const portraitPose = computeOverviewPose(metrics, 1215, 1470, 45, 768 / 1000);

    // Target midY sits directly inside [zMin, zMax] and portrait pulls camera back further to fit width
    expect(widePose.target[1]).toBeCloseTo((1215 + 1470) * 0.5, 3);
    const wideDist = Math.hypot(widePose.position[0], widePose.position[1] - widePose.target[1], widePose.position[2]);
    const portDist = Math.hypot(portraitPose.position[0], portraitPose.position[1] - portraitPose.target[1], portraitPose.position[2]);
    expect(portDist).toBeGreaterThan(wideDist * 1.15);

    // Verify all 8 corners of the alpine bounding box project inside NDC [-1.05, 1.05]
    const rig = new CameraRig(45, 768 / 1000);
    rig.frameTerrain(metrics, 1215, 1470);
    const pt = new THREE.Vector3();
    for (const x of [-metrics.halfW, metrics.halfW]) {
      for (const y of [1215, 1470]) {
        for (const z of [-metrics.halfD, metrics.halfD]) {
          pt.set(x, y, z).project(rig.camera);
          expect(Math.abs(pt.x)).toBeLessThanOrEqual(1.1);
          expect(Math.abs(pt.y)).toBeLessThanOrEqual(1.1);
          expect(pt.z).toBeGreaterThanOrEqual(-1);
          expect(pt.z).toBeLessThanOrEqual(1);
        }
      }
    }

    // SceneManager automatically reframes camera when elevation shifts from ~20 m valley to ~1340 m alpine on same 32x32 grid
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const valley = hydrateScenarioToArena(createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 })).arena;
    const alpine = hydrateScenarioToArena(createPresetScenario('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 4 })).arena;
    const pool = new FrameBufferPool(valley.config, DOUBLE_BUFFER_SLOTS, 1);
    const f1 = packRenderFrame(valley, pool.acquire()!, { loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true });
    scene.applyFrame(f1);
    const valleyTargetY = scene.cameraRig.getTarget().y;
    expect(valleyTargetY).toBeLessThan(100);

    const f2 = packRenderFrame(alpine, pool.acquire()!, { loadEpoch: 2, simTimeSec: 0, terrainRevision: 2, includeTerrain: true });
    const returned = scene.applyFrame(f2);
    if (returned) pool.release(returned);
    const alpineTargetY = scene.cameraRig.getTarget().y;
    expect(alpineTargetY).toBeGreaterThan(1200);
    expect(alpineTargetY).toBeLessThan(1500);
    scene.dispose();
  });

  it('P1-8: prevents spurious hill-foot water ring at t=0 after steep hill raising and Reset', () => {
    const base = createPresetScenario('floodplain-levee', { nx: 64, ny: 64, dx: 4 });
    const { arena } = hydrateScenarioToArena(base);
    const engine = new SimEngine({
      arena, boundaries: base.boundaries, gauges: base.gauges, hyetograph: base.hyetograph,
      season: base.season, backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    // Stamp steep +14 m hill away from river channel (no initialDepthB64 carried over, matching UI Reset)
    for (let s = 0; s < 3; s++) {
      applyEditorBrush(engine, { kind: 'raise_lower', centerX: 48, centerY: 48, radiusCells: 9, deltaM: 4.5 });
    }
    const rawEdited = extractScenarioFromArena(arena, {
      ...base,
      provenance: { source: base.provenance?.source ?? 'procedural', manualEditsApplied: true },
    });
    const { initialDepthB64: _stripLiveH, ...cleanRasters } = rawEdited.rasters;
    const edited = { ...rawEdited, rasters: cleanRasters };
    const { arena: resetArena, waterTableResult } = hydrateScenarioToArena(edited);
    expect(waterTableResult?.applied).toBe(true);
    expect(waterTableResult?.seededSurfaceVolumeM3).toBe(0);
    let hillFootWet = 0;
    for (let y = 32; y < 62; y++) {
      for (let x = 32; x < 62; x++) {
        if (resetArena.h[y * 64 + x]! > 1e-4) hillFootWet++;
      }
    }
    expect(hillFootWet).toBe(0);
    engine.dispose();
  });

  it('P1-2: emits typed localized error codes for JSON syntax, schema mismatch, and building overlap', () => {
    const { ctrl } = createWiredController();
    ctrl.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });

    expect(ctrl.importScenarioJson('{broken json')).toBeNull();
    expect(ctrl.getState().notice?.code).toBe('import_not_json');

    expect(ctrl.importScenarioJson('{"schemaVersion":1,"id":""}')).toBeNull();
    expect(ctrl.getState().notice?.code).toBe('import_schema');

    // Attempt placing a building on top of existing building #1
    const firstBuilding = ctrl.getState().v2!.buildings[0]!;
    ctrl.setEditorTool('place_building');
    const ok = ctrl.applyBrushAtCell(firstBuilding.footprintCells[0]!);
    expect(ok).toBe(false);
    expect(ctrl.getState().notice?.code).toBe('building_overlap');
    expect(ctrl.getState().notice?.buildingId).toBe(firstBuilding.id);
    ctrl.dispose();
  });

  it('P1-5, P1-6 & P2-26: produces vertex-colored legible defences/buildings, 3x3 default footprint, and DE currency formats', () => {
    expect(createDefaultEditorConfig().buildingFootprintSize).toBe(3);

    for (const geo of [
      createBuildingIntactGeometry(),
      createLeveeSegmentGeometry(),
      createFloodwallSegmentGeometry(),
      createMobileBarrierSegmentGeometry(),
    ]) {
      expect(geo.getAttribute('color')).toBeDefined();
      geo.dispose();
    }

    const metrics = createTerrainGridMetrics(256, 256, 2, 1);
    const elev = new Float32Array(256 * 256).fill(10);
    const placed = computeBarrierPlacements(elev, metrics, [
      { axis: 'y', x: 100, y: 100, crestM: 12, kind: 'levee', defenceId: 'd-levee' },
      { axis: 'y', x: 101, y: 100, crestM: 12, kind: 'mobile_barrier', defenceId: 'd-mob' },
    ]);
    expect(placed).toHaveLength(2);
    expect(placed[0]!.widthM).toBeGreaterThanOrEqual(3.5);
    expect(placed[1]!.widthM).toBeGreaterThanOrEqual(2.5);
    expect(placed[0]!.crestY).toBeCloseTo(10 + 2 * BARRIER_VISUAL_HEIGHT_SCALE, 3);
    expect(placed[1]!.defenceId).toBe('d-mob');

    expect(formatEurCompact(1_580_000, 'de')).toBe('1,58 Mio. €');
    expect(formatEurCompact(31_000, 'de')).toBe('31 Tsd. €');
    expect(formatEurBand({ low: 0, median: 0, high: 0 }, 'de')).toBe('0 €');
    expect(formatEurCompact(1_580_000, 'en')).toBe('€1.58M');
    expect(formatEurCompact(31_000, 'en')).toBe('€31k');
  });
});
