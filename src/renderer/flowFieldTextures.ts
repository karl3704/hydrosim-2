import * as THREE from 'three';
import {
  sampleBarrierBankElevationM,
  type BarrierSegmentSpec,
} from './barrierPlacement';
import { type RenderFrameTransfer } from './rendererContracts';
import { packFlowTextureData, WATER_DRY_THRESHOLD_M, type WaterFlowPackSummary } from './waterMath';

/** Depth threshold (> 5 cm on first frame after load/reset) defining the permanent channel mask. */
export const CHANNEL_MASK_DEPTH_M = 0.05;

/** Bit flags encoded per cell in the R8 barrier face mask texture. */
export const BARRIER_MASK_WEST = 1;
export const BARRIER_MASK_EAST = 2;
export const BARRIER_MASK_NORTH = 4;
export const BARRIER_MASK_SOUTH = 8;

export interface FlowFieldUpdateResult {
  readonly gridChanged: boolean;
  readonly terrainUpdated: boolean;
  readonly channelMaskCaptured: boolean;
  readonly flowSummary: WaterFlowPackSummary;
}

/** Zero-allocation 2x and 4x max-pooled depth+eta mips ([maxDepth, etaOfMaxDepth] per texel). */
export function computeDepthMaxMips(
  flowRgba: Float32Array,
  elevation: Float32Array,
  nx: number,
  ny: number,
  outMip1: Float32Array,
  outMip2: Float32Array,
): void {
  const m1W = Math.ceil(nx / 2);
  const m1H = Math.ceil(ny / 2);
  for (let my = 0; my < m1H; my++) {
    const y0 = my * 2;
    const y1 = Math.min(ny - 1, y0 + 1);
    for (let mx = 0; mx < m1W; mx++) {
      const x0 = mx * 2;
      const x1 = Math.min(nx - 1, x0 + 1);
      let bestH = 0;
      let bestEta = 0;
      for (let y = y0; y <= y1; y++) {
        const row = y * nx;
        for (let x = x0; x <= x1; x++) {
          const idx = row + x;
          const h = flowRgba[idx * 4] ?? 0;
          if (h > bestH) {
            bestH = h;
            bestEta = (elevation[idx] ?? 0) + h;
          }
        }
      }
      const off = (my * m1W + mx) * 2;
      outMip1[off] = bestH;
      outMip1[off + 1] = bestEta;
    }
  }

  const m2W = Math.ceil(nx / 4);
  const m2H = Math.ceil(ny / 4);
  for (let my = 0; my < m2H; my++) {
    const y0 = my * 2;
    const y1 = Math.min(m1H - 1, y0 + 1);
    for (let mx = 0; mx < m2W; mx++) {
      const x0 = mx * 2;
      const x1 = Math.min(m1W - 1, x0 + 1);
      let bestH = 0;
      let bestEta = 0;
      for (let y = y0; y <= y1; y++) {
        const row = y * m1W;
        for (let x = x0; x <= x1; x++) {
          const srcOff = (row + x) * 2;
          const h = outMip1[srcOff] ?? 0;
          if (h > bestH) {
            bestH = h;
            bestEta = outMip1[srcOff + 1] ?? 0;
          }
        }
      }
      const off = (my * m2W + mx) * 2;
      outMip2[off] = bestH;
      outMip2[off + 1] = bestEta;
    }
  }
}

/** Builds the renderer-side R8 channel mask from initial water depth (> 5 cm). */
export function buildChannelMaskFromDepth(
  waterDepth: Float32Array,
  outMask: Uint8Array,
  thresholdM: number = CHANNEL_MASK_DEPTH_M,
): number {
  const n = Math.min(waterDepth.length, outMask.length);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const h = waterDepth[i]!;
    if (Number.isFinite(h) && h > thresholdM) {
      outMask[i] = 255;
      count++;
    } else {
      outMask[i] = 0;
    }
  }
  return count;
}

