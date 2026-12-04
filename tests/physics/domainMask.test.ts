import { describe, expect, it } from 'vitest';
import { type BoundarySpec, type ComputeBackend } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import { createGridConfig, createSimStateArena, type SimStateArena } from '../../src/core/state/arena';
import { installDomainMask } from '../../src/core/state/domainMask';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { encodeUint8Rle } from '../../src/io/rasterEncoding';
import { encodeScenarioDomain } from '../../src/io/scenarioDomain';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { buildFlowGrid, upstreamMask } from '../../src/io/openData/catchmentDelineation';
import { applyCatchmentToScenario, computeCatchmentOutlet } from '../../src/io/openData/catchmentOutlet';
import { normalizedToCellPolygon, rasterizePolygonMask } from '../../src/io/polygonMask';
import { buildBlankScenario } from '../../src/presets/blankScenario';
import { createPresetScenario } from '../../src/presets/presetRegistry';

/**
 * Session 25.1 — map domain mask. Contracts:
 *  - an all-inside mask is bit-identical to no mask,
 *  - with a mask, TypeScript and WebAssembly stay bit-identical,
 *  - outside cells never hold water, mass stays conserved (< 1e-6) for wall and open outlines.
 */
const FIELDS = ['h', 'qx', 'qy', 'layerTheta', 'canopyStorage', 'snowSwe', 'cumInfil', 'activeTiles'] as const;

function bitDiffs(a: SimStateArena, b: SimStateArena): number {
  let d = 0;
  for (const f of FIELDS) { const x = a[f]; const y = b[f]; for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) d++; }
  return d;
}

function engineFor(s: ScenarioFileV1, arena: SimStateArena, backend: ComputeBackend): SimEngine {
  const snowRef = s.v2Data?.snowRefElevationM;
  return new SimEngine({
    arena, boundaries: s.boundaries, gauges: s.gauges, hyetograph: s.hyetograph, season: s.season,
    buildings: s.v2Data?.buildings ?? [], ...(snowRef !== undefined ? { snowParams: { refElevationM: snowRef } } : {}),
    backend, syncVegetationOnInit: false,
  });
}

/** Irregular "leaf" outline in normalized coordinates (touches the east edge so rivers can reach the outlet). */
const LEAF: ReadonlyArray<readonly [number, number]> = [
  [0.08, 0.30], [0.30, 0.08], [0.62, 0.12], [1.0, 0.35], [1.0, 0.70], [0.70, 0.92], [0.35, 0.86], [0.12, 0.62],
];

function withDomain(s: ScenarioFileV1, edge: 'wall' | 'outfall', outline = LEAF): ScenarioFileV1 {
  const { nx, ny } = s.grid;
  const mask = rasterizePolygonMask(nx, ny, normalizedToCellPolygon(outline, nx, ny));
  const domain = encodeScenarioDomain(mask, edge);
  if (!domain) throw new Error('expected a partial mask');
  return { ...s, domain };
}

function outsideStaysEmpty(arena: SimStateArena): boolean {
  const st = arena.domain.state!;
  for (let i = 0; i < arena.cellCount; i++) {
    if (st.mask[i] === 1) continue;
    if (arena.h[i] !== 0 || arena.canopyStorage[i] !== 0 || arena.snowSwe[i] !== 0) return false;
    for (let k = 0; k < arena.config.nLayers; k++) if (arena.layerTheta[k * arena.cellCount + i] !== 0) return false;
  }
  return true;
}

function runPair(s: ScenarioFileV1, simSec: number, dtMax = 2) {
  const runtime = createWasmSweRuntime(s.grid)!;
  const ta = hydrateScenarioToArena(s).arena;
  const wa = hydrateScenarioToArena(s, { allocator: runtime.allocator }).arena;
  const backend = new WasmSweBackend(runtime);
  const cpu = engineFor(s, ta, new CpuTsBackend());
  const wasm = engineFor(s, wa, backend);
  expect(backend.isAccelerating(wa)).toBe(true);
  let steps = 0;
  while (cpu.getSimTimeSec() < simSec) {
    const rc = cpu.step(dtMax, { reconcileMassBalance: steps % 25 === 0 });
    const rw = wasm.step(dtMax, { reconcileMassBalance: steps % 25 === 0 });
    expect(Object.is(rc.dtUsedSec, rw.dtUsedSec)).toBe(true);
    steps++;
  }
  return { cpu, wasm, ta, wa, steps };
}

