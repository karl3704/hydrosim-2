import * as THREE from 'three';
import { type Season } from '../core/state/vegetationSpecs';
import {
  createMatrixScratch, writeBarrierInstanceMatrices, writeGaugeInstanceMatrices, writeTreeInstanceMatrices,
} from './instancedMatrixWriters';
import {
  computeBarrierPlacements, computeGaugePlacements, computeTreePlacements,
  type BarrierSegmentSpec, type GaugeMarkerSpec,
} from './instancedPlacement';
import { createProceduralAssetLibrary, disposeProceduralAssetLibrary, type ProceduralAssetLibrary } from './proceduralAssets';
import { getQualityPreset, type QualityPresetConfig, type RendererLayerPlugin, type RenderFrameTransfer } from './rendererContracts';
import { createTerrainGridMetrics, type TerrainGridMetrics } from './terrainMath';

export {
  computeBarrierPlacements, computeGaugePlacements, computeTreePlacements,
  type BarrierInstanceTransform, type BarrierSegmentSpec, type BarrierVisualKind,
  type GaugeBeamTransform, type GaugeMarkerSpec, type GaugePostTransform, type TreeInstanceTransform,
} from './instancedPlacement';

export const INSTANCED_LAYERS_PLUGIN_ID = 'instanced-layers' as const;

export interface InstancedOverlayConfig {
  readonly season?: Season;
  readonly vegType?: Uint8Array | null;
  readonly vegAge?: Float32Array | null;
  readonly barriers?: readonly BarrierSegmentSpec[];
  readonly gauges?: readonly GaugeMarkerSpec[];
}

export interface InstancedLayerStats {
  readonly treeBudget: number;
  readonly treeCount: number;
  readonly trunkCount: number;
  readonly deciduousCount: number;
  readonly coniferousCount: number;
  readonly shrubCount: number;
  readonly leveeCount: number;
  readonly floodwallCount: number;
  readonly gaugePostCount: number;
  readonly gaugeBeamCount: number;
  readonly season: Season;
}

type LayerMeshKey =
  | 'treeTrunks' | 'deciduousCanopies' | 'coniferousCanopies' | 'shrubCanopies'
  | 'levees' | 'floodwalls' | 'gaugePosts' | 'gaugeBeams';

