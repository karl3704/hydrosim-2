import * as THREE from 'three';
import {
  createBuildingCollapsedGeometry,
  createBuildingDamagedGeometry,
  createBuildingIntactGeometry,
  createMobileBarrierSegmentGeometry,
  createRetentionBasinMarkerGeometry,
  mergeNormalizedGeometries,
} from './buildingAssets';

export {
  createBuildingCollapsedGeometry,
  createBuildingDamagedGeometry,
  createBuildingIntactGeometry,
  createMobileBarrierSegmentGeometry,
  createRetentionBasinMarkerGeometry,
  mergeNormalizedGeometries,
};
export {
  computeFoliageColorHex,
  computeTreeDimensions,
  computeTrunkColorHex,
  getTreeCanopyKind,
  RENDER_VEG_IDS,
  type TreeCanopyKind,
  type TreeDimensions,
} from './vegetationVisuals';

export interface ProceduralAssetLibrary {
  readonly treeTrunk: THREE.BufferGeometry;
  readonly deciduousCanopy: THREE.BufferGeometry;
  readonly coniferousCanopy: THREE.BufferGeometry;
  readonly shrubCanopy: THREE.BufferGeometry;
  readonly leveeSegment: THREE.BufferGeometry;
  readonly floodwallSegment: THREE.BufferGeometry;
  readonly mobileBarrierSegment: THREE.BufferGeometry;
  readonly retentionBasinMarker: THREE.BufferGeometry;
  readonly gaugePost: THREE.BufferGeometry;
  readonly gaugeBeam: THREE.BufferGeometry;
  readonly buildingIntact: THREE.BufferGeometry;
  readonly buildingDamaged: THREE.BufferGeometry;
  readonly buildingCollapsed: THREE.BufferGeometry;
}

/** Tapered low-poly tree trunk spanning y in [0, 0.56]. */
export function createTreeTrunkGeometry(): THREE.BufferGeometry {
  const trunk = new THREE.CylinderGeometry(0.045, 0.095, 0.56, 6, 1);
  trunk.translate(0, 0.28, 0);
  return mergeNormalizedGeometries([trunk]);
}

/** Multi-lobed faceted broadleaf canopy sitting atop the unit trunk (y in ~[0.36, 1.06]). */
export function createDeciduousCanopyGeometry(): THREE.BufferGeometry {
  const main = new THREE.IcosahedronGeometry(0.35, 0);
  main.scale(1.05, 0.92, 1.05);
  main.translate(0, 0.72, 0);

  const lobeA = new THREE.IcosahedronGeometry(0.24, 0);
  lobeA.translate(0.18, 0.62, 0.1);

  const lobeB = new THREE.IcosahedronGeometry(0.22, 0);
  lobeB.translate(-0.17, 0.66, -0.11);

  return mergeNormalizedGeometries([main, lobeA, lobeB]);
}

/** Sharp 3-tier spruce/pine conical crown sitting atop the unit trunk (y in ~[0.24, 1.08]). */
export function createConiferousCanopyGeometry(): THREE.BufferGeometry {
  const tier1 = new THREE.ConeGeometry(0.36, 0.42, 7, 1);
  tier1.translate(0, 0.45, 0);

  const tier2 = new THREE.ConeGeometry(0.28, 0.38, 7, 1);
  tier2.translate(0, 0.68, 0);

  const tier3 = new THREE.ConeGeometry(0.19, 0.34, 7, 1);
  tier3.translate(0, 0.91, 0);

  return mergeNormalizedGeometries([tier1, tier2, tier3]);
}

/** Low multi-lobed shrub/riparian bush seated directly on y = 0 (y in [0, 0.52]). */
export function createShrubCanopyGeometry(): THREE.BufferGeometry {
  const center = new THREE.IcosahedronGeometry(0.28, 0);
  center.scale(1.15, 0.85, 1.15);
  center.translate(0, 0.24, 0);

  const sideA = new THREE.IcosahedronGeometry(0.21, 0);
  sideA.translate(0.2, 0.17, 0.08);

  const sideB = new THREE.IcosahedronGeometry(0.19, 0);
  sideB.translate(-0.18, 0.16, -0.1);

  return mergeNormalizedGeometries([center, sideA, sideB]);
}

