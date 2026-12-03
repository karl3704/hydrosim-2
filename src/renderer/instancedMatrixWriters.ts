import * as THREE from 'three';
import {
  type BarrierInstanceTransform,
  type GaugeBeamTransform,
  type GaugePostTransform,
  type TreeInstanceTransform,
} from './instancedPlacement';
import { type MapLayerMode } from './mapLayers';

const UNIT_Z = new THREE.Vector3(0, 0, 1);

export type LayerMeshKey =
  | 'treeTrunks' | 'deciduousCanopies' | 'coniferousCanopies' | 'shrubCanopies'
  | 'levees' | 'floodwalls' | 'mobileBarriers' | 'spillwaySills' | 'retentionBasins'
  | 'buildingsIntact' | 'buildingsDamaged' | 'buildingsCollapsed'
  | 'gaugePosts' | 'gaugeBeams';

export function createInstancedLayerMaterials(): Record<LayerMeshKey, THREE.MeshLambertMaterial> {
  return {
    treeTrunks: new THREE.MeshLambertMaterial({ color: 0xffffff }),
    deciduousCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
    coniferousCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
    shrubCanopies: new THREE.MeshLambertMaterial({ color: 0xffffff }),
    levees: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    floodwalls: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    mobileBarriers: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    spillwaySills: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    retentionBasins: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    buildingsIntact: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    buildingsDamaged: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    buildingsCollapsed: new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }),
    gaugePosts: new THREE.MeshLambertMaterial({ color: 0xd94826 }),
    gaugeBeams: new THREE.MeshLambertMaterial({ color: 0xf4c430 }),
  };
}

const TREE_LAYER_KEYS: readonly LayerMeshKey[] = [
  'treeTrunks', 'deciduousCanopies', 'coniferousCanopies', 'shrubCanopies',
];

/** Desaturates and dims 3D trees in analytical map layers (e.g. Waterways) so flow stages read clearly. */
export function applyInstancedMapLayerStyle(
  materials: Record<LayerMeshKey, THREE.MeshLambertMaterial>,
  mode: MapLayerMode,
): void {
  const dim = mode === 'waterways';
  for (const key of TREE_LAYER_KEYS) {
    const mat = materials[key];
    mat.transparent = dim;
    mat.opacity = dim ? 0.35 : 1.0;
    mat.depthWrite = !dim;
    mat.color.setHex(dim ? 0xc2cbd4 : 0xffffff);
    mat.needsUpdate = true;
  }
}

export interface MatrixScratch {
  readonly mat: THREE.Matrix4;
  readonly pos: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  readonly scale: THREE.Vector3;
  readonly dir: THREE.Vector3;
  readonly color: THREE.Color;
}

export function createMatrixScratch(): MatrixScratch {
  return {
    mat: new THREE.Matrix4(),
    pos: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    scale: new THREE.Vector3(),
    dir: new THREE.Vector3(),
    color: new THREE.Color(),
  };
}

export function writeTreeInstanceMatrices(
  trees: readonly TreeInstanceTransform[],
  meshes: {
    readonly trunks: THREE.InstancedMesh | null;
    readonly deciduous: THREE.InstancedMesh | null;
    readonly coniferous: THREE.InstancedMesh | null;
    readonly shrubs: THREE.InstancedMesh | null;
  },
  s: MatrixScratch,
): void {
  let ti = 0;
  let di = 0;
  let ci = 0;
  let si = 0;
  for (const t of trees) {
    s.pos.set(t.x, t.y, t.z);
    s.quat.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, t.rotationY);
    if (t.hasTrunk && meshes.trunks) {
      s.scale.set(t.trunkRadiusM, t.trunkHeightM, t.trunkRadiusM);
      s.mat.compose(s.pos, s.quat, s.scale);
      meshes.trunks.setMatrixAt(ti, s.mat);
      meshes.trunks.setColorAt(ti, s.color.setHex(t.trunkColorHex));
      ti++;
    }
    s.scale.set(t.canopyScaleXZ, t.canopyScaleY, t.canopyScaleXZ);
    s.mat.compose(s.pos, s.quat, s.scale);
    const target = t.kind === 'deciduous' ? meshes.deciduous : t.kind === 'coniferous' ? meshes.coniferous : meshes.shrubs;
    const idx = t.kind === 'deciduous' ? di++ : t.kind === 'coniferous' ? ci++ : si++;
    if (target) {
      target.setMatrixAt(idx, s.mat);
      target.setColorAt(idx, s.color.setHex(t.foliageColorHex));
    }
  }
  for (const m of [meshes.trunks, meshes.deciduous, meshes.coniferous, meshes.shrubs]) {
    if (!m) continue;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }
}

