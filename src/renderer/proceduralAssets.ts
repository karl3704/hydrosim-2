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
  readonly spillwaySillSegment: THREE.BufferGeometry;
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

/**
 * Trapezoidal earthen levee prism along X in [-0.5, 0.5], y in [0, 1], with realistic
 * 1:1.5-1:1.8 side slopes, earthen embankments, turf shoulders, and a bright gravel crest stripe.
 */
export function createLeveeSegmentGeometry(): THREE.BufferGeometry {
  const halfLen = 0.5;
  const baseHalfW = 0.5;
  const shoulderHalfW = 0.24;
  const crestHalfW = 0.14;
  const shoulderY = 0.86;
  const quad = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    d: readonly [number, number, number],
  ): number[] => [...a, ...b, ...c, ...a, ...c, ...d];

  const bF0: [number, number, number] = [-halfLen, 0, baseHalfW];
  const bF1: [number, number, number] = [halfLen, 0, baseHalfW];
  const sF0: [number, number, number] = [-halfLen, shoulderY, shoulderHalfW];
  const sF1: [number, number, number] = [halfLen, shoulderY, shoulderHalfW];
  const cF0: [number, number, number] = [-halfLen, 1, crestHalfW];
  const cF1: [number, number, number] = [halfLen, 1, crestHalfW];

  const bB0: [number, number, number] = [-halfLen, 0, -baseHalfW];
  const bB1: [number, number, number] = [halfLen, 0, -baseHalfW];
  const sB0: [number, number, number] = [-halfLen, shoulderY, -shoulderHalfW];
  const sB1: [number, number, number] = [halfLen, shoulderY, -shoulderHalfW];
  const cB0: [number, number, number] = [-halfLen, 1, -crestHalfW];
  const cB1: [number, number, number] = [halfLen, 1, -crestHalfW];

  const coords = new Float32Array([
    ...quad(bF0, bF1, sF1, sF0), // +Z lower earth slope (0..5)
    ...quad(bB1, bB0, sB0, sB1), // -Z lower earth slope (6..11)
    ...quad(sF0, sF1, cF1, cF0), // +Z turf shoulder (12..17)
    ...quad(sB1, sB0, cB0, cB1), // -Z turf shoulder (18..23)
    ...quad(cF0, cF1, cB1, cB0), // top bright gravel crest path (24..29)
    ...quad(bB0, bF0, cF0, cB0), // -X end cap (30..35)
    ...quad(bF1, bB1, cB1, cF1), // +X end cap (36..41)
  ]);
  const earth = new THREE.Color(0x8e6b45);
  const turf = new THREE.Color(0x5b8c42);
  const crest = new THREE.Color(0xdfd5b8);
  const colors = new Float32Array(42 * 3);
  for (let v = 0; v < 42; v++) {
    const col = v >= 24 && v < 30 ? crest : v >= 12 && v < 24 ? turf : earth;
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

/** Concrete floodwall / check-dam segment along X in [-0.5, 0.5], y in [0, 1], with bright coping cap. */
export function createFloodwallSegmentGeometry(): THREE.BufferGeometry {
  const plinth = new THREE.BoxGeometry(1.02, 0.20, 0.94);
  plinth.translate(0, 0.10, 0);
  const wall = new THREE.BoxGeometry(1.0, 0.62, 0.62);
  wall.translate(0, 0.51, 0);
  const cap = new THREE.BoxGeometry(1.04, 0.18, 0.78);
  cap.translate(0, 0.91, 0);
  return mergeNormalizedGeometries([plinth, wall, cap], [0x4a5562, 0xc4cdd6, 0xf2efe6]);
}

/** Broad low-profile concrete spillway overflow sill along X in [-0.5, 0.5], y in [0, 1]. */
export function createSpillwaySillSegmentGeometry(): THREE.BufferGeometry {
  const apron = new THREE.BoxGeometry(1.02, 0.52, 0.98);
  apron.translate(0, 0.26, 0);
  const deck = new THREE.BoxGeometry(1.01, 0.34, 0.80);
  deck.translate(0, 0.69, 0);
  const crestBand = new THREE.BoxGeometry(1.02, 0.14, 0.42);
  crestBand.translate(0, 0.93, 0);
  return mergeNormalizedGeometries([apron, deck, crestBand], [0x5c6670, 0xdce2e8, 0xc89b3c]);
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
    spillwaySillSegment: createSpillwaySillSegmentGeometry(),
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
  lib.spillwaySillSegment.dispose();
  lib.retentionBasinMarker.dispose();
  lib.gaugePost.dispose();
  lib.gaugeBeam.dispose();
  lib.buildingIntact.dispose();
  lib.buildingDamaged.dispose();
  lib.buildingCollapsed.dispose();
}