/** Trapezoidal earthen levee prism along X in [-0.5, 0.5], y in [0, 1], earth-brown slopes & turf-green crest. */
export function createLeveeSegmentGeometry(): THREE.BufferGeometry {
  const halfLen = 0.5;
  const baseHalfW = 0.56;
  const topHalfW = 0.26;
  const quad = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    d: readonly [number, number, number],
  ): number[] => [...a, ...b, ...c, ...a, ...c, ...d];

  const p0: [number, number, number] = [-halfLen, 0, baseHalfW];
  const p1: [number, number, number] = [halfLen, 0, baseHalfW];
  const p2: [number, number, number] = [halfLen, 1, topHalfW];
  const p3: [number, number, number] = [-halfLen, 1, topHalfW];
  const p4: [number, number, number] = [-halfLen, 0, -baseHalfW];
  const p5: [number, number, number] = [halfLen, 0, -baseHalfW];
  const p6: [number, number, number] = [halfLen, 1, -topHalfW];
  const p7: [number, number, number] = [-halfLen, 1, -topHalfW];

  const coords = new Float32Array([
    ...quad(p0, p1, p2, p3), // +Z slope (6 verts)
    ...quad(p5, p4, p7, p6), // -Z slope (6 verts)
    ...quad(p3, p2, p6, p7), // top crest (6 verts)
    ...quad(p4, p0, p3, p7), // -X cap (6 verts)
    ...quad(p1, p5, p6, p2), // +X cap (6 verts)
  ]);
  const earth = new THREE.Color(0x8d6b46);
  const crest = new THREE.Color(0x5b8d43);
  const colors = new Float32Array(30 * 3);
  for (let v = 0; v < 30; v++) {
    const col = v >= 12 && v < 18 ? crest : earth;
    colors[v * 3] = col.r;
    colors[v * 3 + 1] = col.g;
    colors[v * 3 + 2] = col.b;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(coords, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** Concrete floodwall segment along X in [-0.5, 0.5], y in [0, 1], with dark plinth & slate coping cap. */
export function createFloodwallSegmentGeometry(): THREE.BufferGeometry {
  const plinth = new THREE.BoxGeometry(1.02, 0.16, 0.78);
  plinth.translate(0, 0.08, 0);
  const wall = new THREE.BoxGeometry(1.0, 0.68, 0.54);
  wall.translate(0, 0.50, 0);
  const cap = new THREE.BoxGeometry(1.04, 0.16, 0.68);
  cap.translate(0, 0.92, 0);
  return mergeNormalizedGeometries([plinth, wall, cap], [0x58626c, 0xd8dfe6, 0x3d4854]);
}

/** Vertical virtual gauging station post with sensor housing cap (y in [0, 1]). */
export function createGaugePostGeometry(): THREE.BufferGeometry {
  const pole = new THREE.CylinderGeometry(0.065, 0.085, 0.84, 8, 1);
  pole.translate(0, 0.42, 0);
  const head = new THREE.BoxGeometry(0.28, 0.16, 0.28);
  head.translate(0, 0.92, 0);
  return mergeNormalizedGeometries([pole, head]);
}

/** Horizontal transect cable/beam centered at origin along Z in [-0.5, 0.5]. */
export function createGaugeBeamGeometry(): THREE.BufferGeometry {
  const beam = new THREE.BoxGeometry(0.08, 0.08, 1.0);
  return mergeNormalizedGeometries([beam]);
}

export function createProceduralAssetLibrary(): ProceduralAssetLibrary {
  return {
    treeTrunk: createTreeTrunkGeometry(),
    deciduousCanopy: createDeciduousCanopyGeometry(),
    coniferousCanopy: createConiferousCanopyGeometry(),
    shrubCanopy: createShrubCanopyGeometry(),
    leveeSegment: createLeveeSegmentGeometry(),
    floodwallSegment: createFloodwallSegmentGeometry(),
    mobileBarrierSegment: createMobileBarrierSegmentGeometry(),
    retentionBasinMarker: createRetentionBasinMarkerGeometry(),
    gaugePost: createGaugePostGeometry(),
    gaugeBeam: createGaugeBeamGeometry(),
    buildingIntact: createBuildingIntactGeometry(),
    buildingDamaged: createBuildingDamagedGeometry(),
    buildingCollapsed: createBuildingCollapsedGeometry(),
  };
}

export function disposeProceduralAssetLibrary(lib: ProceduralAssetLibrary): void {
  lib.treeTrunk.dispose();
  lib.deciduousCanopy.dispose();
  lib.coniferousCanopy.dispose();
  lib.shrubCanopy.dispose();
  lib.leveeSegment.dispose();
  lib.floodwallSegment.dispose();
  lib.mobileBarrierSegment.dispose();
  lib.retentionBasinMarker.dispose();
  lib.gaugePost.dispose();
  lib.gaugeBeam.dispose();
  lib.buildingIntact.dispose();
  lib.buildingDamaged.dispose();
  lib.buildingCollapsed.dispose();
}