const MOBILE_DEPLOYED_HEX = 0xf06514;
const MOBILE_RETRACTED_HEX = 0x7b8794;
const BARRIER_NEUTRAL_HEX = 0xffffff;
const BARRIER_HIGHLIGHT_HEX = 0xffe66d;

export function writeBarrierInstanceMatrices(
  barriers: readonly BarrierInstanceTransform[],
  leveeMesh: THREE.InstancedMesh | null,
  wallMesh: THREE.InstancedMesh | null,
  mobileMesh: THREE.InstancedMesh | null,
  sillMesh: THREE.InstancedMesh | null,
  s: MatrixScratch,
  highlightedDefenceId: string | null = null,
): void {
  let li = 0;
  let wi = 0;
  let mi = 0;
  let si = 0;
  for (const b of barriers) {
    const isHl = highlightedDefenceId !== null && b.defenceId === highlightedDefenceId;
    s.pos.set(b.x, b.baseY, b.z);
    s.quat.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, b.rotationY);
    s.scale.set(b.lengthM, isHl ? b.heightM * 1.2 : b.heightM, isHl ? b.widthM * 1.2 : b.widthM);
    s.mat.compose(s.pos, s.quat, s.scale);
    if (b.kind === 'levee' && leveeMesh) {
      leveeMesh.setMatrixAt(li, s.mat);
      leveeMesh.setColorAt(li, s.color.setHex(isHl ? BARRIER_HIGHLIGHT_HEX : BARRIER_NEUTRAL_HEX));
      li++;
    } else if (b.kind === 'spillway_sill' && sillMesh) {
      sillMesh.setMatrixAt(si, s.mat);
      sillMesh.setColorAt(si, s.color.setHex(isHl ? BARRIER_HIGHLIGHT_HEX : BARRIER_NEUTRAL_HEX));
      si++;
    } else if ((b.kind === 'mobile_barrier' || b.kind === 'mobile_barrier_retracted') && mobileMesh) {
      mobileMesh.setMatrixAt(mi, s.mat);
      mobileMesh.setColorAt(
        mi,
        s.color.setHex(isHl ? BARRIER_HIGHLIGHT_HEX : b.kind === 'mobile_barrier' ? MOBILE_DEPLOYED_HEX : MOBILE_RETRACTED_HEX),
      );
      mi++;
    } else if (wallMesh) {
      wallMesh.setMatrixAt(wi, s.mat);
      wallMesh.setColorAt(wi, s.color.setHex(isHl ? BARRIER_HIGHLIGHT_HEX : BARRIER_NEUTRAL_HEX));
      wi++;
    }
  }
  for (const m of [leveeMesh, wallMesh, mobileMesh, sillMesh]) {
    if (!m) continue;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }
}

export function writeGaugeInstanceMatrices(
  posts: readonly GaugePostTransform[],
  beams: readonly GaugeBeamTransform[],
  postMesh: THREE.InstancedMesh | null,
  beamMesh: THREE.InstancedMesh | null,
  s: MatrixScratch,
): void {
  if (postMesh) {
    s.quat.identity();
    for (let i = 0; i < posts.length; i++) {
      const p = posts[i]!;
      s.pos.set(p.x, p.groundY, p.z);
      s.scale.set(p.widthM, p.heightM, p.widthM);
      s.mat.compose(s.pos, s.quat, s.scale);
      postMesh.setMatrixAt(i, s.mat);
    }
    postMesh.instanceMatrix.needsUpdate = true;
  }
  if (beamMesh) {
    for (let i = 0; i < beams.length; i++) {
      const bm = beams[i]!;
      s.pos.set(
        (bm.start[0] + bm.end[0]) * 0.5,
        (bm.start[1] + bm.end[1]) * 0.5,
        (bm.start[2] + bm.end[2]) * 0.5,
      );
      s.dir.set(bm.end[0] - bm.start[0], bm.end[1] - bm.start[1], bm.end[2] - bm.start[2]).normalize();
      s.quat.setFromUnitVectors(UNIT_Z, s.dir);
      s.scale.set(bm.thicknessM, bm.thicknessM, bm.lengthM);
      s.mat.compose(s.pos, s.quat, s.scale);
      beamMesh.setMatrixAt(i, s.mat);
    }
    beamMesh.instanceMatrix.needsUpdate = true;
  }
}
