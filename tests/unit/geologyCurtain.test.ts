import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import {
  buildGeologyCurtainGeometry,
  computeCurtainColumnBottomY,
  computeCurtainEdgeLayouts,
  DEFAULT_CURTAIN_EXAGGERATION,
  GEOLOGY_CURTAIN_PLUGIN_ID,
  GeologyCurtain,
  resolveCurtainLayerAtDepth,
  updateGeologyCurtainElevations,
} from '../../src/renderer/geologyCurtain';
import { getQualityPreset } from '../../src/renderer/rendererContracts';
import { cellToWorldXZ, createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import {
  collectFrameTransferables,
  FrameBufferPool,
  packEdgeLayerDepths,
  packRenderFrame,
} from '../../src/worker/framePacker';

describe('GeologyCurtain geometry, stratigraphy depth mapping, and outward winding', () => {
  it('aligns top vertices watertightly, sets per-column bottomY = topY - depth*exaggeration, and keeps outward CCW winding', () => {
    const nx = 8;
    const ny = 6;
    const dx = 2;
    const nLayers = 6;
    const metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    const totalCols = 2 * (nx + ny);
    const elevation = new Float32Array(nx * ny);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        elevation[y * nx + x] = 10 + x * 0.8 + y * 0.5;
      }
    }

    // Variable soil column depths across border columns (6.5 m on even cols, 4.0 m on odd cols)
    const edgeLayerDepthM = new Float32Array(totalCols * nLayers);
    const dzEven = [0.2, 0.3, 0.5, 1.0, 1.5, 3.0]; // sum = 6.5 m
    const dzOdd = [0.15, 0.25, 0.4, 0.7, 1.0, 1.5]; // sum = 4.0 m
    for (let c = 0; c < totalCols; c++) {
      const dz = c % 2 === 0 ? dzEven : dzOdd;
      let acc = 0;
      for (let l = 0; l < nLayers; l++) {
        acc += dz[l]!;
        edgeLayerDepthM[l * totalCols + c] = acc;
      }
    }

    const geom = buildGeologyCurtainGeometry(metrics, elevation, {
      edgeLayerDepthM,
      layerCount: nLayers,
      curtainExaggeration: DEFAULT_CURTAIN_EXAGGERATION,
    });
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
    const meta = geom.getAttribute('aCurtainMeta') as THREE.BufferAttribute;
    const index = geom.getIndex()!;

    expect(DEFAULT_CURTAIN_EXAGGERATION).toBe(3);
    expect(pos.count).toBe(totalCols * 2);
    expect(index.count).toBe(6 * (2 * (nx - 1) + 2 * (ny - 1)));

    const layouts = computeCurtainEdgeLayouts(nx, ny);
    expect(layouts.map((l) => [l.edge, l.colStart, l.colCount])).toEqual([
      ['north', 0, nx],
      ['east', nx, ny],
      ['south', nx + ny, nx],
      ['west', 2 * nx + ny, ny],
    ]);

    for (const layout of layouts) {
      const colMax = layout.colStart + layout.colCount - 1;
      for (let i = 0; i < layout.colCount; i++) {
        const col = layout.colStart + i;
        const cx = layout.edge === 'north' || layout.edge === 'south' ? i : layout.edge === 'east' ? nx - 1 : 0;
        const cy = layout.edge === 'north' ? 0 : layout.edge === 'south' ? ny - 1 : i;
        const [wx, wz] = cellToWorldXZ(metrics, cx, cy);
        const expectedTopY = elevation[cy * nx + cx]!;
        const expectedDepth = col % 2 === 0 ? 6.5 : 4.0;
        const expectedBotY = computeCurtainColumnBottomY(expectedTopY, expectedDepth, DEFAULT_CURTAIN_EXAGGERATION);

        const vTop = col * 2;
        const vBot = vTop + 1;
        expect(pos.getX(vTop)).toBeCloseTo(wx, 5);
        expect(pos.getY(vTop)).toBeCloseTo(expectedTopY, 5);
        expect(pos.getZ(vTop)).toBeCloseTo(wz, 5);
        expect(pos.getY(vBot)).toBeCloseTo(expectedBotY, 5);
        expect(expectedTopY - pos.getY(vBot)).toBeCloseTo(expectedDepth * 3, 5);

        expect(uv.getX(vTop)).toBeCloseTo((col + 0.5) / totalCols, 6);
        expect(uv.getY(vTop)).toBe(0);
        expect(uv.getY(vBot)).toBe(1);

        expect(meta.getX(vTop)).toBe(col);
        expect(meta.getY(vTop)).toBe(layout.colStart);
        expect(meta.getZ(vTop)).toBe(colMax);
        expect(meta.getW(vTop)).toBeCloseTo(expectedTopY, 5);
        expect(meta.getW(vBot)).toBeCloseTo(expectedTopY, 5);
      }
    }

    // Verify geometric cross-product winding of EVERY triangle points strictly outward
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const faceNormal = new THREE.Vector3();
    const normalAttr = geom.getAttribute('normal') as THREE.BufferAttribute;

    for (let t = 0; t < index.count; t += 3) {
      const i0 = index.getX(t);
      const i1 = index.getX(t + 1);
      const i2 = index.getX(t + 2);
      a.fromBufferAttribute(pos, i0);
      b.fromBufferAttribute(pos, i1);
      c.fromBufferAttribute(pos, i2);
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      faceNormal.crossVectors(ab, ac).normalize();

      const expectedNormal = new THREE.Vector3().fromBufferAttribute(normalAttr, i0);
      expect(faceNormal.dot(expectedNormal)).toBeGreaterThan(0.999);
    }

    // In-place elevation & exaggeration update shifts top and per-column bottom accurately
    elevation.fill(25);
    const minBotY = updateGeologyCurtainElevations(geom, metrics, elevation, {
      edgeLayerDepthM,
      layerCount: nLayers,
      curtainExaggeration: 2,
    });
    expect(pos.getY(0)).toBeCloseTo(25, 5);
    expect(pos.getY(1)).toBeCloseTo(25 - 6.5 * 2, 5);
    expect(pos.getY(3)).toBeCloseTo(25 - 4.0 * 2, 5);
    expect(minBotY).toBeCloseTo(25 - 6.5 * 2, 5);
    geom.dispose();
  });

  it('maps visual depths via resolveCurtainLayerAtDepth() onto true non-uniform soil horizons', () => {
    // Realistic steep-gorge stratigraphy: 0.15, 0.25, 0.60, 1.00, 2.00, 3.00 m -> cumulative [0.15, 0.40, 1.00, 2.00, 4.00, 7.00]
    const totalCols = 4;
    const nLayers = 6;
    const cumDepths = new Float32Array(totalCols * nLayers);
    const col1Bottoms = [0.15, 0.4, 1.0, 2.0, 4.0, 7.0];
    for (let l = 0; l < nLayers; l++) cumDepths[l * totalCols + 1] = col1Bottoms[l]!;

    // At 3x exaggeration: topsoil [0, 0.15m] occupies visual depth [0, 0.45m]
    const midTopsoil = resolveCurtainLayerAtDepth(cumDepths, 1, totalCols, nLayers, 0.225, 3);
    expect(midTopsoil.layerIndex).toBe(0);
    expect(midTopsoil.nextLayerIndex).toBe(1);
    expect(midTopsoil.localFraction).toBeCloseTo(0.5, 5);
    expect(midTopsoil.physicalDepthM).toBeCloseTo(0.075, 5);
    expect(midTopsoil.beyondColumn).toBe(false);

    // Visual depth 0.90m at 3x -> physical 0.30m -> inside Layer 1 [0.15, 0.40] at fraction (0.30-0.15)/0.25 = 0.60
    const inLayer1 = resolveCurtainLayerAtDepth(cumDepths, 1, totalCols, nLayers, 0.9, 3);
    expect(inLayer1.layerIndex).toBe(1);
    expect(inLayer1.localFraction).toBeCloseTo(0.6, 5);
    expect(inLayer1.beyondColumn).toBe(false);

    // Visual depth 16.5m at 3x -> physical 5.5m -> inside Layer 5 [4.0, 7.0] at fraction 0.5
    const inBedrock = resolveCurtainLayerAtDepth(cumDepths, 1, totalCols, nLayers, 16.5, 3);
    expect(inBedrock.layerIndex).toBe(5);
    expect(inBedrock.localFraction).toBeCloseTo(0.5, 5);
    expect(inBedrock.beyondColumn).toBe(false);

    // Beyond column bottom (physical 7.5m > 7.0m) -> flagged beyondColumn for neutral bedrock shading
    const beyond = resolveCurtainLayerAtDepth(cumDepths, 1, totalCols, nLayers, 22.5, 3);
    expect(beyond.layerIndex).toBe(5);
    expect(beyond.beyondColumn).toBe(true);
  });
});

