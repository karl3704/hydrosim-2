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