/** Rasterizes sub-grid barrier specs into a per-cell 4-bit R8 face mask (W/E/N/S). */
export function rasterizeBarrierFaceMask(
  barriers: readonly BarrierSegmentSpec[],
  elevation: Float32Array,
  nx: number,
  ny: number,
  outMask: Uint8Array,
): number {
  outMask.fill(0);
  if (barriers.length === 0 || nx <= 0 || ny <= 0) return 0;
  const hasElev = elevation.length >= nx * ny;
  let activeFaces = 0;

  for (const b of barriers) {
    if (!Number.isFinite(b.crestM) || b.kind === 'mobile_barrier_retracted') continue;
    if (hasElev) {
      const bankZ = sampleBarrierBankElevationM(elevation, nx, ny, b.axis, b.x, b.y);
      if (b.crestM <= bankZ + 0.01) continue;
    }
    if (b.axis === 'x') {
      if (b.y < 0 || b.y >= ny || b.x < 0 || b.x > nx) continue;
      const row = b.y * nx;
      if (b.x - 1 >= 0 && b.x - 1 < nx) outMask[row + b.x - 1] = (outMask[row + b.x - 1] ?? 0) | BARRIER_MASK_EAST;
      if (b.x >= 0 && b.x < nx) outMask[row + b.x] = (outMask[row + b.x] ?? 0) | BARRIER_MASK_WEST;
      activeFaces++;
    } else {
      if (b.x < 0 || b.x >= nx || b.y < 0 || b.y > ny) continue;
      if (b.y - 1 >= 0 && b.y - 1 < ny) {
        const idxN = (b.y - 1) * nx + b.x;
        outMask[idxN] = (outMask[idxN] ?? 0) | BARRIER_MASK_SOUTH;
      }
      if (b.y >= 0 && b.y < ny) {
        const idxS = b.y * nx + b.x;
        outMask[idxS] = (outMask[idxS] ?? 0) | BARRIER_MASK_NORTH;
      }
      activeFaces++;
    }
  }
  return activeFaces;
}

function makeTex(
  data: Float32Array | Uint8Array,
  w: number,
  h: number,
  format: THREE.PixelFormat,
  type: THREE.TextureDataType,
  linear: boolean,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, w, h, format, type);
  tex.minFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  return tex;
}

/**
 * Shared zero-allocation GPU texture store feeding both TerrainMesh (wet film)
 * and WaterSurface (flow, LOD max-mips, channel mask, and barrier face mask).
 */
export class FlowFieldTextures {
  private nx = 0;
  private ny = 0;
  private dx = 0;
  private lastTerrainRevision = -1;
  private lastLoadEpoch = -1;
  private lastSimTimeSec: number | null = null;
  private lastFrameRef: RenderFrameTransfer | null = null;
  private channelCaptured = false;
  private barriers: readonly BarrierSegmentSpec[] = [];

  private elevation = new Float32Array(0);
  private flowRgba = new Float32Array(0);
  private depthMip1 = new Float32Array(0);
  private depthMip2 = new Float32Array(0);
  private channelMask = new Uint8Array(0);
  private barrierMask = new Uint8Array(0);

  private elevationTex: THREE.DataTexture | null = null;
  private flowTex: THREE.DataTexture | null = null;
  private depthMip1Tex: THREE.DataTexture | null = null;
  private depthMip2Tex: THREE.DataTexture | null = null;
  private channelMaskTex: THREE.DataTexture | null = null;
  private barrierMaskTex: THREE.DataTexture | null = null;
  private lastFlowSummary: WaterFlowPackSummary = { wetCellCount: 0, maxDepthM: 0, maxSpeedMs: 0 };

  getElevationData(): Float32Array { return this.elevation; }
  getFlowData(): Float32Array { return this.flowRgba; }
  getDepthMip1Data(): Float32Array { return this.depthMip1; }
  getDepthMip2Data(): Float32Array { return this.depthMip2; }
  getChannelMaskData(): Uint8Array { return this.channelMask; }
  getBarrierMaskData(): Uint8Array { return this.barrierMask; }
  getLastFlowSummary(): WaterFlowPackSummary { return this.lastFlowSummary; }

  getElevationTex(): THREE.DataTexture | null { return this.elevationTex; }
  getFlowTex(): THREE.DataTexture | null { return this.flowTex; }
  getDepthMip1Tex(): THREE.DataTexture | null { return this.depthMip1Tex; }
  getDepthMip2Tex(): THREE.DataTexture | null { return this.depthMip2Tex; }
  getChannelMaskTex(): THREE.DataTexture | null { return this.channelMaskTex; }
  getBarrierMaskTex(): THREE.DataTexture | null { return this.barrierMaskTex; }

  setBarriers(barriers: readonly BarrierSegmentSpec[]): void {
    this.barriers = barriers;
    if (this.nx > 0 && this.ny > 0 && this.barrierMaskTex) {
      rasterizeBarrierFaceMask(this.barriers, this.elevation, this.nx, this.ny, this.barrierMask);
      this.barrierMaskTex.needsUpdate = true;
    }
  }

