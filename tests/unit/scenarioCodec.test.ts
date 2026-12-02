import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { compileBoundaries } from '../../src/core/hydro/boundaries';
import { createUniformStorm } from '../../src/core/hydro/hyetograph';
import {
  barrierXIndex,
  barrierYIndex,
  createGridConfig,
  layerIndex,
} from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import {
  decodeFloat32Base64,
  decodeFloat32Rle,
  decodeUint8Rle,
  encodeFloat32Base64,
  encodeFloat32Rle,
  encodeUint8Rle,
} from '../../src/io/rasterEncoding';
import {
  SCENARIO_SCHEMA_VERSION,
  deserializeScenario,
  extractScenarioFromArena,
  hydrateScenarioToArena,
  serializeScenario,
  validateScenarioFileV1,
  type ScenarioFileV1,
} from '../../src/io/scenarioCodec';

function makeTestScenario(): ScenarioFileV1 {
  const grid = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 });
  const cellCount = grid.nx * grid.ny;
  const z = new Float32Array(cellCount);
  const landuse = new Uint8Array(cellCount);
  const vegType = new Uint8Array(cellCount);
  const vegAge = new Float32Array(cellCount);
  const soilIdx = new Uint8Array(cellCount);
  const initH = new Float32Array(cellCount);

  for (let y = 0; y < grid.ny; y++) {
    for (let x = 0; x < grid.nx; x++) {
      const i = y * grid.nx + x;
      z[i] = Math.fround(12.5 - 0.25 * x + 0.1 * Math.abs(y - 8));
      const isUrban = y >= 8;
      landuse[i] = isUrban ? VEG_TYPES.URBAN : VEG_TYPES.DECIDUOUS_FOREST;
      vegType[i] = isUrban ? VEG_TYPES.URBAN : VEG_TYPES.DECIDUOUS_FOREST;
      vegAge[i] = isUrban ? 0 : 35;
      soilIdx[i] = isUrban ? 1 : 0;
      initH[i] = x === 2 && y === 4 ? 0.35 : 0;
    }
  }

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'test-roundtrip',
    name: { en: 'Test Roundtrip', de: 'Test-Roundtrip' },
    description: { en: 'Unit test scenario', de: 'Unit-Test-Szenario' },
    grid,
    season: 'autumn',
    soilTemplates: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
    soilProfiles: [DEFAULT_SOIL_PROFILES.urbanCatchment!.layers],
    rasters: {
      elevationB64: encodeFloat32Base64(z),
      landuseRle: encodeUint8Rle(landuse),
      vegTypeRle: encodeUint8Rle(vegType),
      vegAgeRle: encodeFloat32Rle(vegAge),
      soilProfileIndexRle: encodeUint8Rle(soilIdx),
      initialDepthB64: encodeFloat32Base64(initH),
      barriersX: [{ x: 8, y: 4, crestM: 14.25 }],
      barriersY: [{ x: 5, y: 8, crestM: 13.75 }],
    },
    boundaries: [
      { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' },
    ],
    gauges: [
      { id: 'g1', labelKey: 'gauge.main', cellsA: [12, 1], cellsB: [12, 14] },
    ],
    hyetograph: createUniformStorm(1800, 36, 17),
    waterTableInit: { enabled: false, depthBelowSurfaceM: 1.5 },
    provenance: { source: 'procedural', manualEditsApplied: true },
  };
}

describe('rasterEncoding', () => {
  it('roundtrips large 256x256 Float32Arrays bit-exactly through chunked Base64', () => {
    const n = 256 * 256;
    const src = new Float32Array(n);
    for (let i = 0; i < n; i++) src[i] = Math.fround(Math.sin(i * 0.013) * 120.5 + 45.25);
    const encoded = encodeFloat32Base64(src);
    const decoded = decodeFloat32Base64(encoded, n);
    expect(decoded.length).toBe(n);
    for (let i = 0; i < n; i++) expect(decoded[i]).toBe(src[i]);
  });

  it('roundtrips Uint8 and Float32 RLE arrays exactly', () => {
    const u8 = new Uint8Array([0, 0, 0, 5, 5, 1, 7, 7, 7, 7]);
    expect(Array.from(decodeUint8Rle(encodeUint8Rle(u8), u8.length))).toEqual(Array.from(u8));

    const f32 = new Float32Array([0, 0, 12.5, 12.5, 12.5, 45]);
    expect(Array.from(decodeFloat32Rle(encodeFloat32Rle(f32), f32.length))).toEqual(Array.from(f32));
  });
});

