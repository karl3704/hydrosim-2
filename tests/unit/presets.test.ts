import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { NO_BARRIER, barrierYIndex, estimateArenaByteLength } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { removeDefence, setMobileBarrierDeployed } from '../../src/core/v2/defences';
import { computeCellTempC, resolveSnowParams } from '../../src/core/v2/snow';
import {
  deserializeScenario,
  hydrateScenarioToArena,
  serializeScenario,
  validateScenarioFileV1,
} from '../../src/io/scenarioCodec';
import {
  DEFAULT_PRESET_ID,
  PRESET_IDS,
  createPresetScenario,
  getPresetMeta,
  listPresets,
} from '../../src/presets/presetRegistry';
import { extractInstancedOverlayFromScenario } from '../../src/ui/scenarioOverlay';
import { SceneManager } from '../../src/renderer/sceneManager';
import { encodeSnowSweByte } from '../../src/renderer/terrainSkirts';
import { SimController } from '../../src/ui/simController';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { V2WorkerState } from '../../src/worker/v2WorkerState';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

describe('Built-in procedural presets', () => {
  it('registers all 6 presets with bilingual EN/DE metadata and Pi-5 default', () => {
    const presets = listPresets();
    expect(presets.length).toBe(6);
    expect(DEFAULT_PRESET_ID).toBe('pi5-valley-256');
    expect(getPresetMeta(DEFAULT_PRESET_ID)?.recommendedHardware).toBe('pi5');

    for (const id of PRESET_IDS) {
      const meta = getPresetMeta(id);
      expect(meta).toBeDefined();
      expect(meta!.name.en.length).toBeGreaterThan(3);
      expect(meta!.name.de.length).toBeGreaterThan(3);
      expect(meta!.description.en.length).toBeGreaterThan(10);
      expect(meta!.description.de.length).toBeGreaterThan(10);
      expect(meta!.defaultGrid).toEqual({ nx: 256, ny: 256, dx: 2, nLayers: 6 });
    }

    expect(() => createPresetScenario('nonexistent-preset')).toThrow(RangeError);
  });

  it('builds deterministic 256x256 ScenarioFileV1 presets within Pi-5 RAM budget', () => {
    for (const id of PRESET_IDS) {
      const s1 = createPresetScenario(id);
      const s2 = createPresetScenario(id);

      validateScenarioFileV1(s1);
      const j1 = serializeScenario(s1);
      const j2 = serializeScenario(s2);
      expect(j1).toBe(j2);
      expect(deserializeScenario(j1)).toEqual(s1);

      expect(s1.grid.nx).toBe(256);
      expect(s1.grid.ny).toBe(256);
      expect(s1.grid.nLayers).toBe(6);
      // 256x256 x 6 layers arena must remain well under 15 MB for Raspberry Pi 5
      expect(estimateArenaByteLength(s1.grid)).toBeLessThan(15 * 1024 * 1024);
    }
  });

  it('includes sub-grid barriers on steep-gorge and floodplain-levee presets', () => {
    const gorge = createPresetScenario('steep-gorge', { nx: 32, ny: 32, dx: 4 });
    expect((gorge.rasters.barriersX?.length ?? 0)).toBeGreaterThan(0);
    const { arena: gorgeArena } = hydrateScenarioToArena(gorge);
    expect(gorgeArena.barrierX.some((v) => v > NO_BARRIER)).toBe(true);

    const levee = createPresetScenario('floodplain-levee', { nx: 32, ny: 32, dx: 4 });
    expect((levee.rasters.barriersY?.length ?? 0)).toBeGreaterThan(0);
    const { arena: leveeArena } = hydrateScenarioToArena(levee);
    expect(leveeArena.barrierY.some((v) => v > NO_BARRIER)).toBe(true);
  });

  it('builds symmetric twin topography with contrasting forest vs. urban hydrology', () => {
    const twin = createPresetScenario('forest-vs-urban', { nx: 32, ny: 32, dx: 4 });
    const { arena } = hydrateScenarioToArena(twin);
    const { nx, ny } = arena.config;
    const halfY = ny >> 1;

    // North valley (y = 8) and south valley (y = 24) share symmetric channel geometry
    const northChannelIdx = (halfY >> 1) * nx + 10;
    const southChannelIdx = (halfY + (halfY >> 1)) * nx + 10;
    expect(Math.abs(arena.z[northChannelIdx]! - arena.z[southChannelIdx]!)).toBeLessThan(0.5);

    const northSlopeIdx = 3 * nx + 10;
    const southSlopeIdx = (halfY + 3) * nx + 10;
    expect(arena.vegType[northSlopeIdx]).toBe(VEG_TYPES.DECIDUOUS_FOREST);
    expect(arena.vegType[southSlopeIdx]).toBe(VEG_TYPES.URBAN);
    expect(arena.manningN[northSlopeIdx]!).toBeGreaterThan(arena.manningN[southSlopeIdx]! * 3);
    expect(arena.layerMatId[southSlopeIdx]).toBe(SOIL_MATERIAL_IDS.URBAN_SEALED);
  });

  it('builds Floodplain Town v2 preset with 4 building occupancies, levee + mobile barrier, and clean rollback', () => {
    const full = createPresetScenario('floodplain-town');
    const occSet = new Set(full.v2Data?.buildings.map((b) => b.occupancy));
    expect(occSet).toEqual(new Set(['residential', 'commercial', 'industrial', 'infrastructure']));
    expect(full.v2Data!.buildings.length).toBeGreaterThanOrEqual(16);
    expect(full.v2Data!.defences.map((d) => d.kind)).toEqual(['levee', 'mobile_barrier']);

    const compact = createPresetScenario('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const overlay = extractInstancedOverlayFromScenario(compact);
    expect(overlay.buildings?.length).toBeGreaterThanOrEqual(4);
    expect(overlay.barriers?.some((b) => b.kind === 'levee')).toBe(true);
    expect(overlay.barriers?.some((b) => b.kind === 'mobile_barrier')).toBe(true);

    const { arena } = hydrateScenarioToArena(compact);
    const v2 = new V2WorkerState(arena, compact);
    expect(v2.defenceSystem.defences).toHaveLength(2);
    const mobile = v2.defenceSystem.byId.get('town-promenade-mobile')!;
    const sampleFace = mobile.faces[0]!;
    expect(arena.barrierY[barrierYIndex(arena.config.nx, sampleFace.x, sampleFace.y)]).toBeGreaterThan(NO_BARRIER);

    // Retracting mobile barrier and removing it restores NO_BARRIER cleanly
    setMobileBarrierDeployed(arena, v2.defenceSystem, mobile.id, false, compact.season);
    expect(arena.barrierY[barrierYIndex(arena.config.nx, sampleFace.x, sampleFace.y)]).toBe(NO_BARRIER);
    expect(removeDefence(arena, v2.defenceSystem, mobile.id, compact.season)).toBe(true);
    expect(v2.defenceSystem.defences).toHaveLength(1);
  });

  it('builds Alpine Rain-on-Snow v2 preset with 140 mm snowpack and elevation temperature lapse', () => {
    const alpine = createPresetScenario('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 4 });
    expect(alpine.season).toBe('spring');
    expect(alpine.v2Data?.snowInitMm).toBe(140);
    const { arena } = hydrateScenarioToArena(alpine);
    expect(arena.snowSwe[0]).toBeCloseTo(0.14, 5);

    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < arena.cellCount; i++) {
      if (arena.z[i]! < minZ) minZ = arena.z[i]!;
      if (arena.z[i]! > maxZ) maxZ = arena.z[i]!;
    }
    expect(maxZ - minZ).toBeGreaterThan(180);
    // Phase 1 cool front straddles 0 C snowline (freezing peaks, above-freezing valley) using valley reference elevation
    const snowParams = resolveSnowParams({ refElevationM: alpine.v2Data?.snowRefElevationM ?? 0 });
    const phase1Temp = alpine.hyetograph.segments[0]!.tempC;
    expect(computeCellTempC(maxZ, phase1Temp, snowParams)).toBeLessThan(0);
    expect(computeCellTempC(minZ, phase1Temp, snowParams)).toBeGreaterThan(0);
    // Phase 2 warm Rain-on-Snow surge heats entire alpine basin well above freezing
    const peakTemp = alpine.hyetograph.segments[2]!.tempC;
    expect(computeCellTempC(maxZ, peakTemp, snowParams)).toBeGreaterThan(6);
  });

  it('hydrates and conservatively simulates every preset with < 1e-6 mass error', () => {
    for (const id of PRESET_IDS) {
      const scenario = createPresetScenario(id, { nx: 32, ny: 32, dx: 4 });
      const { arena, waterTableResult } = hydrateScenarioToArena(scenario);
      expect(waterTableResult?.applied).toBe(true);
      const v2 = new V2WorkerState(arena, scenario);

      const engine = new SimEngine({
        arena,
        boundaries: scenario.boundaries,
        gauges: scenario.gauges,
        hyetograph: scenario.hyetograph,
        season: scenario.season,
        buildings: v2.getBuildingSpecs(),
        backend: new CpuTsBackend(),
      });
      const steps = engine.advance(20);
      expect(steps).toBeGreaterThan(0);

      const telemetry = engine.getTelemetry();
      expect(telemetry.massBalance.relativeError).toBeLessThan(1e-6);
      expect(Number.isFinite(telemetry.totalOutflowM3s)).toBe(true);
      for (let i = 0; i < arena.cellCount; i++) {
        expect(Number.isFinite(arena.h[i]!)).toBe(true);
        expect(arena.h[i]!).toBeGreaterThanOrEqual(0);
      }
      engine.dispose();
    }
  });

  it('loads Floodplain Town & Alpine Rain-on-Snow end-to-end through SimController, Worker & SceneManager', () => {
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

    ctrl.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const townState = ctrl.getState();
    expect(townState.v2?.buildings.length).toBeGreaterThanOrEqual(4);
    expect(townState.v2?.defences.length).toBe(2);
    expect(townState.v2?.defenceLedger.totalCapexEur).toBeGreaterThan(0);
    expect(scene.instancedLayers.getStats().buildingIntactCount).toBeGreaterThanOrEqual(4);
    expect(scene.instancedLayers.getStats().leveeCount).toBeGreaterThan(0);
    expect(scene.instancedLayers.getStats().mobileBarrierCount).toBeGreaterThan(0);

    ctrl.toggleMobileBarrier('town-promenade-mobile', false);
    expect(ctrl.getState().v2?.defences.find((d) => d.id === 'town-promenade-mobile')?.deployed).toBe(false);

    ctrl.loadPreset('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 4 });
    const alpineState = ctrl.getState();
    expect(alpineState.snowInitMm).toBe(140);
    expect(alpineState.v2?.meanSnowSweMm).toBeCloseTo(140, 1);
    expect(scene.terrainMesh.getSnowTextureData()[0]).toBe(encodeSnowSweByte(0.14));

    ctrl.dispose();
  });
});
