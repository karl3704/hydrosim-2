import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import {
  computeBarrierPlacements,
  computeRetentionBasinPlacements,
} from '../../src/renderer/instancedLayers';
import { buildBuildingGeometry } from '../../src/renderer/buildingShapeGeometry';
import { SceneManager } from '../../src/renderer/sceneManager';
import { computeChunkPartitions } from '../../src/renderer/terrainChunks';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import {
  applySnowCoverTint,
  buildChunkSkirtGeometry,
  computeSnowCoverFactor,
  encodeSnowSweByte,
} from '../../src/renderer/terrainSkirts';
import { formatBcrBand, formatEurBand, formatEurCompact, formatSnowMm } from '../../src/ui/formatters';
import { SimController } from '../../src/ui/simController';
import { FrameBufferPool, packRenderFrame } from '../../src/worker/framePacker';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createInProcessWorkerPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime } {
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

describe('Terrain LOD skirts & live snowpack shader encoding (terrainSkirts.ts / terrainMesh.ts)', () => {
  it('builds strictly outward-facing CCW LOD skirts across all 4 chunk sides and syncs with TerrainMesh LOD', () => {
    const metrics = createTerrainGridMetrics(128, 128, 2);
    const chunks = computeChunkPartitions(metrics, 64);
    const skirt = buildChunkSkirtGeometry(chunks[0]!, metrics, 5.0);

    const pos = skirt.geometry.getAttribute('position') as THREE.BufferAttribute;
    const drop = skirt.geometry.getAttribute('aSkirtDrop') as THREE.BufferAttribute;
    expect(drop.count).toBe(pos.count);
    expect(skirt.lodIndices[1].count).toBeLessThan(skirt.lodIndices[0].count);
    expect(skirt.lodIndices[2].count).toBeLessThan(skirt.lodIndices[1].count);

    // Evaluate geometric cross-product winding of EVERY skirt triangle at LOD 0/1/2 with simulated drop Y = -aSkirtDrop
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const n = new THREE.Vector3();
    const mid = new THREE.Vector3();
    const chunkCenter = new THREE.Vector3(chunks[0]!.centerX, 0, chunks[0]!.centerZ);

    for (const idxAttr of skirt.lodIndices) {
      for (let t = 0; t < idxAttr.count; t += 3) {
        const i0 = idxAttr.getX(t);
        const i1 = idxAttr.getX(t + 1);
        const i2 = idxAttr.getX(t + 2);
        a.set(pos.getX(i0), -drop.getX(i0), pos.getZ(i0));
        b.set(pos.getX(i1), -drop.getX(i1), pos.getZ(i1));
        c.set(pos.getX(i2), -drop.getX(i2), pos.getZ(i2));
        ab.subVectors(b, a);
        ac.subVectors(c, a);
        n.crossVectors(ab, ac).normalize();
        mid.copy(a).add(b).add(c).multiplyScalar(1 / 3);
        const outwardDot = n.x * (mid.x - chunkCenter.x) + n.z * (mid.z - chunkCenter.z);
        expect(outwardDot).toBeGreaterThan(0);
      }
    }
    skirt.geometry.dispose();
  });

  it('encodes arena.snowSwe monotonically, sheds snow on steep cliffs, and updates TerrainMesh snow texture live', () => {
    expect(encodeSnowSweByte(0)).toBe(0);
    expect(encodeSnowSweByte(0.05)).toBeGreaterThan(0);
    expect(encodeSnowSweByte(0.25)).toBe(255);
    expect(encodeSnowSweByte(1.0)).toBe(255);

    const flatDust = computeSnowCoverFactor(0.015, 1.0);
    const flatDeep = computeSnowCoverFactor(0.15, 1.0);
    const cliffDeep = computeSnowCoverFactor(0.15, 0.35);
    expect(flatDeep).toBeGreaterThan(flatDust);
    expect(flatDeep).toBeGreaterThan(cliffDeep);

    const baseRgb: [number, number, number] = [0.24, 0.39, 0.20];
    const tinted = applySnowCoverTint(baseRgb, 0.18, 1.0);
    expect(tinted[0]).toBeGreaterThan(0.85);
    expect(tinted[2]).toBeGreaterThan(tinted[0]);

    const arena = createSimStateArena(createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 6 }));
    arena.snowSwe.fill(0.125);
    const pool = new FrameBufferPool(arena.config);
    const frame = packRenderFrame(arena, pool.acquire()!, {
      simTimeSec: 0, terrainRevision: 1, includeTerrain: true,
    });
    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    manager.applyFrame(frame);
    expect(manager.terrainMesh.getSnowTextureData()[0]).toBe(encodeSnowSweByte(0.125));
    // Each chunk mesh has its LOD skirt child attached
    const chunkMesh = manager.terrainMesh.group.children[0] as THREE.Mesh;
    expect(chunkMesh.children.length).toBe(1);
    manager.dispose();
  });
});

