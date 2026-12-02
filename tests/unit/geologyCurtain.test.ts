import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import {
  buildGeologyCurtainGeometry,
  computeCurtainBaseY,
  computeCurtainEdgeLayouts,
  computeCurtainSkirtDepthM,
  GEOLOGY_CURTAIN_PLUGIN_ID,
  GeologyCurtain,
  updateGeologyCurtainElevations,
} from '../../src/renderer/geologyCurtain';
import { getQualityPreset } from '../../src/renderer/rendererContracts';
import { cellToWorldXZ, createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import {
  collectFrameTransferables,
  FrameBufferPool,
  packRenderFrame,
} from '../../src/worker/framePacker';

describe('GeologyCurtain geometry, UVs, outward winding, and watertight alignment', () => {
  it('aligns top vertices watertightly with TerrainMesh cell centers and enforces outward CCW normals on all 4 edges', () => {
    const nx = 8;
    const ny = 6;
    const dx = 2;
    const metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    const elevation = new Float32Array(nx * ny);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        elevation[y * nx + x] = 10 + x * 0.8 + y * 0.5;
      }
    }

    const baseY = computeCurtainBaseY(10, metrics);
    expect(computeCurtainSkirtDepthM(metrics)).toBeGreaterThanOrEqual(dx * 2);
    expect(baseY).toBeLessThan(10);

    const geom = buildGeologyCurtainGeometry(metrics, elevation, baseY);
    const totalCols = 2 * (nx + ny);
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
    const meta = geom.getAttribute('aCurtainMeta') as THREE.BufferAttribute;
    const index = geom.getIndex()!;

    expect(pos.count).toBe(totalCols * 2);
    expect(index.count).toBe(6 * (2 * (nx - 1) + 2 * (ny - 1)));

    const layouts = computeCurtainEdgeLayouts(nx, ny);
    expect(layouts.map((l) => [l.edge, l.colStart, l.colCount])).toEqual([
      ['north', 0, nx],
      ['east', nx, ny],
      ['south', nx + ny, nx],
      ['west', 2 * nx + ny, ny],
    ]);

    // Verify exact cell-center XZ, elevation Y, UVs, and no cross-edge meta bleed
    for (const layout of layouts) {
      const colMax = layout.colStart + layout.colCount - 1;
      for (let i = 0; i < layout.colCount; i++) {
        const col = layout.colStart + i;
        const cx = layout.edge === 'north' || layout.edge === 'south' ? i : layout.edge === 'east' ? nx - 1 : 0;
        const cy = layout.edge === 'north' ? 0 : layout.edge === 'south' ? ny - 1 : i;
        const [wx, wz] = cellToWorldXZ(metrics, cx, cy);
        const expectedTopY = elevation[cy * nx + cx]!;

        const vTop = col * 2;
        const vBot = vTop + 1;
        expect(pos.getX(vTop)).toBeCloseTo(wx, 5);
        expect(pos.getY(vTop)).toBeCloseTo(expectedTopY, 5);
        expect(pos.getZ(vTop)).toBeCloseTo(wz, 5);
        expect(pos.getY(vBot)).toBeCloseTo(baseY, 5);

        expect(uv.getX(vTop)).toBeCloseTo((col + 0.5) / totalCols, 6);
        expect(uv.getY(vTop)).toBe(0);
        expect(uv.getY(vBot)).toBe(1);

        expect(meta.getX(vTop)).toBe(col);
        expect(meta.getY(vTop)).toBe(layout.colStart);
        expect(meta.getZ(vTop)).toBe(colMax);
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

    // In-place elevation update raises top vertices and lowers baseY cleanly
    elevation.fill(25);
    const newBaseY = computeCurtainBaseY(25, metrics);
    updateGeologyCurtainElevations(geom, metrics, elevation, newBaseY);
    expect(pos.getY(0)).toBeCloseTo(25, 5);
    expect(pos.getY(1)).toBeCloseTo(newBaseY, 5);
    geom.dispose();
  });
});

describe('GeologyCurtain RendererLayerPlugin live RGBA transfer & lifecycle', () => {
  it('consumes live edgeCurtainRgba saturation changes safely across Transferable detachment and grid resizes', () => {
    const scenario = buildPi5ValleyScenario({ nx: 32, ny: 16, dx: 2 });
    const { arena } = hydrateScenarioToArena(scenario);
    const pool = new FrameBufferPool(arena.config);
    const curtain = new GeologyCurtain();
    expect(curtain.id).toBe(GEOLOGY_CURTAIN_PLUGIN_ID);

    // Frame 0 with terrain + initial edgeCurtainRgba
    const slot0 = pool.acquire()!;
    const packed0 = packRenderFrame(arena, slot0, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });
    const frame0 = structuredClone(packed0, { transfer: collectFrameTransferables(packed0) });
    curtain.applyFrame(frame0);

    expect(curtain.getLayerCount()).toBe(arena.config.nLayers);
    expect(curtain.getMetrics()?.nx).toBe(32);
    expect(curtain.getMetrics()?.ny).toBe(16);
    const satAlphaBefore = curtain.getCurtainTextureData()[3]!;

    // Saturate North-edge cell (0, 0) layer 0 completely and pack Frame 1 without terrain
    const l0Idx = layerIndex(arena.cellCount, 0, 0);
    arena.layerTheta[l0Idx] = arena.layerPorosity[l0Idx]!;
    const slot1 = pool.acquire()!;
    const packed1 = packRenderFrame(arena, slot1, {
      simTimeSec: 5,
      terrainRevision: 1,
      includeTerrain: false,
    });
    const frame1 = structuredClone(packed1, { transfer: collectFrameTransferables(packed1) });
    curtain.applyFrame(frame1);

    // Alpha channel encodes theta / phi -> must now be 255
    expect(curtain.getCurtainTextureData()[3]).toBe(255);
    expect(curtain.getCurtainTextureData()[3]).toBeGreaterThanOrEqual(satAlphaBefore);

    // Detach frame1's buffer (simulating ping-pong return) -> curtain internal texture stays intact!
    structuredClone(frame1.edgeCurtainRgba, { transfer: [frame1.edgeCurtainRgba.buffer] });
    expect(frame1.edgeCurtainRgba.buffer.byteLength).toBe(0);
    expect(curtain.getCurtainTextureData().byteLength).toBe(frame1.edgeCurtainCols * frame1.edgeCurtainRows * 4);
    expect(curtain.getCurtainTextureData()[3]).toBe(255);

    // Rebuild seamlessly when switching to a different grid and layer count (8 layers)
    const arena8 = createSimStateArena(createGridConfig({ nx: 16, ny: 32, dx: 4, nLayers: 8 }));
    const pool8 = new FrameBufferPool(arena8.config);
    const frame8 = packRenderFrame(arena8, pool8.acquire()!, {
      simTimeSec: 0,
      terrainRevision: 2,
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
