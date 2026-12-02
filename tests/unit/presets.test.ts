import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { NO_BARRIER, estimateArenaByteLength } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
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

describe('Built-in procedural presets', () => {
  it('registers all 4 presets with bilingual EN/DE metadata and Pi-5 default', () => {
    const presets = listPresets();
    expect(presets.length).toBe(4);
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

  it('hydrates and conservatively simulates every preset with < 1e-6 mass error', () => {
    for (const id of PRESET_IDS) {
      const scenario = createPresetScenario(id, { nx: 32, ny: 32, dx: 4 });
      const { arena, waterTableResult } = hydrateScenarioToArena(scenario);
      expect(waterTableResult?.applied).toBe(true);

      const engine = new SimEngine({
        arena,
        boundaries: scenario.boundaries,
        gauges: scenario.gauges,
        hyetograph: scenario.hyetograph,
        season: scenario.season,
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
});