describe('ScenarioFileV1 codec & arena hydration', () => {
  it('performs lossless JSON serialize -> deserialize roundtrip', () => {
    const scenario = makeTestScenario();
    const json = serializeScenario(scenario);
    const parsed = deserializeScenario(json);
    expect(parsed).toEqual(scenario);
  });

  it('hydrates arena, extracts back to ScenarioFileV1, and re-hydrates identically', () => {
    const scenario = makeTestScenario();
    const { arena: a1 } = hydrateScenarioToArena(scenario);

    expect(a1.barrierX[barrierXIndex(16, 8, 4)]).toBe(14.25);
    expect(a1.barrierY[barrierYIndex(16, 5, 8)]).toBe(13.75);
    expect(a1.h[4 * 16 + 2]).toBeCloseTo(0.35, 6);
    expect(a1.layerMatId[layerIndex(a1.cellCount, 0, 0)]).toBe(SOIL_MATERIAL_IDS.LOAM);
    expect(a1.layerMatId[layerIndex(a1.cellCount, 0, 8 * 16)]).toBe(SOIL_MATERIAL_IDS.URBAN_SEALED);

    const extracted = extractScenarioFromArena(a1, {
      id: scenario.id,
      name: scenario.name,
      description: scenario.description,
      season: scenario.season,
      boundaries: scenario.boundaries,
      gauges: scenario.gauges,
      hyetograph: scenario.hyetograph,
      waterTableInit: scenario.waterTableInit,
      provenance: scenario.provenance,
    });
    const roundtripped = deserializeScenario(serializeScenario(extracted));
    const { arena: a2 } = hydrateScenarioToArena(roundtripped);

    expect(Array.from(a2.z)).toEqual(Array.from(a1.z));
    expect(Array.from(a2.h)).toEqual(Array.from(a1.h));
    expect(Array.from(a2.landuseId)).toEqual(Array.from(a1.landuseId));
    expect(Array.from(a2.vegType)).toEqual(Array.from(a1.vegType));
    expect(Array.from(a2.vegAge)).toEqual(Array.from(a1.vegAge));
    expect(Array.from(a2.layerMatId)).toEqual(Array.from(a1.layerMatId));
    expect(Array.from(a2.layerDz)).toEqual(Array.from(a1.layerDz));
    expect(Array.from(a2.barrierX)).toEqual(Array.from(a1.barrierX));
    expect(Array.from(a2.barrierY)).toEqual(Array.from(a1.barrierY));
  });

  it('extracts a post-simulation arena cleanly even when soil moisture varies per cell', () => {
    const scenario = makeTestScenario();
    const { arena } = hydrateScenarioToArena(scenario);
    const engine = new SimEngine({
      arena,
      boundaries: scenario.boundaries,
      gauges: scenario.gauges,
      hyetograph: scenario.hyetograph,
      season: scenario.season,
    });
    engine.advance(30);

    const saved = extractScenarioFromArena(arena, {
      id: 'post-sim-save',
      name: scenario.name,
      description: scenario.description,
      season: scenario.season,
      boundaries: scenario.boundaries,
      gauges: scenario.gauges,
      hyetograph: scenario.hyetograph,
      waterTableInit: { enabled: false, depthBelowSurfaceM: 1.5 },
    });
    const reparsed = deserializeScenario(serializeScenario(saved));
    expect(reparsed.id).toBe('post-sim-save');
    expect(reparsed.soilProfiles?.length).toBe(1);
    engine.dispose();
  });

  it('rejects malformed JSON and invalid ScenarioFileV1 fields strictly', () => {
    expect(() => deserializeScenario('{bad json')).toThrow(SyntaxError);

    const valid = makeTestScenario();
    expect(() => validateScenarioFileV1({ ...valid, schemaVersion: 2 })).toThrow(RangeError);
    expect(() => validateScenarioFileV1({ ...valid, season: 'monsoon' })).toThrow(RangeError);
    expect(() => validateScenarioFileV1({ ...valid, grid: { ...valid.grid, nx: 15 } })).toThrow(RangeError);
    expect(() =>
      validateScenarioFileV1({ ...valid, rasters: { ...valid.rasters, elevationB64: 'not-valid-base64!!!' } }),
    ).toThrow(RangeError);
    expect(() =>
      validateScenarioFileV1({ ...valid, rasters: { ...valid.rasters, landuseRle: [0, 10] } }),
    ).toThrow(RangeError);
    expect(() =>
      validateScenarioFileV1({ ...valid, rasters: { ...valid.rasters, barriersX: [{ x: 99, y: 0, crestM: 10 }] } }),
    ).toThrow(RangeError);

    const badDepth = new Float32Array(256);
    badDepth[3] = -0.1;
    expect(() =>
      validateScenarioFileV1({
        ...valid,
        rasters: { ...valid.rasters, initialDepthB64: encodeFloat32Base64(badDepth) },
      }),
    ).toThrow(RangeError);
  });

  it('enforces full trust-boundary validation for enums, v2Data structure, upper bounds, and compileBoundaries', () => {
    const valid = makeTestScenario();

    // 1. Boundary enums (type & side) + direct compileBoundaries guard
    expect(() => validateScenarioFileV1({ ...valid, boundaries: [{ side: 'W', rangeStart: 0, rangeEnd: 4, type: 'inflw', series: [{ tSec: 0, value: 50 }] }] })).toThrow(RangeError);
    expect(() => validateScenarioFileV1({ ...valid, boundaries: [{ side: 'NW', rangeStart: 0, rangeEnd: 4, type: 'open' }] })).toThrow(RangeError);
    expect(() => compileBoundaries(valid.grid, [{ side: 'W', rangeStart: 0, rangeEnd: 4, type: 'inflw' as unknown as 'inflow' }])).toThrow(RangeError);

    // 2. v2Data structure, enums, string IDs, finite numbers, integer grid coords
    const badV2TypeCases: unknown[] = [
      { buildings: [], defences: null },
      { buildings: [], defences: [{ id: 42, kind: 'levee', crestM: 12, cells: [[2, 2]] }] },
      { buildings: null, defences: [] },
    ];
    for (const v2Data of badV2TypeCases) expect(() => validateScenarioFileV1({ ...valid, v2Data })).toThrow(TypeError);

    const badV2RangeCases: unknown[] = [
      { buildings: [], defences: [{ id: 'd1', kind: 'seawall', crestM: 12, cells: [[2, 2]] }] },
      { buildings: [], defences: [{ id: 'd1', kind: 'levee', crestM: Number.NaN, cells: [[2, 2]] }] },
      { buildings: [], defences: [{ id: 'd1', kind: 'levee', crestM: 12, cells: [[1.5, 2]] }] },
      { buildings: [], defences: [{ id: 'd1', kind: 'levee', crestM: 12, cells: [[99, 2]] }] },
      { buildings: [], defences: [{ id: 'd1', kind: 'levee', crestM: 12, cells: [[2, 2]], faces: [{ axis: 'z', x: 2, y: 2, crestM: 12 }] }] },
      { buildings: [{ id: 1, footprintCells: [[2, 2]], floorElevationM: 10, stories: 2, occupancy: 'castle' }], defences: [] },
      { buildings: [{ id: 1, footprintCells: [[16, 2]], floorElevationM: 10, stories: 2, occupancy: 'residential' }], defences: [] },
    ];
    for (const v2Data of badV2RangeCases) expect(() => validateScenarioFileV1({ ...valid, v2Data })).toThrow(RangeError);

    // Valid v2Data with faces passes cleanly
    expect(() =>
      validateScenarioFileV1({
        ...valid,
        v2Data: {
          buildings: [{ id: 1, footprintCells: [[2, 2]], floorElevationM: 10, stories: 2, occupancy: 'residential' }],
          defences: [{ id: 'd1', kind: 'levee', crestM: 12, cells: [[8, 4]], faces: [{ axis: 'x', x: 8, y: 4, crestM: 12.2 }] }],
          snowInitMm: 25,
        },
      }),
    ).not.toThrow();

    // 3. Upper bounds: spinUpSteps <= 500, segments <= 2000, duration <= 30d, thicknessM <= 50, vegAge <= 500, strings <= 200
    const badBoundPatches: Array<Record<string, unknown>> = [
      { waterTableInit: { ...valid.waterTableInit, spinUpSteps: 501 } },
      { hyetograph: { segments: Array.from({ length: 2001 }, () => ({ durationSec: 60, intensityMmPerHr: 1, tempC: 15 })) } },
      { hyetograph: { segments: [{ durationSec: 31 * 86_400, intensityMmPerHr: 5, tempC: 15 }] } },
      { soilTemplates: valid.soilTemplates.map((l, idx) => (idx === 0 ? { ...l, thicknessM: 55 } : l)) },
      { rasters: { ...valid.rasters, vegAgeRle: [501, valid.grid.nx * valid.grid.ny] } },
      { id: 'x'.repeat(201) },
      { gauges: [{ id: 'g1', labelKey: 'k'.repeat(201), cellsA: [1, 1], cellsB: [1, 4] }] },
      { provenance: { source: 'open-data', crs: 'c'.repeat(201), manualEditsApplied: false } },
    ];
    for (const patch of badBoundPatches) expect(() => validateScenarioFileV1({ ...valid, ...patch })).toThrow(RangeError);
  });
});
