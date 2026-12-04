import * as THREE from 'three';
import { type Season } from '../core/state/vegetationSpecs';
import {
  applyInstancedMapLayerStyle, createInstancedLayerMaterials, createMatrixScratch,
  writeBarrierInstanceMatrices, writeGaugeInstanceMatrices, writeTreeInstanceMatrices,
  type LayerMeshKey,
} from './instancedMatrixWriters';
import { type MapLayerMode } from './mapLayers';
import {
  computeBarrierPlacements, computeGaugePlacements, computeTreePlacements,
  type BarrierSegmentSpec, type GaugeMarkerSpec,
} from './instancedPlacement';
import { createProceduralAssetLibrary, disposeProceduralAssetLibrary, type ProceduralAssetLibrary } from './proceduralAssets';
import { getQualityPreset, type QualityPresetConfig, type RendererLayerPlugin, type RenderFrameTransfer } from './rendererContracts';
import { createTerrainGridMetrics, maskVegOutsideMap, type TerrainGridMetrics } from './terrainMath';
import {
  computeBuildingPlacements, computeRetentionBasinPlacements,
  writeBuildingInstanceMatrices, writeRetentionBasinInstanceMatrices,
  type BuildingVisualSpec, type RetentionBasinVisualSpec,
} from './v2Placements';

export {
  computeBarrierPlacements, computeGaugePlacements, computeTreePlacements,
  type BarrierInstanceTransform, type BarrierSegmentSpec, type BarrierVisualKind,
  type GaugeBeamTransform, type GaugeMarkerSpec, type GaugePostTransform, type TreeInstanceTransform,
} from './instancedPlacement';
export {
  computeBuildingColorHex, computeBuildingPlacements, computeRetentionBasinPlacements,
  type BuildingInstanceTransform, type BuildingVisualSpec,
  type RetentionBasinInstanceTransform, type RetentionBasinVisualSpec,
} from './v2Placements';

export const INSTANCED_LAYERS_PLUGIN_ID = 'instanced-layers' as const;

export interface InstancedOverlayConfig {
  readonly season?: Season;
  readonly vegType?: Uint8Array | null;
  readonly vegAge?: Float32Array | null;
  readonly barriers?: readonly BarrierSegmentSpec[];
  readonly gauges?: readonly GaugeMarkerSpec[];
  readonly buildings?: readonly BuildingVisualSpec[];
  readonly retentionBasins?: readonly RetentionBasinVisualSpec[];
}

export interface InstancedLayerStats {
  readonly treeBudget: number;
  readonly treeCount: number; readonly trunkCount: number;
  readonly deciduousCount: number; readonly coniferousCount: number; readonly shrubCount: number;
  readonly leveeCount: number; readonly floodwallCount: number;
  readonly mobileBarrierCount: number; readonly spillwaySillCount: number; readonly retentionBasinCount: number;
  readonly buildingIntactCount: number; readonly buildingDamagedCount: number; readonly buildingCollapsedCount: number;
  readonly gaugePostCount: number; readonly gaugeBeamCount: number;
  readonly season: Season;
}

/**
 * Procedural 3D instanced asset layer registered as a RendererLayerPlugin on SceneManager:
 * - Procedural trees (type/age/season) strictly budgeted by quality.maxInstancedTrees
 * - Flood defences (levees, floodwalls, deployable mobile barriers, retention basin curbs)
 * - v2 procedural buildings in intact / damaged / collapsed rubble states + gauge markers
 */
export class InstancedLayers implements RendererLayerPlugin {
  readonly id = INSTANCED_LAYERS_PLUGIN_ID;
  readonly group = new THREE.Group();

  private readonly assets: ProceduralAssetLibrary;
  private readonly materials: Record<LayerMeshKey, THREE.MeshLambertMaterial>;
  private readonly meshes: Partial<Record<LayerMeshKey, THREE.InstancedMesh>> = {};
  private readonly capacities: Partial<Record<LayerMeshKey, number>> = {};
  private readonly scratch = createMatrixScratch();

