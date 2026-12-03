import * as THREE from 'three';

/**
 * Merges multiple geometries into one flat-shaded non-indexed BufferGeometry with optional per-part vertex colors.
 * Disposes all input geometries.
 */
export function mergeNormalizedGeometries(
  parts: readonly THREE.BufferGeometry[],
  partColorsHex?: readonly number[],
): THREE.BufferGeometry {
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
  const colors = partColorsHex ? new Float32Array(totalVerts * 3) : null;
  const tmpColor = new THREE.Color();
  let offset = 0;
  for (let pIdx = 0; pIdx < nonIndexed.length; pIdx++) {
    const g = nonIndexed[pIdx]!;
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    positions.set(pos.array as Float32Array, offset);
    normals.set(norm.array as Float32Array, offset);
    if (colors) {
      tmpColor.setHex(partColorsHex![pIdx] ?? 0xffffff);
      for (let v = 0; v < pos.count; v++) {
        colors[offset + v * 3] = tmpColor.r;
        colors[offset + v * 3 + 1] = tmpColor.g;
        colors[offset + v * 3 + 2] = tmpColor.b;
      }
    }
    offset += pos.count * 3;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colors) merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/** Sharp low-poly intact building massing with dark AO plinth, crisp facade, and terracotta pitched roof (y in [0, 1]). */
export function createBuildingIntactGeometry(): THREE.BufferGeometry {
  const plinth = new THREE.BoxGeometry(1.04, 0.14, 1.04);
  plinth.translate(0, 0.07, 0);

  const body = new THREE.BoxGeometry(0.94, 0.60, 0.94);
  body.translate(0, 0.44, 0);

  const eaves = new THREE.BoxGeometry(1.02, 0.05, 1.02);
  eaves.translate(0, 0.765, 0);

  // Overhanging clean hipped roof (0.74 * sqrt(2) = 1.046 > 1.02 eaves -> no jagged z-clip)
  const roof = new THREE.CylinderGeometry(0.26, 0.74, 0.21, 4, 1);
  roof.rotateY(Math.PI * 0.25);
  roof.translate(0, 0.895, 0);

  return mergeNormalizedGeometries(
    [plinth, body, eaves, roof],
    [0x444b52, 0xf3eee6, 0x4f4742, 0xb84c39],
  );
}

/** Visibly damaged building with breached upper facade & bright amber warning roofline (y in [0, ~0.95]). */
export function createBuildingDamagedGeometry(): THREE.BufferGeometry {
  const base = new THREE.BoxGeometry(1.02, 0.42, 1.02);
  base.translate(0, 0.21, 0);

  const upperA = new THREE.BoxGeometry(0.56, 0.36, 0.88);
  upperA.rotateZ(-0.08);
  upperA.translate(-0.16, 0.58, 0.02);

  const upperB = new THREE.BoxGeometry(0.36, 0.26, 0.76);
  upperB.rotateZ(0.11);
  upperB.translate(0.26, 0.52, -0.05);

  const tiltedRoof = new THREE.BoxGeometry(0.94, 0.14, 0.92);
  tiltedRoof.rotateZ(-0.14);
  tiltedRoof.rotateX(0.06);
  tiltedRoof.translate(-0.04, 0.83, 0);

  return mergeNormalizedGeometries(
    [base, upperA, upperB, tiltedRoof],
    [0x4d4a46, 0xe8dfd0, 0xd8cec0, 0xe8a317],
  );
}

/** Collapsed structural rubble mound with angular broken masonry blocks & fallen roof slab (y in [0, ~0.42]). */
export function createBuildingCollapsedGeometry(): THREE.BufferGeometry {
  const mound = new THREE.BoxGeometry(1.08, 0.16, 1.08);
  mound.translate(0, 0.08, 0);

  const blockA = new THREE.BoxGeometry(0.54, 0.20, 0.48);
  blockA.rotateY(0.32);
  blockA.rotateZ(0.24);
  blockA.translate(-0.20, 0.18, 0.14);

  const blockB = new THREE.BoxGeometry(0.46, 0.18, 0.56);
  blockB.rotateY(-0.48);
  blockB.rotateX(-0.22);
  blockB.translate(0.22, 0.17, -0.12);

  const fallenSlab = new THREE.BoxGeometry(0.70, 0.09, 0.60);
  fallenSlab.rotateZ(-0.28);
  fallenSlab.rotateY(0.18);
  fallenSlab.translate(0.04, 0.26, 0.04);

  const debrisC = new THREE.IcosahedronGeometry(0.18, 0);
  debrisC.scale(1.2, 0.65, 1.0);
  debrisC.translate(-0.28, 0.12, -0.26);

  return mergeNormalizedGeometries(
    [mound, blockA, blockB, fallenSlab, debrisC],
    [0x4b4641, 0x7a7066, 0x6c645c, 0x994a3d, 0x625a52],
  );
}

/** Modular deployable mobile flood barrier with dark H-frame steel posts & bold signal-orange stoplogs (x in [-0.5, 0.5], y in [0, 1]). */
export function createMobileBarrierSegmentGeometry(): THREE.BufferGeometry {
  const sill = new THREE.BoxGeometry(1.0, 0.14, 0.78);
  sill.translate(0, 0.07, 0);

  const stoplogPanel = new THREE.BoxGeometry(0.96, 0.74, 0.48);
  stoplogPanel.translate(0, 0.51, 0);

  const topRail = new THREE.BoxGeometry(1.02, 0.12, 0.58);
  topRail.translate(0, 0.94, 0);

  const postLeft = new THREE.BoxGeometry(0.18, 0.98, 0.68);
  postLeft.translate(-0.42, 0.49, 0);

  const postRight = new THREE.BoxGeometry(0.18, 0.98, 0.68);
  postRight.translate(0.42, 0.49, 0);

  return mergeNormalizedGeometries(
    [sill, stoplogPanel, topRail, postLeft, postRight],
    [0x6a737d, 0xffffff, 0xffd09b, 0x2b3440, 0x2b3440],
  );
}

/** Low stone/concrete retention-basin perimeter riprap curb & intake marker (y in [0, 1]). */
export function createRetentionBasinMarkerGeometry(): THREE.BufferGeometry {
  const baseCurb = new THREE.BoxGeometry(0.92, 0.55, 0.92);
  baseCurb.translate(0, 0.275, 0);

  const topRim = new THREE.BoxGeometry(0.76, 0.45, 0.76);
  topRim.translate(0, 0.775, 0);

  return mergeNormalizedGeometries([baseCurb, topRim], [0x506c78, 0x7fa2b2]);
}
