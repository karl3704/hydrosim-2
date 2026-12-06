import * as THREE from 'three';
import { type BuildingStructuralState } from '../core/v2/buildingRegistry';
import { buildBuildingGeometry, type BuildingGeometryArrays } from './buildingShapeGeometry';
import { type TerrainGridMetrics } from './terrainMath';
import { type BuildingVisualSpec } from './v2Placements';

const STATES: readonly BuildingStructuralState[] = ['intact', 'damaged', 'collapsed'];
const HIGHLIGHT_HEX = 0xffe66d;
const HIGHLIGHT_SCALE = 1.06;

interface CacheEntry {
  readonly spec: BuildingVisualSpec;
  readonly geo: BuildingGeometryArrays | null;
}

export interface BuildingLayerCounts {
  readonly intact: number;
  readonly damaged: number;
  readonly collapsed: number;
  /** Buildings whose triangles were (re)built in the last `update` (0 when only cellar volumes moved). */
  readonly rebuilt: number;
}

/** Same visual inputs? Field compare (no strings) — cheap enough to run over 3 500 buildings per snapshot. */
function sameShape(a: BuildingVisualSpec, b: BuildingVisualSpec): boolean {
  if (a === b) return true;
  if (a.structuralState !== b.structuralState || a.occupancy !== b.occupancy || a.stories !== b.stories ||
    a.floorElevationM !== b.floorElevationM || a.heightM !== b.heightM) return false;
  return sameRing(a.footprintCells, b.footprintCells) && sameRing(a.outlineM, b.outlineM);
}

function sameRing(a: readonly (readonly [number, number])[] | undefined, b: readonly (readonly [number, number])[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  return true;
}

/**
 * Real building shapes in 3D (Session 28.2): one merged mesh per structural state plus a highlight shell.
 * Each building's triangles are cached by id and content; a state's merged geometry is rebuilt only when
 * its member list or one of its buildings changed, so live cellar updates of thousands of buildings cost
 * nothing per frame. Terrain edits call `invalidate()` (buildings re-seat on the new ground).
 */
export class BuildingFootprintLayer {
  private readonly cache = new Map<number, CacheEntry>();
  private readonly meshes = new Map<BuildingStructuralState, THREE.Mesh>();
  private readonly members = new Map<BuildingStructuralState, number[]>();
  private readonly material = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
  private readonly highlightMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
  private highlight: THREE.Mesh | null = null;
  private highlightSpec: BuildingVisualSpec | null = null;
  private highlightStale = true;
  private castShadow = false;

  constructor(private readonly group: THREE.Group) {}

  invalidate(): void { this.cache.clear(); this.members.clear(); this.highlightSpec = null; this.highlightStale = true; }

  setShadows(enabled: boolean): void {
    this.castShadow = enabled;
    for (const m of this.meshes.values()) { m.castShadow = enabled; m.receiveShadow = enabled; }
  }

  getMesh(state: BuildingStructuralState): THREE.Mesh | null { return this.meshes.get(state) ?? null; }
  getHighlightMesh(): THREE.Mesh | null { return this.highlight; }

  update(
    elevation: Float32Array, metrics: TerrainGridMetrics, buildings: readonly BuildingVisualSpec[], highlightId: number | null,
  ): BuildingLayerCounts {
    const lists: Record<BuildingStructuralState, number[]> = { intact: [], damaged: [], collapsed: [] };
    const dirty = new Set<BuildingStructuralState>();
    const seen = new Set<number>();
    let rebuilt = 0;
    let highlighted: BuildingVisualSpec | null = null;
    for (const b of buildings) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      let entry = this.cache.get(b.id);
      if (!entry || !sameShape(entry.spec, b)) {
        entry = { spec: b, geo: buildBuildingGeometry(b, elevation, metrics) };
        this.cache.set(b.id, entry);
        dirty.add(b.structuralState);
        rebuilt++;
      }
      if (entry.geo) lists[b.structuralState].push(b.id);
      if (b.id === highlightId) highlighted = b;
    }
    for (const id of [...this.cache.keys()]) if (!seen.has(id)) this.cache.delete(id);

    for (const state of STATES) {
      const prev = this.members.get(state);
      const next = lists[state];
      const same = prev !== undefined && prev.length === next.length && prev.every((id, i) => id === next[i]);
      if (same && !dirty.has(state)) continue;
      this.members.set(state, next);
      this.replaceMesh(state, next);
    }
    this.updateHighlight(highlighted, elevation, metrics);
    return { intact: lists.intact.length, damaged: lists.damaged.length, collapsed: lists.collapsed.length, rebuilt };
  }

  dispose(): void {
    for (const m of this.meshes.values()) { this.group.remove(m); m.geometry.dispose(); }
    this.meshes.clear();
    if (this.highlight) { this.group.remove(this.highlight); this.highlight.geometry.dispose(); this.highlight = null; }
    this.material.dispose(); this.highlightMaterial.dispose();
    this.invalidate();
  }

  private replaceMesh(state: BuildingStructuralState, ids: readonly number[]): void {
    const old = this.meshes.get(state);
    if (old) { this.group.remove(old); old.geometry.dispose(); this.meshes.delete(state); }
    const parts: BuildingGeometryArrays[] = [];
    let floats = 0;
    for (const id of ids) {
      const g = this.cache.get(id)?.geo;
      if (g) { parts.push(g); floats += g.positions.length; }
    }
    if (floats === 0) return;
    const pos = new Float32Array(floats); const nrm = new Float32Array(floats); const col = new Float32Array(floats);
    let o = 0;
    for (const g of parts) { pos.set(g.positions, o); nrm.set(g.normals, o); col.set(g.colors, o); o += g.positions.length; }
    const mesh = new THREE.Mesh(toGeometry(pos, nrm, col), this.material);
    mesh.name = `Buildings_${state}`;
    mesh.castShadow = this.castShadow; mesh.receiveShadow = this.castShadow;
    this.group.add(mesh);
    this.meshes.set(state, mesh);
  }

  private updateHighlight(b: BuildingVisualSpec | null, elevation: Float32Array, metrics: TerrainGridMetrics): void {
    const prev = this.highlightSpec;
    const same = b === null ? prev === null : prev !== null && prev.id === b.id && sameShape(prev, b);
    if (same && !this.highlightStale) return;
    this.highlightSpec = b;
    this.highlightStale = false;
    if (this.highlight) { this.group.remove(this.highlight); this.highlight.geometry.dispose(); this.highlight = null; }
    const g = b ? buildBuildingGeometry(b, elevation, metrics, HIGHLIGHT_HEX) : null;
    if (!g) return;
    const mesh = new THREE.Mesh(toGeometry(g.positions, g.normals, g.colors), this.highlightMaterial);
    const [cx, cy, cz] = g.centroid;
    mesh.scale.setScalar(HIGHLIGHT_SCALE);
    mesh.position.set(cx * (1 - HIGHLIGHT_SCALE), cy * (1 - HIGHLIGHT_SCALE), cz * (1 - HIGHLIGHT_SCALE));
    mesh.name = 'Buildings_highlight';
    this.group.add(mesh);
    this.highlight = mesh;
  }
}

function toGeometry(pos: Float32Array, nrm: Float32Array, col: Float32Array): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return geo;
}