  private metrics: TerrainGridMetrics | null = null;
  private quality: QualityPresetConfig = getQualityPreset('pi5');
  private season: Season = 'summer';
  private lastTerrainRevision = -1;
  private elevation = new Float32Array(0);
  private landuse = new Uint8Array(0);
  private vegTypeOverride: Uint8Array | null = null;
  private vegAgeOverride: Float32Array | null = null;
  private barriers: readonly BarrierSegmentSpec[] = [];
  private gauges: readonly GaugeMarkerSpec[] = [];
  private buildings: readonly BuildingVisualSpec[] = [];
  private retentionBasins: readonly RetentionBasinVisualSpec[] = [];
  private highlightedDefenceId: string | null = null;
  private highlightedBuildingId: number | null = null;
  private onBarriersChanged: ((barriers: readonly BarrierSegmentSpec[]) => void) | null = null;
  private disposed = false;

  private stats: InstancedLayerStats = {
    treeBudget: this.quality.maxInstancedTrees, treeCount: 0, trunkCount: 0, deciduousCount: 0,
    coniferousCount: 0, shrubCount: 0, leveeCount: 0, floodwallCount: 0, mobileBarrierCount: 0,
    spillwaySillCount: 0, retentionBasinCount: 0, buildingIntactCount: 0, buildingDamagedCount: 0,
    buildingCollapsedCount: 0, gaugePostCount: 0, gaugeBeamCount: 0, season: 'summer',
  };

  constructor() {
    this.group.name = 'HydroSimInstancedLayersGroup';
    this.assets = createProceduralAssetLibrary();
    this.materials = createInstancedLayerMaterials();
  }

  setVisible(visible: boolean): void { this.group.visible = visible; }
  setMapLayerMode(mode: MapLayerMode): void { if (!this.disposed) applyInstancedMapLayerStyle(this.materials, mode); }
  setOnBarriersChanged(cb: ((barriers: readonly BarrierSegmentSpec[]) => void) | null): void { this.onBarriersChanged = cb; }
  getStats(): InstancedLayerStats { return { ...this.stats }; }
  getMesh(key: LayerMeshKey): THREE.InstancedMesh | null { return this.meshes[key] ?? null; }

  setSceneOverlay(overlay: InstancedOverlayConfig): void {
    if (this.disposed) return;
    const treesDirty = (overlay.season !== undefined && overlay.season !== this.season) || overlay.vegType !== undefined || overlay.vegAge !== undefined;
    if (overlay.season !== undefined) this.season = overlay.season;
    if (overlay.vegType !== undefined) this.vegTypeOverride = overlay.vegType;
    if (overlay.vegAge !== undefined) this.vegAgeOverride = overlay.vegAge;
    if (overlay.barriers !== undefined) {
      this.barriers = overlay.barriers;
      this.onBarriersChanged?.(this.barriers);
    }
    if (overlay.gauges !== undefined) this.gauges = overlay.gauges;
    if (overlay.buildings !== undefined) this.buildings = overlay.buildings;
    if (overlay.retentionBasins !== undefined) this.retentionBasins = overlay.retentionBasins;
    if (!this.metrics) { this.stats = { ...this.stats, season: this.season }; return; }
    if (treesDirty) this.rebuildTrees();
    if (overlay.barriers !== undefined) this.rebuildBarriers();
    if (overlay.gauges !== undefined) this.rebuildGauges();
    if (overlay.buildings !== undefined) this.rebuildBuildings();
    if (overlay.retentionBasins !== undefined) this.rebuildRetentionBasins();
  }

