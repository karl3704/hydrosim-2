import * as THREE from 'three';

/** Resolution of the deterministic tileable RG8 water-detail noise texture (128x128 = 32 KB). */
export const WATER_NOISE_SIZE = 128;
export const WATER_NOISE_SEED = 0x51a7c3d9;

function hashPeriodic(ix: number, iy: number, period: number, seed: number): number {
  const wx = ((ix % period) + period) % period;
  const wy = ((iy % period) + period) % period;
  let h = (Math.imul(wx + 0x9e3779b1, 0x85ebca6b) ^ Math.imul(wy + 0xc2b2ae35, 0x27d4eb2f) ^ seed) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
  h = h ^ (h >>> 15);
  return (h >>> 0) / 4294967296;
}

function fadeQuintic(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function periodicValueNoise(u: number, v: number, period: number, seed: number): number {
  const fx = u * period;
  const fy = v * period;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const ux = fadeQuintic(fx - x0);
  const uy = fadeQuintic(fy - y0);

  const n00 = hashPeriodic(x0, y0, period, seed);
  const n10 = hashPeriodic(x0 + 1, y0, period, seed);
  const n01 = hashPeriodic(x0, y0 + 1, period, seed);
  const n11 = hashPeriodic(x0 + 1, y0 + 1, period, seed);

  const nx0 = n00 + (n10 - n00) * ux;
  const nx1 = n01 + (n11 - n01) * ux;
  return nx0 + (nx1 - nx0) * uy;
}

function normalizeChannelToBytes(
  raw: Float32Array,
  outRg: Uint8Array,
  channelOffset: 0 | 1,
): void {
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]!;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const invSpan = maxV > minV + 1e-6 ? 1 / (maxV - minV) : 0;
  for (let i = 0; i < raw.length; i++) {
    const norm = (raw[i]! - minV) * invSpan;
    outRg[i * 2 + channelOffset] = Math.round(8 + norm * 240);
  }
}

/**
 * Generates a byte-deterministic, seamlessly tileable RG8 noise field:
 * - R channel: smooth multi-octave periodic value noise (periods 8, 16, 32) for surface ripples
 * - G channel: decorrelated finer periodic noise (periods 16, 32, 64) for flow streaks & torn foam
 * Every octave period divides `size` evenly (for power-of-two sizes >= 64), guaranteeing C2 wrap continuity.
 */
export function generateTileableNoiseRg8(
  size: number = WATER_NOISE_SIZE,
  seed: number = WATER_NOISE_SEED,
): Uint8Array {
  if (!Number.isInteger(size) || size < 16) {
    throw new RangeError(`Noise texture size must be an integer >= 16 (got ${size}).`);
  }
  const pixelCount = size * size;
  const rRaw = new Float32Array(pixelCount);
  const gRaw = new Float32Array(pixelCount);

  const pR0 = Math.max(4, Math.min(8, size >> 2));
  const pR1 = Math.max(8, Math.min(16, size >> 1));
  const pR2 = Math.max(16, Math.min(32, size));
  const pG0 = Math.max(8, Math.min(16, size >> 1));
  const pG1 = Math.max(16, Math.min(32, size));
  const pG2 = Math.max(16, Math.min(64, size));

  const seedR0 = seed | 0;
  const seedR1 = (seed ^ 0x1b873593) | 0;
  const seedR2 = (seed ^ 0x45d9f3b) | 0;
  const seedG0 = (seed ^ 0x6b43a9b5) | 0;
  const seedG1 = (seed ^ 0x2f6e2b1) | 0;
  const seedG2 = (seed ^ 0x3c6ef372) | 0;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = row + x;
      rRaw[idx] =
        0.54 * periodicValueNoise(u, v, pR0, seedR0) +
        0.31 * periodicValueNoise(u, v, pR1, seedR1) +
        0.15 * periodicValueNoise(u, v, pR2, seedR2);
      gRaw[idx] =
        0.44 * periodicValueNoise(u, v, pG0, seedG0) +
        0.36 * periodicValueNoise(u, v, pG1, seedG1) +
        0.20 * periodicValueNoise(u, v, pG2, seedG2);
    }
  }

  const out = new Uint8Array(pixelCount * 2);
  normalizeChannelToBytes(rRaw, out, 0);
  normalizeChannelToBytes(gRaw, out, 1);
  return out;
}

/** Creates a Three.js WebGL2 RG8 repeating linear DataTexture for the water shader. */
export function createTileableNoiseTexture(
  size: number = WATER_NOISE_SIZE,
  seed: number = WATER_NOISE_SEED,
): THREE.DataTexture {
  const data = generateTileableNoiseRg8(size, seed);
  const tex = new THREE.DataTexture(data, size, size, THREE.RGFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}
