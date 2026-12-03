import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildFloodplainLeveeScenario } from '../../src/presets/scenarios/floodplainLevee';
import {
  computeBarrierPlacements,
  computeGaugePlacements,
  computeTreePlacements,
  INSTANCED_LAYERS_PLUGIN_ID,
  InstancedLayers,
  type BarrierSegmentSpec,
} from '../../src/renderer/instancedLayers';
import {
  computeFoliageColorHex,
  computeTreeDimensions,
  createProceduralAssetLibrary,
  disposeProceduralAssetLibrary,
} from '../../src/renderer/proceduralAssets';
import { getQualityPreset } from '../../src/renderer/rendererContracts';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  cellToWorldXZ,
  createTerrainGridMetrics,
  sampleElevationBilinear,
} from '../../src/renderer/terrainMath';
import { FrameBufferPool, packRenderFrame } from '../../src/worker/framePacker';

describe('Procedural 3D assets (proceduralAssets.ts)', () => {
  it('builds valid normalized BufferGeometries with finite unit normals and ground-seated bases', () => {
    const lib = createProceduralAssetLibrary();
    const all = Object.entries(lib) as [string, THREE.BufferGeometry][];
    expect(all.length).toBe(14);

    for (const [name, geo] of all) {
      const pos = geo.getAttribute('position');
      const norm = geo.getAttribute('normal');
      expect(pos.count, `${name} must have vertices`).toBeGreaterThanOrEqual(12);
      expect(pos.count % 3, `${name} must be triangulated`).toBe(0);
      expect(norm.count).toBe(pos.count);
      expect(geo.boundingBox).not.toBeNull();
      expect(geo.boundingSphere).not.toBeNull();

      for (let i = 0; i < pos.count; i++) {
        expect(Number.isFinite(pos.getX(i))).toBe(true);
        expect(Number.isFinite(pos.getY(i))).toBe(true);
        expect(Number.isFinite(pos.getZ(i))).toBe(true);
        const len = Math.hypot(norm.getX(i), norm.getY(i), norm.getZ(i));
        expect(len).toBeCloseTo(1, 3);
      }
    }

    // Ground-seated assets must start at y = 0 (within tiny numerical tolerance)
    expect(lib.treeTrunk.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.leveeSegment.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.leveeSegment.boundingBox!.max.y).toBeCloseTo(1, 4);
    expect(lib.floodwallSegment.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.floodwallSegment.boundingBox!.max.y).toBeCloseTo(1, 4);
    expect(lib.mobileBarrierSegment.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.mobileBarrierSegment.boundingBox!.max.y).toBeCloseTo(1, 4);
    expect(lib.retentionBasinMarker.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.retentionBasinMarker.boundingBox!.max.y).toBeCloseTo(1, 4);
    expect(lib.buildingIntact.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.buildingIntact.boundingBox!.max.y).toBeCloseTo(1, 4);
    expect(lib.buildingDamaged.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.buildingCollapsed.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.buildingCollapsed.boundingBox!.max.y).toBeLessThan(0.5);
    expect(lib.gaugePost.boundingBox!.min.y).toBeCloseTo(0, 4);
    expect(lib.gaugePost.boundingBox!.max.y).toBeCloseTo(1, 4);
    // Horizontal transect beam is centered at origin along Z in [-0.5, 0.5]
    expect(lib.gaugeBeam.boundingBox!.min.z).toBeCloseTo(-0.5, 4);
    expect(lib.gaugeBeam.boundingBox!.max.z).toBeCloseTo(0.5, 4);

    disposeProceduralAssetLibrary(lib);
  });

  it('scales tree height with stand/root age and differentiates deciduous vs coniferous seasonal phenology', () => {
    const young = computeTreeDimensions(VEG_TYPES.DECIDUOUS_FOREST, 2, 'summer', 0.5);
    const mid = computeTreeDimensions(VEG_TYPES.DECIDUOUS_FOREST, 15, 'summer', 0.5);
    const old = computeTreeDimensions(VEG_TYPES.DECIDUOUS_FOREST, 45, 'summer', 0.5);
    expect(young.heightM).toBeLessThan(mid.heightM);
    expect(mid.heightM).toBeLessThan(old.heightM);

    const decSummer = computeTreeDimensions(VEG_TYPES.DECIDUOUS_FOREST, 30, 'summer', 0.5);
    const decWinter = computeTreeDimensions(VEG_TYPES.DECIDUOUS_FOREST, 30, 'winter', 0.5);
    expect(decWinter.canopyScaleY).toBeLessThan(decSummer.canopyScaleY * 0.5);

    const conSummer = computeTreeDimensions(VEG_TYPES.CONIFEROUS_FOREST, 30, 'summer', 0.5);
    const conWinter = computeTreeDimensions(VEG_TYPES.CONIFEROUS_FOREST, 30, 'winter', 0.5);
    expect(conWinter.canopyScaleY).toBeCloseTo(conSummer.canopyScaleY, 5);

    // Deciduous autumn foliage shifts warmer (higher R relative to G) than summer green
    const summerHex = computeFoliageColorHex(VEG_TYPES.DECIDUOUS_FOREST, 'summer', 0.5);
    const autumnHex = computeFoliageColorHex(VEG_TYPES.DECIDUOUS_FOREST, 'autumn', 0.5);
    const sumR = (summerHex >> 16) & 0xff; const sumG = (summerHex >> 8) & 0xff;
    const autR = (autumnHex >> 16) & 0xff; const autG = (autumnHex >> 8) & 0xff;
    expect(sumG).toBeGreaterThan(sumR);
    expect(autR).toBeGreaterThan(autG);
  });
});