  setSeason(season: Season): void { this.setSceneOverlay({ season }); }
  setBarriers(barriers: readonly BarrierSegmentSpec[]): void { this.setSceneOverlay({ barriers }); }
  setGauges(gauges: readonly GaugeMarkerSpec[]): void { this.setSceneOverlay({ gauges }); }
  setBuildings(buildings: readonly BuildingVisualSpec[]): void { this.setSceneOverlay({ buildings }); }
  setRetentionBasins(retentionBasins: readonly RetentionBasinVisualSpec[]): void { this.setSceneOverlay({ retentionBasins }); }
  setHighlightedDefence(defenceId: string | null): void {
    if (this.disposed || this.highlightedDefenceId === defenceId) return;
    this.highlightedDefenceId = defenceId;
    if (this.metrics) this.rebuildBarriers();
  }
  setHighlightedBuilding(buildingId: number | null): void {
    if (this.disposed || this.highlightedBuildingId === buildingId) return;
    this.highlightedBuildingId = buildingId;
    if (this.metrics) this.rebuildBuildings();
  }

  applyFrame(frame: RenderFrameTransfer): void {
    if (this.disposed) return;
    const gridChanged = !this.metrics || this.metrics.nx !== frame.nx || this.metrics.ny !== frame.ny || this.metrics.dx !== frame.dx;
    if (gridChanged) {
      this.metrics = createTerrainGridMetrics(frame.nx, frame.ny, frame.dx, 1.0);
      this.elevation = new Float32Array(frame.nx * frame.ny);
      this.landuse = new Uint8Array(frame.nx * frame.ny);
      this.lastTerrainRevision = -1;
    }
    const cellCount = frame.nx * frame.ny;
    if (frame.elevation && frame.elevation.length === cellCount && (gridChanged || frame.terrainRevision !== this.lastTerrainRevision)) {
      this.elevation.set(frame.elevation);
      if (frame.landuse && frame.landuse.length === cellCount) this.landuse.set(frame.landuse);
      this.lastTerrainRevision = frame.terrainRevision;
      this.rebuildTrees(); this.rebuildBarriers(); this.rebuildGauges();
      this.rebuildBuildings(); this.rebuildRetentionBasins();
    }
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    if (this.disposed) return;
    const budgetChanged = this.quality.maxInstancedTrees !== preset.maxInstancedTrees;
    this.quality = preset;
    for (const mesh of Object.values(this.meshes)) {
      if (!mesh) continue;
      mesh.castShadow = preset.shadowsEnabled;
      mesh.receiveShadow = preset.shadowsEnabled;
    }
    if (this.metrics && budgetChanged) this.rebuildTrees();
    else this.stats = { ...this.stats, treeBudget: preset.maxInstancedTrees };
  }

  private ensureMesh(key: LayerMeshKey, geometry: THREE.BufferGeometry, count: number): THREE.InstancedMesh | null {
    const existing = this.meshes[key];
    if (count <= 0) { if (existing) { existing.count = 0; existing.visible = false; } return null; }
    if (existing && (this.capacities[key] ?? 0) >= count) { existing.count = count; existing.visible = true; return existing; }
    if (existing) { this.group.remove(existing); existing.dispose(); }
    const mesh = new THREE.InstancedMesh(geometry, this.materials[key], count);
    mesh.name = `Instanced_${key}`; mesh.count = count; mesh.frustumCulled = false;
    mesh.castShadow = this.quality.shadowsEnabled; mesh.receiveShadow = this.quality.shadowsEnabled;
    this.group.add(mesh); this.meshes[key] = mesh; this.capacities[key] = count;
    return mesh;
  }

  private rebuildTrees(): void {
    if (!this.metrics) return;
    const vegSrc = maskVegOutsideMap(
      this.vegTypeOverride && this.vegTypeOverride.length === this.elevation.length ? this.vegTypeOverride : this.landuse, this.landuse);
    const trees = computeTreePlacements(this.elevation, vegSrc, this.vegAgeOverride, this.metrics, this.season, this.quality.maxInstancedTrees);
    let trunkN = 0; let decN = 0; let conN = 0; let shrN = 0;
    for (const t of trees) { if (t.hasTrunk) trunkN++; if (t.kind === 'deciduous') decN++; else if (t.kind === 'coniferous') conN++; else shrN++; }
    writeTreeInstanceMatrices(trees, {
      trunks: this.ensureMesh('treeTrunks', this.assets.treeTrunk, trunkN),
      deciduous: this.ensureMesh('deciduousCanopies', this.assets.deciduousCanopy, decN),
      coniferous: this.ensureMesh('coniferousCanopies', this.assets.coniferousCanopy, conN),
      shrubs: this.ensureMesh('shrubCanopies', this.assets.shrubCanopy, shrN),
    }, this.scratch);
    this.stats = {
      ...this.stats, treeBudget: this.quality.maxInstancedTrees, treeCount: trees.length,
      trunkCount: trunkN, deciduousCount: decN, coniferousCount: conN, shrubCount: shrN, season: this.season,
    };
  }

