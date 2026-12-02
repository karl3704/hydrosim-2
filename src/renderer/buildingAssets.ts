import * as THREE from 'three';

/** Merges multiple geometries into one flat-shaded non-indexed BufferGeometry and disposes inputs. */
export function mergeNormalizedGeometries(parts: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  const nonIndexed = parts.map((g) => {
    const out = g.index ? g.toNonIndexed() : g.clone();
    out.computeVertexNormals();
    g.dispose();
    return out;
  });

  let totalVerts = 0;
  for (const g of nonIndexed) totalVerts += g.getAttribute('position').count;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    positions.set(pos.array as Float32Array, offset);
    normals.set(norm.array as Float32Array, offset);
    offset += pos.count * 3;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/** Sharp low-poly intact building massing with plinth, main facade, and pitched hip roof (y in [0, 1]). */
export function createBuildingIntactGeometry(): THREE.BufferGeometry {
  const plinth = new THREE.BoxGeometry(1.0, 0.12, 1.0);
  plinth.translate(0, 0.06, 0);

  const body = new THREE.BoxGeometry(0.94, 0.64, 0.94);
  body.translate(0, 0.44, 0);

  const eaves = new THREE.BoxGeometry(0.99, 0.05, 0.99);
  eaves.translate(0, 0.785, 0);

  const roof = new THREE.CylinderGeometry(0.32, 0.68, 0.19, 4, 1);
  roof.rotateY(Math.PI * 0.25);
  roof.translate(0, 0.905, 0);

  return mergeNormalizedGeometries([plinth, body, eaves, roof]);
}

/** Visibly damaged building with breached upper facade, buckled roofline & offset eaves (y in [0, ~0.95]). */
export function createBuildingDamagedGeometry(): THREE.BufferGeometry {
  const base = new THREE.BoxGeometry(0.98, 0.42, 0.98);
  base.translate(0, 0.21, 0);

  const upperA = new THREE.BoxGeometry(0.56, 0.36, 0.88);
  upperA.rotateZ(-0.08);
  upperA.translate(-0.16, 0.58, 0.02);

  const upperB = new THREE.BoxGeometry(0.36, 0.26, 0.76);
  upperB.rotateZ(0.11);
  upperB.translate(0.26, 0.52, -0.05);

  const tiltedRoof = new THREE.BoxGeometry(0.88, 0.12, 0.86);
  tiltedRoof.rotateZ(-0.14);
  tiltedRoof.rotateX(0.06);
  tiltedRoof.translate(-0.04, 0.82, 0);

  return mergeNormalizedGeometries([base, upperA, upperB, tiltedRoof]);
}

/** Collapsed structural rubble mound with angular broken masonry blocks & fallen roof slab (y in [0, ~0.42]). */
export function createBuildingCollapsedGeometry(): THREE.BufferGeometry {
  const mound = new THREE.BoxGeometry(1.06, 0.16, 1.06);
  mound.translate(0, 0.08, 0);

  const blockA = new THREE.BoxGeometry(0.54, 0.20, 0.48);
  blockA.rotateY(0.32);
  blockA.rotateZ(0.24);
  blockA.translate(-0.20, 0.18, 0.14);

  const blockB = new THREE.BoxGeometry(0.46, 0.18, 0.56);
  blockB.rotateY(-0.48);
  blockB.rotateX(-0.22);
  blockB.translate(0.22, 0.17, -0.12);

  const fallenSlab = new THREE.BoxGeometry(0.68, 0.08, 0.58);
  fallenSlab.rotateZ(-0.28);
  fallenSlab.rotateY(0.18);
  fallenSlab.translate(0.04, 0.26, 0.04);

  const debrisC = new THREE.IcosahedronGeometry(0.18, 0);
  debrisC.scale(1.2, 0.65, 1.0);
  debrisC.translate(-0.28, 0.12, -0.26);

  return mergeNormalizedGeometries([mound, blockA, blockB, fallenSlab, debrisC]);
}

/** Modular deployable aluminum/steel mobile flood barrier with H-frame posts & coping (x in [-0.5, 0.5], y in [0, 1]). */
export function createMobileBarrierSegmentGeometry(): THREE.BufferGeometry {
  const sill = new THREE.BoxGeometry(1.0, 0.10, 0.34);
  sill.translate(0, 0.05, 0);

  const stoplogPanel = new THREE.BoxGeometry(0.94, 0.80, 0.14);
  stoplogPanel.translate(0, 0.50, 0);

  const topRail = new THREE.BoxGeometry(1.0, 0.10, 0.20);
  topRail.translate(0, 0.95, 0);

  const postLeft = new THREE.BoxGeometry(0.12, 0.96, 0.28);
  postLeft.translate(-0.44, 0.48, 0);

  const postRight = new THREE.BoxGeometry(0.12, 0.96, 0.28);
  postRight.translate(0.44, 0.48, 0);

  return mergeNormalizedGeometries([sill, stoplogPanel, topRail, postLeft, postRight]);
}

/** Low stone/concrete retention-basin perimeter riprap curb & intake marker (y in [0, 1]). */
export function createRetentionBasinMarkerGeometry(): THREE.BufferGeometry {
  const baseCurb = new THREE.BoxGeometry(0.92, 0.55, 0.92);
  baseCurb.translate(0, 0.275, 0);

  const topRim = new THREE.BoxGeometry(0.76, 0.45, 0.76);
  topRim.translate(0, 0.775, 0);

  return mergeNormalizedGeometries([baseCurb, topRim]);
}