/**
 * Procedural 3D instanced asset layer registered as a RendererLayerPlugin on SceneManager:
 * - Sharp procedural trees (type/age/season) strictly budgeted by quality.maxInstancedTrees
 * - Flood protection levees & floodwalls aligned to cell faces and terrain elevation
 * - Virtual gauging station posts & transect beams seated on TerrainMesh elevations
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
  private disposed = false;

  private stats: InstancedLayerStats = {
    treeBudget: this.quality.maxInstancedTrees,
    treeCount: 0, trunkCount: 0, deciduousCount: 0, coniferousCount: 0, shrubCount: 0,
    leveeCount: 0, floodwallCount: 0, gaugePostCount: 0, gaugeBeamCount: 0, season: 'summer',
  };

  constructor() {
    this.group.name = 'HydroSimInstancedLayersGroup';
    this.assets = createProceduralAssetLibrary();
    this.materials = {
      treeTrunks: new THREE.MeshLambertMaterial({ color: 0xffffff }),
      deciduousCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
      coniferousCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
      shrubCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
      levees: new THREE.MeshLambertMaterial({ color: 0x6f7a4b }),
      floodwalls: new THREE.MeshLambertMaterial({ color: 0x9aa1a8 }),
      gaugePosts: new THREE.MeshLambertMaterial({ color: 0xd94826 }),
      gaugeBeams: new THREE.MeshLambertMaterial({ color: 0xf4c430 }),
    };
  }

  setVisible(visible: boolean): void { this.group.visible = visible; }
  getStats(): InstancedLayerStats { return { ...this.stats }; }
  getMesh(key: LayerMeshKey): THREE.InstancedMesh | null { return this.meshes[key] ?? null; }

  setSceneOverlay(overlay: InstancedOverlayConfig): void {
    if (this.disposed) return;
    let treesDirty = false;
    let barriersDirty = false;
    let gaugesDirty = false;
    if (overlay.season !== undefined && overlay.season !== this.season) { this.season = overlay.season; treesDirty = true; }
    if (overlay.vegType !== undefined) { this.vegTypeOverride = overlay.vegType; treesDirty = true; }
    if (overlay.vegAge !== undefined) { this.vegAgeOverride = overlay.vegAge; treesDirty = true; }
    if (overlay.barriers !== undefined) { this.barriers = overlay.barriers; barriersDirty = true; }
    if (overlay.gauges !== undefined) { this.gauges = overlay.gauges; gaugesDirty = true; }
    if (!this.metrics) {
      this.stats = { ...this.stats, season: this.season };
      return;
    }
    if (treesDirty) this.rebuildTrees();
    if (barriersDirty) this.rebuildBarriers();
    if (gaugesDirty) this.rebuildGauges();
  }

  setSeason(season: Season): void { this.setSceneOverlay({ season }); }
  setBarriers(barriers: readonly BarrierSegmentSpec[]): void { this.setSceneOverlay({ barriers }); }
  setGauges(gauges: readonly GaugeMarkerSpec[]): void { this.setSceneOverlay({ gauges }); }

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
    const hasElev = Boolean(frame.elevation && frame.elevation.length === cellCount);
    if (hasElev && (gridChanged || frame.terrainRevision !== this.lastTerrainRevision)) {
      this.elevation.set(frame.elevation!);
      if (frame.landuse && frame.landuse.length === cellCount) this.landuse.set(frame.landuse);
      this.lastTerrainRevision = frame.terrainRevision;
      this.rebuildTrees();
      this.rebuildBarriers();
      this.rebuildGauges();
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
    if (count <= 0) {
      if (existing) { existing.count = 0; existing.visible = false; }
      return null;
    }
    if (existing && (this.capacities[key] ?? 0) >= count) {
      existing.count = count;
      existing.visible = true;
      return existing;
    }
    if (existing) { this.group.remove(existing); existing.dispose(); }
    const mesh = new THREE.InstancedMesh(geometry, this.materials[key], count);
    mesh.name = `Instanced_${key}`;
    mesh.count = count;
    mesh.frustumCulled = false;
    mesh.castShadow = this.quality.shadowsEnabled;
    mesh.receiveShadow = this.quality.shadowsEnabled;
    this.group.add(mesh);
    this.meshes[key] = mesh;
    this.capacities[key] = count;
    return mesh;
  }

  private rebuildTrees(): void {
    if (!this.metrics) return;
    const vegSrc = this.vegTypeOverride && this.vegTypeOverride.length === this.elevation.length ? this.vegTypeOverride : this.landuse;
    const trees = computeTreePlacements(this.elevation, vegSrc, this.vegAgeOverride, this.metrics, this.season, this.quality.maxInstancedTrees);
    let trunkN = 0; let decN = 0; let conN = 0; let shrN = 0;
    for (const t of trees) {
      if (t.hasTrunk) trunkN++;
      if (t.kind === 'deciduous') decN++; else if (t.kind === 'coniferous') conN++; else shrN++;
    }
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
    let leveeN = 0; let wallN = 0;
    for (const b of placed) if (b.kind === 'levee') leveeN++; else wallN++;
    writeBarrierInstanceMatrices(
      placed,
      this.ensureMesh('levees', this.assets.leveeSegment, leveeN),
      this.ensureMesh('floodwalls', this.assets.floodwallSegment, wallN),
      this.scratch,
    );
    this.stats = { ...this.stats, leveeCount: leveeN, floodwallCount: wallN };
  }

  private rebuildGauges(): void {
    if (!this.metrics) return;
    const { posts, beams } = computeGaugePlacements(this.elevation, this.metrics, this.gauges);
    writeGaugeInstanceMatrices(
      posts, beams,
      this.ensureMesh('gaugePosts', this.assets.gaugePost, posts.length),
      this.ensureMesh('gaugeBeams', this.assets.gaugeBeam, beams.length),
      this.scratch,
    );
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
    this.metrics = null;
    this.lastTerrainRevision = -1;
  }
}