describe('Procedural 3D buildings (intact/damaged/collapsed) & v2 defences placement', () => {
  it('places intact, damaged, collapsed buildings, deployed/retracted mobile barriers & retention basin curbs accurately', () => {
    const metrics = createTerrainGridMetrics(16, 16, 2);
    const elevation = new Float32Array(16 * 16).fill(10);

    const buildings = ([
      { id: 1, footprintCells: [[4, 4], [5, 4], [4, 5], [5, 5]], floorElevationM: 10, stories: 3, occupancy: 'residential', structuralState: 'intact' },
      { id: 2, footprintCells: [[8, 4], [9, 4]], floorElevationM: 10, stories: 3, occupancy: 'commercial', structuralState: 'damaged' },
      { id: 3, footprintCells: [[12, 4], [13, 4]], floorElevationM: 10, stories: 3, occupancy: 'industrial', structuralState: 'collapsed' },
    ] as const).map((b) => buildBuildingGeometry(b, elevation, metrics)!);
    const yRange = (g: { positions: Float32Array }): [number, number] => {
      let lo = Infinity; let hi = -Infinity;
      for (let i = 1; i < g.positions.length; i += 3) { lo = Math.min(lo, g.positions[i]!); hi = Math.max(hi, g.positions[i]!); }
      return [lo, hi];
    };
    expect(buildings).toHaveLength(3);
    expect(yRange(buildings[0]!)[1] - 10).toBeGreaterThan((yRange(buildings[2]!)[1] - 10) * 2);
    expect(yRange(buildings[0]!)[0]).toBeLessThan(10); // foundation embedded
    expect(buildings[0]!.colors[0]).not.toBe(buildings[1]!.colors[0]);
    expect(buildings[1]!.colors[0]).not.toBe(buildings[2]!.colors[0]);

    const barriers = computeBarrierPlacements(elevation, metrics, [
      { axis: 'x', x: 6, y: 8, crestM: 12.5, kind: 'mobile_barrier' },
      { axis: 'x', x: 7, y: 8, crestM: 10.0, kind: 'mobile_barrier_retracted' },
    ]);
    expect(barriers).toHaveLength(2);
    expect(barriers[0]!.heightM).toBeGreaterThan(barriers[1]!.heightM * 3);

    const basins = computeRetentionBasinPlacements(elevation, metrics, [
      {
        id: 'basin-1',
        cells: [
          [2, 10], [3, 10], [4, 10],
          [2, 11], [3, 11], [4, 11],
          [2, 12], [3, 12], [4, 12],
        ],
        excavationDepthM: 2.0,
      },
    ]);
    // 3x3 basin has 8 perimeter cells (interior cell [3,11] skipped)
    expect(basins).toHaveLength(8);
  });
});

