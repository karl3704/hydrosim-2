import { describe, expect, it } from 'vitest';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { buildScenarioFromDem } from '../../src/io/lidarScenario';
import { type RawDemGrid } from '../../src/io/lidarDem';
import { buildEnrichedOpenDataScenario } from '../../src/io/openData/demFetcher';
import { getRegionalSoilColumn } from '../../src/io/openData/regionalSoilProfiles';
import { decodeBytesBase64, decodeFloat32Base64, decodeUint8Rle, encodeFloat32Base64, encodeUint8Rle } from '../../src/io/rasterEncoding';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import {
  HILLSLOPE_TAN, STEEP_SLOPE_TAN, applySlopeAwareSoil, buildSteepStonySoilColumn, computeSlopeTangent,
} from '../../src/io/slopeSoil';
import { type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';
import { createPresetScenario } from '../../src/presets/presetRegistry';

const M = SOIL_MATERIAL_IDS;

/** V-shaped valley: flat 30 m floor, walls rising from gentle to very steep (tan 0.1 .. 1.0) along x. */
function buildValleyDem(): RawDemGrid {
  const width = 96; const height = 64; const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = Math.max(0, Math.abs(y - 31.5) - 3); // distance from the flat floor [cells]
      const wallTan = 0.1 + 0.9 * (x / (width - 1)); // gentle at the west, cliff-steep at the east
      data[y * width + x] = 400 + d * 10 * wallTan;
    }
  }
  return { width, height, cellSizeX: 10, cellSizeY: 10, data, noDataValue: null, sourceFormat: 'esri-ascii' };
}

function profileIndex(s: ScenarioFileV1): Uint8Array {
  const n = s.grid.nx * s.grid.ny;
  return s.rasters.soilProfileIndexRle ? decodeUint8Rle(s.rasters.soilProfileIndexRle, n) : new Uint8Array(n);
}

describe('Session 25 — slope-aware imported soil', () => {
  it('keeps the base column on flat/valley cells and gives steep walls a thin stony profile', () => {
    const { scenario } = buildScenarioFromDem(buildValleyDem());
    const { nx, ny, dx } = scenario.grid;
    const elevation = decodeFloat32Base64(scenario.rasters.elevationB64, nx * ny);
    const slope = computeSlopeTangent(elevation, nx, ny, dx);
    const idx = profileIndex(scenario);
    const profiles = scenario.soilProfiles ?? [];
    expect(profiles.length).toBe(2);
    let flat = 0; let steep = 0; let hill = 0;
    for (let i = 0; i < idx.length; i++) {
      if (slope[i]! <= HILLSLOPE_TAN) { expect(idx[i]).toBe(0); flat++; }
      else if (slope[i]! > STEEP_SLOPE_TAN) { expect(idx[i]).toBe(2); steep++; }
      else { expect(idx[i]).toBe(1); hill++; }
    }
    expect(flat).toBeGreaterThan(0); expect(hill).toBeGreaterThan(0); expect(steep).toBeGreaterThan(0);

    const steepCol = profiles[1]!;
    const regolith = steepCol.filter((l) => l.materialId !== M.FRACTURED_ROCK && l.materialId !== M.BEDROCK);
    expect(regolith.reduce((s, l) => s + l.thicknessM, 0)).toBeLessThan(0.5);
    expect(steepCol.some((l) => l.materialId === M.GRAVEL)).toBe(true);
    expect(steepCol.length).toBe(scenario.soilTemplates.length);
    const hillCol = profiles[0]!;
    expect(hillCol[0]!.materialId).toBe(scenario.soilTemplates[0]!.materialId);
    expect(hillCol[0]!.thicknessM).toBeLessThan(scenario.soilTemplates[0]!.thicknessM);

    // Hydrated arena really differs: steep cell has gravel in layer 1, valley floor keeps the base material.
    const { arena } = hydrateScenarioToArena(scenario);
    const floorCell = idx.findIndex((v) => v === 0);
    const steepCell = idx.findIndex((v) => v === 2);
    expect(arena.layerMatId[arena.cellCount + steepCell]).toBe(M.GRAVEL);
    expect(arena.layerMatId[floorCell]).toBe(scenario.soilTemplates[0]!.materialId);
  });

  it('derives the slope profiles from the SoilGrids/regional base column chosen in the import dialog', () => {
    const column = getRegionalSoilColumn('peatMoor');
    const dem = buildValleyDem();
    const bbox = { west: 10, south: 47, east: 10.01, north: 47.01 };
    const { scenario } = buildEnrichedOpenDataScenario(dem, bbox, {}, {
      soil: { source: 'regional', regionalProfileId: 'peatMoor', column }, demSource: 'terrarium',
    });
    expect(scenario.soilTemplates[0]!.materialId).toBe(M.PEAT);
    const steep = scenario.soilProfiles!.at(-1)!;
    expect(steep[0]!.materialId).toBe(M.PEAT); // thin topsoil keeps the measured/regional material
    expect(steep[0]!.thicknessM).toBeLessThanOrEqual(0.12);
    expect(scenario.provenance?.layerSources?.soil).toBe('regional');
  });

  it('never overrides cells that already carry a profile (e.g. OSM urban sealing) and can be switched off', () => {
    const { scenario: base } = buildScenarioFromDem(buildValleyDem(), { slopeAwareSoil: false });
    expect(base.soilProfiles).toBeUndefined();
    const n = base.grid.nx * base.grid.ny;
    const urban = new Uint8Array(n); urban.fill(1, 0, base.grid.nx * 4); // top rows sealed
    const sealed: ScenarioFileV1 = {
      ...base,
      soilProfiles: [buildSteepStonySoilColumn(base.soilTemplates)],
      rasters: { ...base.rasters, soilProfileIndexRle: encodeUint8Rle(urban) },
    };
    const out = applySlopeAwareSoil(sealed).scenario;
    const idx = profileIndex(out);
    for (let i = 0; i < base.grid.nx * 4; i++) expect(idx[i]).toBe(1);
    expect(out.soilProfiles!.length).toBeGreaterThan(1);
  });

  it('leaves perfectly flat terrain untouched', () => {
    const dem = buildValleyDem();
    dem.data.fill(250);
    const { scenario } = buildScenarioFromDem(dem);
    expect(scenario.soilProfiles).toBeUndefined();
    expect(scenario.rasters.soilProfileIndexRle).toBeUndefined();
  });
});