  updateFromFrame(frame: RenderFrameTransfer): FlowFieldUpdateResult {
    if (frame === this.lastFrameRef && this.nx === frame.nx && this.ny === frame.ny && this.dx === frame.dx) {
      return {
        gridChanged: false,
        terrainUpdated: false,
        channelMaskCaptured: false,
        flowSummary: this.lastFlowSummary,
      };
    }

    const gridChanged = this.nx !== frame.nx || this.ny !== frame.ny || this.dx !== frame.dx;
    if (gridChanged) this.rebuild(frame.nx, frame.ny, frame.dx);

    const isReloadOrReset =
      gridChanged ||
      frame.loadEpoch !== this.lastLoadEpoch ||
      (this.lastSimTimeSec !== null && frame.simTimeSec < this.lastSimTimeSec - 1e-6);
    if (isReloadOrReset) this.channelCaptured = false;

    const cellCount = this.nx * this.ny;
    let terrainUpdated = gridChanged;
    if (frame.elevation && frame.elevation.length === cellCount) {
      if (gridChanged || frame.terrainRevision !== this.lastTerrainRevision) {
        this.elevation.set(frame.elevation);
        this.elevationTex!.needsUpdate = true;
        this.lastTerrainRevision = frame.terrainRevision;
        terrainUpdated = true;
        rasterizeBarrierFaceMask(this.barriers, this.elevation, this.nx, this.ny, this.barrierMask);
        this.barrierMaskTex!.needsUpdate = true;
      }
    }

    this.lastFlowSummary = packFlowTextureData(
      frame.waterDepth, frame.velX, frame.velY, this.flowRgba, WATER_DRY_THRESHOLD_M,
    );
    this.flowTex!.needsUpdate = true;

    computeDepthMaxMips(this.flowRgba, this.elevation, this.nx, this.ny, this.depthMip1, this.depthMip2);
    this.depthMip1Tex!.needsUpdate = true;
    this.depthMip2Tex!.needsUpdate = true;

    let channelMaskCaptured = false;
    if (!this.channelCaptured) {
      buildChannelMaskFromDepth(frame.waterDepth, this.channelMask, CHANNEL_MASK_DEPTH_M);
      this.channelMaskTex!.needsUpdate = true;
      this.channelCaptured = true;
      channelMaskCaptured = true;
    }

    this.lastLoadEpoch = frame.loadEpoch;
    this.lastSimTimeSec = frame.simTimeSec;
    this.lastFrameRef = frame;
    return { gridChanged, terrainUpdated, channelMaskCaptured, flowSummary: this.lastFlowSummary };
  }

  private rebuild(nx: number, ny: number, dx: number): void {
    this.disposeTextures();
    this.nx = nx;
    this.ny = ny;
    this.dx = dx;
    this.lastTerrainRevision = -1;
    this.channelCaptured = false;

    const cellCount = nx * ny;
    const m1W = Math.ceil(nx / 2);
    const m1H = Math.ceil(ny / 2);
    const m2W = Math.ceil(nx / 4);
    const m2H = Math.ceil(ny / 4);

    this.elevation = new Float32Array(cellCount);
    this.flowRgba = new Float32Array(cellCount * 4);
    this.depthMip1 = new Float32Array(m1W * m1H * 2);
    this.depthMip2 = new Float32Array(m2W * m2H * 2);
    this.channelMask = new Uint8Array(cellCount);
    this.barrierMask = new Uint8Array(cellCount);

    this.elevationTex = makeTex(this.elevation, nx, ny, THREE.RedFormat, THREE.FloatType, false);
    this.flowTex = makeTex(this.flowRgba, nx, ny, THREE.RGBAFormat, THREE.FloatType, false);
    this.depthMip1Tex = makeTex(this.depthMip1, m1W, m1H, THREE.RGFormat, THREE.FloatType, false);
    this.depthMip2Tex = makeTex(this.depthMip2, m2W, m2H, THREE.RGFormat, THREE.FloatType, false);
    this.channelMaskTex = makeTex(this.channelMask, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);
    this.barrierMaskTex = makeTex(this.barrierMask, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, false);

    if (this.barriers.length > 0) {
      rasterizeBarrierFaceMask(this.barriers, this.elevation, nx, ny, this.barrierMask);
      this.barrierMaskTex.needsUpdate = true;
    }
  }

  private disposeTextures(): void {
    this.elevationTex?.dispose(); this.elevationTex = null;
    this.flowTex?.dispose(); this.flowTex = null;
    this.depthMip1Tex?.dispose(); this.depthMip1Tex = null;
    this.depthMip2Tex?.dispose(); this.depthMip2Tex = null;
    this.channelMaskTex?.dispose(); this.channelMaskTex = null;
    this.barrierMaskTex?.dispose(); this.barrierMaskTex = null;
  }

  dispose(): void {
    this.disposeTextures();
    this.nx = 0; this.ny = 0; this.dx = 0;
    this.lastTerrainRevision = -1;
    this.lastLoadEpoch = -1;
    this.lastSimTimeSec = null;
    this.lastFrameRef = null;
    this.channelCaptured = false;
  }
}