describe('Deterministic instance budgeting and terrain-aligned placement', () => {
  it('strictly enforces maxInstancedTrees across pi5/balanced/high with even spatial coverage and exact terrain Y', () => {
    const metrics = createTerrainGridMetrics(128, 128, 2);
    const cellCount = metrics.nx * metrics.ny;
    const elevation = new Float32Array(cellCount);
    const vegType = new Uint8Array(cellCount);
    const vegAge = new Float32Array(cellCount);

    for (let y = 0; y < metrics.ny; y++) {
      for (let x = 0; x < metrics.nx; x++) {
        const i = y * metrics.nx + x;
        elevation[i] = 5 + x * 0.12 + y * 0.08;
        vegType[i] = x < 64 ? VEG_TYPES.DECIDUOUS_FOREST : VEG_TYPES.CONIFEROUS_FOREST;
        vegAge[i] = 25;
      }
    }

    for (const presetId of ['pi5', 'balanced', 'high'] as const) {
      const preset = getQualityPreset(presetId);
      const placed = computeTreePlacements(elevation, vegType, vegAge, metrics, 'summer', preset.maxInstancedTrees);
      expect(placed.length).toBe(preset.maxInstancedTrees);
      expect(placed.length).toBeLessThanOrEqual(preset.maxInstancedTrees);

      // Verify spatial coverage across all 4 quadrants and exact bilinear terrain alignment
      let nw = 0; let ne = 0; let sw = 0; let se = 0;
      for (const t of placed) {
        const expectedY = sampleElevationBilinear(elevation, metrics, t.x, t.z);
        expect(t.y).toBeCloseTo(expectedY, 4);
        if (t.x < 0 && t.z < 0) nw++;
        else if (t.x >= 0 && t.z < 0) ne++;
        else if (t.x < 0 && t.z >= 0) sw++;
        else se++;
      }
      expect(nw).toBeGreaterThan(0);
      expect(ne).toBeGreaterThan(0);
      expect(sw).toBeGreaterThan(0);
      expect(se).toBeGreaterThan(0);
    }
  });

  it('aligns floodwalls, levees, and gauging station markers exactly to cell faces and terrain elevations', () => {
    const metrics = createTerrainGridMetrics(16, 16, 2);
    const elevation = new Float32Array(16 * 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) elevation[y * 16 + x] = 10 + x * 0.25 + y * 0.1;
    }

    const barriers: BarrierSegmentSpec[] = [
      { axis: 'y', x: 5, y: 8, crestM: 15.0, kind: 'levee' },
      { axis: 'x', x: 10, y: 4, crestM: 16.5, kind: 'floodwall' },
      { axis: 'y', x: 3, y: 3, crestM: 5.0, kind: 'floodwall' }, // buried -> skipped
      { axis: 'x', x: 2, y: 2, crestM: -Infinity, kind: 'levee' }, // inactive -> skipped
    ];
    const placedBarriers = computeBarrierPlacements(elevation, metrics, barriers);
    expect(placedBarriers.length).toBe(2);

    const levee = placedBarriers[0]!;
    expect(levee.kind).toBe('levee');
    expect(levee.x).toBeCloseTo((5 + 0.5) * 2 - metrics.halfW, 5);
    expect(levee.z).toBeCloseTo(8 * 2 - metrics.halfD, 5);
    expect(levee.rotationY).toBe(0);
    // True 1.0x crest elevation (crest = 15.0 => visual crest = 15.0)
    expect(levee.crestY).toBeCloseTo(15.0, 5);
    expect(levee.baseY + levee.heightM).toBeCloseTo(15.0, 5);

    const wall = placedBarriers[1]!;
    expect(wall.kind).toBe('floodwall');
    expect(wall.x).toBeCloseTo(10 * 2 - metrics.halfW, 5);
    expect(wall.z).toBeCloseTo((4 + 0.5) * 2 - metrics.halfD, 5);
    expect(wall.rotationY).toBeCloseTo(Math.PI * 0.5, 5);
    // True 1.0x crest elevation (crest = 16.5 => visual crest = 16.5)
    expect(wall.crestY).toBeCloseTo(16.5, 4);

    const { posts, beams } = computeGaugePlacements(elevation, metrics, [
      { id: 'g_transect', labelKey: 'gauge.t', cellsA: [4, 3], cellsB: [4, 11] },
      { id: 'g_point', labelKey: 'gauge.p', cellsA: [9, 9], cellsB: [9, 9] },
    ]);
    expect(posts.length).toBe(3);
    expect(beams.length).toBe(1);

    const [ax, az] = cellToWorldXZ(metrics, 4, 3);
    expect(posts[0]!.x).toBeCloseTo(ax, 5);
    expect(posts[0]!.z).toBeCloseTo(az, 5);
    expect(posts[0]!.groundY).toBeCloseTo(sampleElevationBilinear(elevation, metrics, ax, az), 5);
    expect(beams[0]!.lengthM).toBeGreaterThan(15);
  });
});