describe('Session 25.1 — map domain mask', () => {
  it('an all-inside mask is bit-identical to an unmasked map (installs nothing)', () => {
    const base = createPresetScenario('pi5-valley-256', { nx: 48, ny: 48, dx: 5 });
    const full: ScenarioFileV1 = { ...base, domain: { maskRle: encodeUint8Rle(new Uint8Array(48 * 48).fill(1)), edge: 'wall' } };
    const a = hydrateScenarioToArena(base).arena;
    const b = hydrateScenarioToArena(full).arena;
    expect(b.domain.state).toBeNull();
    const ea = engineFor(base, a, new CpuTsBackend());
    const eb = engineFor(full, b, new CpuTsBackend());
    while (ea.getSimTimeSec() < 900) { ea.step(2); eb.step(2); }
    expect(bitDiffs(a, b)).toBe(0);
    expect(eb.getHydroDiagnostics().massBalance.cumOutflowM3).toBe(ea.getHydroDiagnostics().massBalance.cumOutflowM3);
    expect(Array.from(b.barrierX).every((v, i) => Object.is(v, a.barrierX[i]))).toBe(true);
  }, 60_000);

  it.each([
    ['pi5-valley-256', 'wall'], ['pi5-valley-256', 'outfall'],
    ['floodplain-levee', 'wall'], ['alpine-rain-on-snow', 'outfall'],
  ] as const)('preset %s with a %s outline: TypeScript and WebAssembly stay bit-identical', (id, edge) => {
    const s = withDomain(createPresetScenario(id, { nx: 48, ny: 48, dx: 5 }), edge);
    const { cpu, wasm, ta, wa, steps } = runPair(s, 600);
    expect(steps).toBeGreaterThan(20);
    expect(bitDiffs(ta, wa)).toBe(0);
    const lc = cpu.getHydroDiagnostics().massBalance; const lw = wasm.getHydroDiagnostics().massBalance;
    expect(lw.cumOutflowM3).toBe(lc.cumOutflowM3);
    expect(lw.cumRainM3).toBe(lc.cumRainM3);
    expect(computeThroughputMassError(lc)).toBeLessThan(1e-6);
    expect(outsideStaysEmpty(ta)).toBe(true);
  }, 90_000);

  it('rain falls only on the map: booked rain = inside cells × depth', () => {
    const s = withDomain(buildBlankScenario({ widthM: 256, lengthM: 256, cellSizeM: 4, terrain: 'flat' }), 'wall');
    const arena = hydrateScenarioToArena(s).arena;
    const eng = engineFor(s, arena, new CpuTsBackend());
    eng.advance(1800);
    const mb = eng.getHydroDiagnostics().massBalance;
    const inside = arena.domain.state!.insideCount;
    expect(inside).toBeLessThan(arena.cellCount);
    const rainDepthM = mb.cumRainM3 / (inside * 16);
    const allCellsRain = mb.cumRainM3 / (arena.cellCount * 16);
    expect(rainDepthM).toBeGreaterThan(0);
    expect(allCellsRain).toBeLessThan(rainDepthM);
    expect(computeThroughputMassError(mb)).toBeLessThan(1e-6);
    expect(outsideStaysEmpty(arena)).toBe(true);
  }, 60_000);

  it('wall outline: a perched lake inside a sloping map is held and stays at rest (C-property)', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2 });
    const arena = createSimStateArena(cfg);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) arena.z[y * 32 + x] = 5 - 0.1 * x; // slopes east
    const mask = rasterizePolygonMask(32, 32, [[6, 6], [26, 6], [26, 26], [6, 26]]);
    installDomainMask(arena, mask, 'wall');
    for (let i = 0; i < arena.cellCount; i++) if (mask[i] === 1) arena.h[i] = Math.max(0, 4.0 - arena.z[i]!); // flat level 4.0 m, dry shore in the west
    const eng = new SimEngine({ arena, backend: new CpuTsBackend(), enableSubsurface: false, enableEt: false, enableVegetation: false });
    eng.advance(120);
    let maxQ = 0; let minEta = Infinity; let maxEta = -Infinity;
    for (let i = 0; i < arena.cellCount; i++) {
      if (mask[i] !== 1) continue;
      maxQ = Math.max(maxQ, Math.abs(arena.qx[i]!), Math.abs(arena.qy[i]!));
      if (arena.h[i]! <= 0) continue;
      const eta = arena.z[i]! + arena.h[i]!;
      minEta = Math.min(minEta, eta); maxEta = Math.max(maxEta, eta);
    }
    expect(maxQ).toBeLessThan(1e-9);
    expect(maxEta - minEta).toBeLessThan(1e-5);
    expect(eng.getHydroDiagnostics().massBalance.cumOutflowM3).toBe(0);
    expect(outsideStaysEmpty(arena)).toBe(true);
  });

  it('open outline: water flows out where the terrain falls away and is booked as outflow', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2 });
    const arena = createSimStateArena(cfg);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) arena.z[y * 32 + x] = 5 - 0.1 * x;
    const mask = rasterizePolygonMask(32, 32, [[6, 6], [26, 6], [26, 26], [6, 26]]);
    installDomainMask(arena, mask, 'outfall');
    for (let i = 0; i < arena.cellCount; i++) if (mask[i] === 1) arena.h[i] = 0.5;
    const eng = new SimEngine({ arena, backend: new CpuTsBackend(), enableSubsurface: false, enableEt: false, enableVegetation: false });
    eng.advance(600);
    const mb = eng.getHydroDiagnostics().massBalance;
    expect(mb.cumOutflowM3).toBeGreaterThan(0.5 * 400 * 4 * 0.5);
    expect(computeThroughputMassError(mb)).toBeLessThan(1e-6);
    expect(outsideStaysEmpty(arena)).toBe(true);
  });

  it('inflow boundaries on outside edge cells deliver nothing; inside cells still receive inflow', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2 });
    const mk = (rangeStart: number, rangeEnd: number) => {
      const arena = createSimStateArena(cfg);
      installDomainMask(arena, rasterizePolygonMask(32, 32, [[0, 8], [32, 8], [32, 24], [0, 24]]), 'wall');
      const boundaries: BoundarySpec[] = [{ side: 'W', rangeStart, rangeEnd, type: 'inflow', series: [{ tSec: 0, value: 1 }] }];
      const eng = new SimEngine({ arena, boundaries, backend: new CpuTsBackend(), enableSubsurface: false, enableEt: false });
      eng.advance(60);
      return { arena, mb: eng.getHydroDiagnostics().massBalance };
    };
    const outside = mk(0, 5);
    expect(outside.mb.cumInflowM3).toBe(0);
    expect(outsideStaysEmpty(outside.arena)).toBe(true);
    const mixed = mk(4, 12);
    expect(mixed.mb.cumInflowM3).toBeCloseTo(60, 6);
    expect(computeThroughputMassError(mixed.mb)).toBeLessThan(1e-6);
    expect(outsideStaysEmpty(mixed.arena)).toBe(true);
  });

  it.each(['pi5-valley-256', 'floodplain-levee'] as const)(
    'Session 25.2 — computed catchment of %s (wall divide + open outlet cells): TypeScript and WebAssembly stay bit-identical',
    (id) => {
      const base = createPresetScenario(id, { nx: 48, ny: 48, dx: 5 });
      const z = hydrateScenarioToArena(base).arena.z;
      const grid = buildFlowGrid(z, 48, 48);
      let outlet = -1;
      for (let y = 3; y < 45; y++) for (let x = 3; x < 45; x++) {
        const i = y * 48 + x;
        if (outlet < 0 || grid.acc[i]! > grid.acc[outlet]!) outlet = i;
      }
      const mask = upstreamMask(grid, outlet);
      const out = computeCatchmentOutlet(grid, mask);
      expect(out.outletCells.length).toBeGreaterThan(0);
      const s = applyCatchmentToScenario(base, mask, out);
      expect(s.domain?.outletCells?.length).toBe(out.outletCells.length);
      const { cpu, wasm, ta, wa, steps } = runPair(s, 600);
      expect(steps).toBeGreaterThan(20);
      expect(bitDiffs(ta, wa)).toBe(0);
      const lc = cpu.getHydroDiagnostics().massBalance; const lw = wasm.getHydroDiagnostics().massBalance;
      expect(lw.cumOutflowM3).toBe(lc.cumOutflowM3);
      expect(computeThroughputMassError(lc)).toBeLessThan(1e-6);
      expect(outsideStaysEmpty(ta)).toBe(true);
    }, 90_000);
});