describe('GeologyCurtain RendererLayerPlugin live RGBA + R32F depth transfer & lifecycle', () => {
  it('consumes live edgeCurtainRgba and one-shot edgeLayerDepthM safely across Transferable detachment and grid resizes', () => {
    const scenario = buildPi5ValleyScenario({ nx: 32, ny: 16, dx: 2 });
    const { arena } = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(arena.config);
    const curtain = new GeologyCurtain();
    expect(curtain.id).toBe(GEOLOGY_CURTAIN_PLUGIN_ID);
    expect(curtain.getCurtainExaggeration()).toBe(3);

    // Verify packEdgeLayerDepths matches arena layerDz directly
    const expectedCols = 2 * (32 + 16);
    const checkDepths = new Float32Array(expectedCols * arena.config.nLayers);
    packEdgeLayerDepths(arena, checkDepths);
    const col0Sum = Array.from({ length: arena.config.nLayers }, (_, l) =>
      arena.layerDz[layerIndex(arena.cellCount, l, 0)]!,
    ).reduce((a, b) => a + b, 0);
    expect(checkDepths[(arena.config.nLayers - 1) * expectedCols]).toBeCloseTo(col0Sum, 5);

    // Frame 0 with terrain + one-shot edgeLayerDepthM + initial edgeCurtainRgba
    const slot0 = pool.acquire()!;
    const packed0 = packRenderFrame(arena, slot0, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });
    expect(packed0.edgeLayerDepthM?.length).toBe(expectedCols * arena.config.nLayers);
    const frame0 = structuredClone(packed0, { transfer: collectFrameTransferables(packed0) });
    curtain.applyFrame(frame0);

    expect(curtain.getLayerCount()).toBe(arena.config.nLayers);
    expect(curtain.getMetrics()?.nx).toBe(32);
    expect(curtain.getMetrics()?.ny).toBe(16);
    expect(curtain.getLayerDepthTextureData()[(arena.config.nLayers - 1) * expectedCols]).toBeCloseTo(col0Sum, 5);

    const pos0 = curtain.getCurtainGeometry()!.getAttribute('position') as THREE.BufferAttribute;
    expect(pos0.getY(0) - pos0.getY(1)).toBeCloseTo(col0Sum * 3, 4);

    // Changing exaggeration updates bottom vertex Y immediately
    curtain.setCurtainExaggeration(5);
    expect(curtain.getCurtainExaggeration()).toBe(5);
    expect(pos0.getY(0) - pos0.getY(1)).toBeCloseTo(col0Sum * 5, 4);

    const satAlphaBefore = curtain.getCurtainTextureData()[3]!;

    // Saturate North-edge cell (0, 0) layer 0 completely and pack Frame 1 without terrain (no edgeLayerDepthM)
    const l0Idx = layerIndex(arena.cellCount, 0, 0);
    arena.layerTheta[l0Idx] = arena.layerPorosity[l0Idx]!;
    const slot1 = pool.acquire()!;
    const packed1 = packRenderFrame(arena, slot1, {
      simTimeSec: 5,
      terrainRevision: 1,
      includeTerrain: false,
    });
    expect(packed1.edgeLayerDepthM).toBeUndefined();
    const frame1 = structuredClone(packed1, { transfer: collectFrameTransferables(packed1) });
    curtain.applyFrame(frame1);

    // Alpha channel encodes theta / phi -> must now be 255 while cached layerDepthsM stays intact
    expect(curtain.getCurtainTextureData()[3]).toBe(255);
    expect(curtain.getCurtainTextureData()[3]).toBeGreaterThanOrEqual(satAlphaBefore);
    expect(curtain.getLayerDepthTextureData()[(arena.config.nLayers - 1) * expectedCols]).toBeCloseTo(col0Sum, 5);

    // Detach frame1's buffer (simulating ping-pong return) -> curtain internal texture stays intact!
    structuredClone(frame1.edgeCurtainRgba, { transfer: [frame1.edgeCurtainRgba.buffer] });
    expect(frame1.edgeCurtainRgba.buffer.byteLength).toBe(0);
    expect(curtain.getCurtainTextureData().byteLength).toBe(frame1.edgeCurtainCols * frame1.edgeCurtainRows * 4);
    expect(curtain.getCurtainTextureData()[3]).toBe(255);

    // Return frame0 to pool before acquiring slot2 for soil revision test
    expect(pool.release(frame0)).toBe(true);

    // Soil revision updates layer depths on border cell
    arena.layerDz[l0Idx] = 1.25;
    arena.layerMatId[l0Idx] = SOIL_MATERIAL_IDS.GRAVEL;
    const slot2 = pool.acquire()!;
    const frame2 = packRenderFrame(arena, slot2, {
      simTimeSec: 10,
      terrainRevision: 2,
      includeTerrain: true,
    });
    curtain.applyFrame(frame2);
    expect(curtain.getLayerDepthTextureData()[0]).toBeCloseTo(1.25, 5);

    // Rebuild seamlessly when switching to a different grid and layer count (8 layers)
    const arena8 = createSimStateArena(createGridConfig({ nx: 16, ny: 32, dx: 4, nLayers: 8 }));
    const pool8 = new FrameBufferPool(arena8.config);
    const frame8 = packRenderFrame(arena8, pool8.acquire()!, {
      simTimeSec: 0,
      terrainRevision: 3,
      includeTerrain: true,
    });
    curtain.setQualityPreset(getQualityPreset('high'));
    curtain.applyFrame(frame8);
    expect(curtain.getLayerCount()).toBe(8);
    expect(curtain.getMetrics()?.nx).toBe(16);
    expect(curtain.getMetrics()?.ny).toBe(32);

    curtain.setVisible(false);
    expect(curtain.group.visible).toBe(false);
    curtain.dispose();
    expect(curtain.getCurtainGeometry()).toBeNull();
    expect(curtain.group.children.length).toBe(0);
  });
});