describe('SimController v2 buildings, defences budget/ROI, snowpack & honest uncertainty formatting', () => {
  it('formats EU-JRC damage strictly as honest [low – high] ranges and syncs v2 tools end-to-end', () => {
    expect(formatEurCompact(1_250_000)).toBe('€1.25M');
    expect(formatEurCompact(42_000)).toBe('€42k');
    expect(formatEurBand({ low: 80_000, median: 120_000, high: 165_000 })).toBe('€80k – €165k');
    expect(formatEurBand({ low: 0, median: 0, high: 0 })).toBe('€0');
    expect(formatBcrBand({ low: 1.25, median: 1.8, high: 2.4 })).toBe('1.3 – 2.4×');
    expect(formatBcrBand({ low: 1.25, median: 1.8, high: 2.4 }, 'de')).toBe('1,3 – 2,4×');
    expect(formatSnowMm(120)).toBe('120 mm');

    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });

    // 1. Place a v2 building via editor tool -> live Worker v2 snapshot & InstancedLayers update
    controller.setEditorTool('place_building');
    controller.updateEditorConfig({ buildingOccupancy: 'commercial', buildingStories: 3, buildingFootprintSize: 2 });
    expect(controller.applyBrushAtCell([16, 16])).toBe(true);
    expect(controller.getState().v2?.buildings).toHaveLength(1);
    expect(sceneManager.instancedLayers.getStats().buildingIntactCount).toBe(1);

    // 2. Place a 2-click mobile flood barrier + 1-click retention basin -> tracked in DefenceBudgetLedger
    controller.setEditorTool('place_defence');
    controller.updateEditorConfig({ defenceKind: 'mobile_barrier', defenceHeightM: 2.5 });
    expect(controller.applyBrushAtCell([10, 12])).toBe(true);
    expect(controller.getState().editor.defencePendingStart).toEqual([10, 12]);
    expect(controller.applyBrushAtCell([16, 12])).toBe(true);
    expect(controller.getState().editor.defencePendingStart).toBeNull();

    controller.updateEditorConfig({ defenceKind: 'retention_basin', radiusCells: 2, defenceExcavationM: 1.5 });
    expect(controller.applyBrushAtCell([22, 22])).toBe(true);

    const sAfterDef = controller.getState();
    expect(sAfterDef.v2?.defences).toHaveLength(2);
    expect(sAfterDef.v2!.defenceLedger.totalCapexEur).toBeGreaterThan(0);
    expect(sceneManager.instancedLayers.getStats().mobileBarrierCount).toBeGreaterThan(0);
    expect(sceneManager.instancedLayers.getStats().retentionBasinCount).toBeGreaterThan(0);

    // 3. Budget cap check + mobile barrier retract/deploy + remove rollback
    controller.setBudgetCap(100);
    expect(controller.getState().v2?.defenceLedger.overBudget).toBe(true);
    controller.setBudgetCap(50_000_000);
    expect(controller.getState().v2?.defenceLedger.overBudget).toBe(false);

    const mobileId = controller.getState().v2!.defences.find((d) => d.kind === 'mobile_barrier')!.id;
    controller.toggleMobileBarrier(mobileId, false);
    expect(controller.getState().v2!.defences.find((d) => d.id === mobileId)?.deployed).toBe(false);

    controller.removeDefence(mobileId);
    expect(controller.getState().v2?.defences).toHaveLength(1);

    // 4. Snowpack initialization updates live terrain snow texture & maintains < 1e-6 conservation
    controller.setSnowInitMm(150);
    expect(controller.getState().v2?.meanSnowSweMm).toBeCloseTo(150, 1);
    expect(sceneManager.terrainMesh.getSnowTextureData()[0]).toBe(encodeSnowSweByte(0.15));

    controller.stepOnce(1.0);
    expect(controller.getState().telemetry!.massBalance.relativeError).toBeLessThan(1e-6);

    // 5. Capture damage baseline + JSON export preserves placed building & snowInitMm
    controller.captureDamageBaseline();
    expect(controller.getState().baselineDamageEur).not.toBeNull();
    const exported = controller.exportScenarioJson(false);
    expect(exported?.scenario.v2Data?.buildings).toHaveLength(1);
    expect(exported?.scenario.v2Data?.snowInitMm).toBe(150);

    controller.dispose();
  });
});