describe('Session 25 — 1024² rasters and compute backend selection', () => {
  it('decodes 1024² Base64 rasters without a regex stack overflow and still rejects malformed Base64', () => {
    const big = new Float32Array(1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i % 977) * 0.25;
    const b64 = encodeFloat32Base64(big);
    expect(b64.length).toBeGreaterThan(5_000_000);
    const back = decodeFloat32Base64(b64, big.length);
    expect(back[123_457]).toBe(big[123_457]);
    for (const bad of ['abc', 'ab=c', '====', '@@@@', 'AA=A', 'A===']) expect(() => decodeBytesBase64(bad)).toThrow(RangeError);
    expect(Array.from(decodeBytesBase64('AQI='))).toEqual([1, 2]);
    expect(Array.from(decodeBytesBase64('AQ=='))).toEqual([1]);
  });

  it('Worker picks the WebAssembly engine by default, honours the TypeScript switch and rejects unknown values', () => {
    const events: WorkerEvent[] = [];
    const runtime = new SimWorkerRuntime({ postEvent: (e) => { events.push(e); } });
    const scenario = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 8 });
    runtime.handleCommand({ type: 'LOAD_SCENARIO', scenario });
    const loaded = events.filter((e) => e.type === 'SCENARIO_LOADED');
    expect(loaded.at(-1)?.type === 'SCENARIO_LOADED' && loaded.at(-1)!.computeEngine?.id).toBe('wasm');

    runtime.handleCommand({ type: 'SET_COMPUTE_BACKEND', preference: 'cpu-ts' });
    runtime.handleCommand({ type: 'RESET_SCENARIO' });
    expect(runtime.getComputeEngine()).toEqual({ id: 'cpu-ts', preference: 'cpu-ts' });

    runtime.handleCommand({ type: 'SET_COMPUTE_BACKEND', preference: 'gpu' as never });
    expect(events.at(-1)?.type).toBe('ERROR');
    runtime.handleCommand({ type: 'STEP_ONCE', dtMaxSec: 1 });
    expect(events.at(-1)?.type === 'ERROR').toBe(false);
  });
});