describe('InstancedLayers RendererLayerPlugin lifecycle & SceneManager integration', () => {
  it('mounts on SceneManager, populates scenario trees/barriers/gauges, re-budgets on quality change, and disposes cleanly', () => {
    const scenario = buildFloodplainLeveeScenario({ nx: 64, ny: 64, dx: 2 });
    const hydrated = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(hydrated.arena.config);
    const frame = packRenderFrame(hydrated.arena, pool.acquire()!, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });

    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    expect(manager.instancedLayers.id).toBe(INSTANCED_LAYERS_PLUGIN_ID);
    expect(manager.scene.children).toContain(manager.instancedLayers.group);

    // Configure scenario overlay (barriers + gauges + season + vegAge)
    const barriers: BarrierSegmentSpec[] = (scenario.rasters.barriersY ?? []).map((b) => ({
      axis: 'y', x: b.x, y: b.y, crestM: b.crestM, kind: 'levee',
    }));
    manager.instancedLayers.setSceneOverlay({
      season: scenario.season,
      vegType: hydrated.arena.vegType,
      vegAge: hydrated.arena.vegAge,
      barriers,
      gauges: scenario.gauges,
    });

    manager.applyFrame(frame);

    const pi5Stats = manager.instancedLayers.getStats();
    expect(pi5Stats.treeBudget).toBe(400);
    expect(pi5Stats.treeCount).toBeGreaterThan(0);
    expect(pi5Stats.treeCount).toBeLessThanOrEqual(400);
    expect(pi5Stats.leveeCount + pi5Stats.spillwaySillCount).toBe(barriers.length);
    expect(pi5Stats.spillwaySillCount).toBeGreaterThan(0);
    expect(pi5Stats.gaugePostCount).toBe(scenario.gauges.length * 2);
    expect(pi5Stats.gaugeBeamCount).toBe(scenario.gauges.length);

    // Upgrade quality preset pi5 -> high -> pi5 and verify strict instance budgeting & shadow flag
    manager.setQualityPreset('high');
    const highStats = manager.instancedLayers.getStats();
    expect(highStats.treeBudget).toBe(4000);
    expect(highStats.treeCount).toBeGreaterThan(pi5Stats.treeCount);
    expect(highStats.treeCount).toBeLessThanOrEqual(4000);
    expect(manager.instancedLayers.getMesh('treeTrunks')?.castShadow).toBe(true);

    manager.setQualityPreset('pi5');
    const backToPi5 = manager.instancedLayers.getStats();
    expect(backToPi5.treeCount).toBe(400);
    expect(manager.instancedLayers.getMesh('treeTrunks')?.castShadow).toBe(false);

    // Season change updates stats and foliage instance colors
    const decMesh = manager.instancedLayers.getMesh('deciduousCanopies')!;
    const cAutumn = new THREE.Color();
    decMesh.getColorAt(0, cAutumn);
    manager.instancedLayers.setSeason('spring');
    const cSpring = new THREE.Color();
    decMesh.getColorAt(0, cSpring);
    expect(cSpring.g).toBeGreaterThan(cSpring.r);
    expect(cAutumn.r).toBeGreaterThan(cSpring.r);

    // Standalone dispose & SceneManager dispose must clean up without throwing
    manager.dispose();
    expect(manager.instancedLayers.group.children.length).toBe(0);
    const standalone = new InstancedLayers();
    standalone.dispose();
    standalone.dispose(); // idempotent
  });
});