  private rebuildBarriers(): void {
    if (!this.metrics) return;
    const placed = computeBarrierPlacements(this.elevation, this.metrics, this.barriers);
    let leveeN = 0; let wallN = 0; let mobileN = 0; let sillN = 0;
    for (const b of placed) {
      if (b.kind === 'levee') leveeN++;
      else if (b.kind === 'spillway_sill') sillN++;
      else if (b.kind === 'mobile_barrier' || b.kind === 'mobile_barrier_retracted') mobileN++;
      else wallN++;
    }
    writeBarrierInstanceMatrices(
      placed, this.ensureMesh('levees', this.assets.leveeSegment, leveeN),
      this.ensureMesh('floodwalls', this.assets.floodwallSegment, wallN),
      this.ensureMesh('mobileBarriers', this.assets.mobileBarrierSegment, mobileN),
      this.ensureMesh('spillwaySills', this.assets.spillwaySillSegment, sillN),
      this.scratch, this.highlightedDefenceId,
    );
    this.stats = { ...this.stats, leveeCount: leveeN, floodwallCount: wallN, mobileBarrierCount: mobileN, spillwaySillCount: sillN };
  }

  private rebuildBuildings(): void {
    if (!this.metrics) return;
    const placed = computeBuildingPlacements(this.elevation, this.metrics, this.buildings);
    let intactN = 0; let damagedN = 0; let collapsedN = 0;
    for (const b of placed) { if (b.structuralState === 'intact') intactN++; else if (b.structuralState === 'damaged') damagedN++; else collapsedN++; }
    writeBuildingInstanceMatrices(placed, {
      intact: this.ensureMesh('buildingsIntact', this.assets.buildingIntact, intactN),
      damaged: this.ensureMesh('buildingsDamaged', this.assets.buildingDamaged, damagedN),
      collapsed: this.ensureMesh('buildingsCollapsed', this.assets.buildingCollapsed, collapsedN),
    }, this.scratch, this.highlightedBuildingId);
    this.stats = { ...this.stats, buildingIntactCount: intactN, buildingDamagedCount: damagedN, buildingCollapsedCount: collapsedN };
  }

  private rebuildRetentionBasins(): void {
    if (!this.metrics) return;
    const placed = computeRetentionBasinPlacements(this.elevation, this.metrics, this.retentionBasins);
    writeRetentionBasinInstanceMatrices(placed, this.ensureMesh('retentionBasins', this.assets.retentionBasinMarker, placed.length), this.scratch);
    this.stats = { ...this.stats, retentionBasinCount: placed.length };
  }

  private rebuildGauges(): void {
    if (!this.metrics) return;
    const { posts, beams } = computeGaugePlacements(this.elevation, this.metrics, this.gauges);
    writeGaugeInstanceMatrices(posts, beams, this.ensureMesh('gaugePosts', this.assets.gaugePost, posts.length), this.ensureMesh('gaugeBeams', this.assets.gaugeBeam, beams.length), this.scratch);
    this.stats = { ...this.stats, gaugePostCount: posts.length, gaugeBeamCount: beams.length };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const key of Object.keys(this.meshes) as LayerMeshKey[]) {
      const m = this.meshes[key];
      if (m) { this.group.remove(m); m.dispose(); delete this.meshes[key]; delete this.capacities[key]; }
    }
    for (const mat of Object.values(this.materials)) mat.dispose();
    disposeProceduralAssetLibrary(this.assets);
    this.metrics = null; this.lastTerrainRevision = -1;
  }
}
