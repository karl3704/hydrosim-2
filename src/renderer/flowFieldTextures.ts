import * as THREE from 'three';
import { type OverlayScalarKind } from '../core/inspect/columnTypes';
import { type BarrierSegmentSpec } from './barrierPlacement';
import {
  BARRIER_MASK_EAST, BARRIER_MASK_NORTH, BARRIER_MASK_SOUTH, BARRIER_MASK_WEST,
  buildChannelMaskFromDepth, CHANNEL_MASK_DEPTH_M, computeDepthMaxMips,
  hasShallowBedrockCell, rasterizeBarrierFaceMask,
} from './flowFieldPackers';
import { createTileableNoiseTexture } from './noiseTexture';
import { type RenderFrameTransfer } from './rendererContracts';
import { createSedimentPaletteTexture } from './sedimentPalette';
import { packFlowTextureData, WATER_DRY_THRESHOLD_M, type WaterFlowPackSummary } from './waterMath';

export {
  BARRIER_MASK_EAST, BARRIER_MASK_NORTH, BARRIER_MASK_SOUTH, BARRIER_MASK_WEST,
  buildChannelMaskFromDepth, CHANNEL_MASK_DEPTH_M, computeDepthMaxMips, rasterizeBarrierFaceMask,
};

export interface FlowFieldUpdateResult {
  readonly gridChanged: boolean;
  readonly terrainUpdated: boolean;
  readonly channelMaskCaptured: boolean;
  readonly flowSummary: WaterFlowPackSummary;
}

function makeTex(
  data: Float32Array | Uint8Array, w: number, h: number,
  format: THREE.PixelFormat, type: THREE.TextureDataType, linear: boolean,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, w, h, format, type);
  tex.minFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  return tex;
}

/**
 * Shared zero-allocation GPU texture store feeding TerrainMesh, WaterSurface, and HoverProbe:
 * - Elevation, RGBA32F flow, 2x/4x depth max-mips, channel/barrier masks, landuse & topSoil
 * - Analytical overlayScalar (R32F) & one-shot bedrockDepthM (R32F) for Soil Moisture / Subsurface
 */
export class FlowFieldTextures {
  private nx = 0; private ny = 0; private dx = 0;
  private lastTerrainRevision = -1; private lastLoadEpoch = -1;
  private lastSimTimeSec: number | null = null; private lastFrameRef: RenderFrameTransfer | null = null;
  private channelCaptured = false; private hasOverlay = false; private hasBedrock = false; private shallowBedrock = false;
  private overlayKind: OverlayScalarKind | null = null;
  private barriers: readonly BarrierSegmentSpec[] = [];

  private elevation = new Float32Array(0); private flowRgba = new Float32Array(0);
  private depthMip1 = new Float32Array(0); private depthMip2 = new Float32Array(0);
  private channelMask = new Uint8Array(0); private barrierMask = new Uint8Array(0);
  private landuse = new Uint8Array(0); private topSoilMaterial = new Uint8Array(0);
  private overlayScalar = new Float32Array(0); private bedrockDepthM = new Float32Array(0);

  private elevationTex: THREE.DataTexture | null = null;
  private flowTex: THREE.DataTexture | null = null;
  private depthMip1Tex: THREE.DataTexture | null = null;
  private depthMip2Tex: THREE.DataTexture | null = null;
  private channelMaskTex: THREE.DataTexture | null = null;
  private barrierMaskTex: THREE.DataTexture | null = null;
  private landuseTex: THREE.DataTexture | null = null;
  private topSoilTex: THREE.DataTexture | null = null;
  private overlayTex: THREE.DataTexture | null = null;
  private bedrockTex: THREE.DataTexture | null = null;
  private noiseTex: THREE.DataTexture | null = null;
  private sedimentPaletteTex: THREE.DataTexture | null = null;
  private lastFlowSummary: WaterFlowPackSummary = { wetCellCount: 0, maxDepthM: 0, maxSpeedMs: 0 };

  getGridSize(): { readonly nx: number; readonly ny: number; readonly dx: number } {
    return { nx: this.nx, ny: this.ny, dx: this.dx };
  }
  getElevationData(): Float32Array { return this.elevation; }
  getFlowData(): Float32Array { return this.flowRgba; }
  getDepthMip1Data(): Float32Array { return this.depthMip1; }
  getDepthMip2Data(): Float32Array { return this.depthMip2; }
  getChannelMaskData(): Uint8Array { return this.channelMask; }
  getBarrierMaskData(): Uint8Array { return this.barrierMask; }
  getLanduseData(): Uint8Array { return this.landuse; }
  getTopSoilMaterialData(): Uint8Array { return this.topSoilMaterial; }
  getOverlayData(): Float32Array { return this.overlayScalar; }
  getBedrockDepthData(): Float32Array { return this.bedrockDepthM; }
  hasOverlayData(): boolean { return this.hasOverlay; }
  hasBedrockData(): boolean { return this.hasBedrock; }
  hasShallowBedrock(): boolean { return this.shallowBedrock; }
  getOverlayKind(): OverlayScalarKind | null { return this.overlayKind; }
  getLastFlowSummary(): WaterFlowPackSummary { return this.lastFlowSummary; }

  getElevationTex(): THREE.DataTexture | null { return this.elevationTex; }
  getFlowTex(): THREE.DataTexture | null { return this.flowTex; }
  getDepthMip1Tex(): THREE.DataTexture | null { return this.depthMip1Tex; }
  getDepthMip2Tex(): THREE.DataTexture | null { return this.depthMip2Tex; }
  getChannelMaskTex(): THREE.DataTexture | null { return this.channelMaskTex; }
  getBarrierMaskTex(): THREE.DataTexture | null { return this.barrierMaskTex; }
  getLanduseTex(): THREE.DataTexture | null { return this.landuseTex; }
  getTopSoilTex(): THREE.DataTexture | null { return this.topSoilTex; }
  getOverlayTex(): THREE.DataTexture | null { return this.overlayTex; }
  getBedrockTex(): THREE.DataTexture | null { return this.bedrockTex; }

  getNoiseTex(): THREE.DataTexture {
    if (!this.noiseTex) this.noiseTex = createTileableNoiseTexture();
    return this.noiseTex;
  }

  getSedimentPaletteTex(): THREE.DataTexture {
    if (!this.sedimentPaletteTex) this.sedimentPaletteTex = createSedimentPaletteTexture();
    return this.sedimentPaletteTex;
  }

  setBarriers(barriers: readonly BarrierSegmentSpec[]): void {
    this.barriers = barriers;
    if (this.nx > 0 && this.ny > 0 && this.barrierMaskTex) {
      rasterizeBarrierFaceMask(this.barriers, this.elevation, this.nx, this.ny, this.barrierMask);
      this.barrierMaskTex.needsUpdate = true;
    }
  }

  updateFromFrame(frame: RenderFrameTransfer): FlowFieldUpdateResult {
    if (frame === this.lastFrameRef && this.nx === frame.nx && this.ny === frame.ny && this.dx === frame.dx) {
      return { gridChanged: false, terrainUpdated: false, channelMaskCaptured: false, flowSummary: this.lastFlowSummary };
    }
    const gridChanged = this.nx !== frame.nx || this.ny !== frame.ny || this.dx !== frame.dx;
    if (gridChanged) this.rebuild(frame.nx, frame.ny, frame.dx);

    const isReloadOrReset =
      gridChanged || frame.loadEpoch !== this.lastLoadEpoch ||
      (this.lastSimTimeSec !== null && frame.simTimeSec < this.lastSimTimeSec - 1e-6);
    if (isReloadOrReset) {
      this.channelCaptured = false;
      this.hasBedrock = false;
      this.shallowBedrock = false;
    }

    const cellCount = this.nx * this.ny;
    let terrainUpdated = gridChanged;
    let channelMaskCaptured = false;
    const revChanged = gridChanged || frame.terrainRevision !== this.lastTerrainRevision;
    if (revChanged) {
      if (frame.elevation && frame.elevation.length === cellCount) {
        this.elevation.set(frame.elevation);
        this.elevationTex!.needsUpdate = true;
        terrainUpdated = true;
        rasterizeBarrierFaceMask(this.barriers, this.elevation, this.nx, this.ny, this.barrierMask);
        this.barrierMaskTex!.needsUpdate = true;
      }
      if (frame.landuse && frame.landuse.length === cellCount) {
        this.landuse.set(frame.landuse);
        this.landuseTex!.needsUpdate = true;
      }
      if (frame.topSoilMaterial && frame.topSoilMaterial.length === cellCount) {
        this.topSoilMaterial.set(frame.topSoilMaterial);
        this.topSoilTex!.needsUpdate = true;
      }
      if (frame.channelMask && frame.channelMask.length === cellCount) {
        this.channelMask.set(frame.channelMask);
        this.channelMaskTex!.needsUpdate = true;
        this.channelCaptured = true;
        channelMaskCaptured = true;
      }
      if (frame.elevation || frame.landuse || frame.topSoilMaterial || frame.channelMask) {
        this.lastTerrainRevision = frame.terrainRevision;
      }
    }

    if (frame.overlayScalar && frame.overlayScalar.length === cellCount) {
      this.overlayScalar.set(frame.overlayScalar);
      this.overlayTex!.needsUpdate = true;
      this.hasOverlay = true;
      this.overlayKind = frame.overlayKind ?? this.overlayKind;
    } else if (isReloadOrReset) {
      this.hasOverlay = false;
      this.overlayKind = null;
    }
    if (frame.bedrockDepthM && frame.bedrockDepthM.length === cellCount) {
      this.bedrockDepthM.set(frame.bedrockDepthM);
      this.bedrockTex!.needsUpdate = true;
      this.hasBedrock = true;
      this.shallowBedrock = hasShallowBedrockCell(this.bedrockDepthM);
    }

    this.lastFlowSummary = packFlowTextureData(
      frame.waterDepth, frame.velX, frame.velY, this.flowRgba, WATER_DRY_THRESHOLD_M,
    );
    this.flowTex!.needsUpdate = true;

    computeDepthMaxMips(this.flowRgba, this.elevation, this.nx, this.ny, this.depthMip1, this.depthMip2);
    this.depthMip1Tex!.needsUpdate = true;
    this.depthMip2Tex!.needsUpdate = true;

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
    this.disposeGridTextures();
    this.nx = nx; this.ny = ny; this.dx = dx;
    this.lastTerrainRevision = -1; this.channelCaptured = false;
    this.hasOverlay = false; this.hasBedrock = false; this.shallowBedrock = false; this.overlayKind = null;

    const cellCount = nx * ny;
    const m1W = Math.ceil(nx / 2), m1H = Math.ceil(ny / 2);
    const m2W = Math.ceil(nx / 4), m2H = Math.ceil(ny / 4);
    this.elevation = new Float32Array(cellCount); this.flowRgba = new Float32Array(cellCount * 4);
    this.depthMip1 = new Float32Array(m1W * m1H * 2); this.depthMip2 = new Float32Array(m2W * m2H * 2);
    this.channelMask = new Uint8Array(cellCount); this.barrierMask = new Uint8Array(cellCount);
    this.landuse = new Uint8Array(cellCount); this.topSoilMaterial = new Uint8Array(cellCount).fill(4);
    this.overlayScalar = new Float32Array(cellCount).fill(-1);
    this.bedrockDepthM = new Float32Array(cellCount).fill(-1);

    this.elevationTex = makeTex(this.elevation, nx, ny, THREE.RedFormat, THREE.FloatType, false);
    this.flowTex = makeTex(this.flowRgba, nx, ny, THREE.RGBAFormat, THREE.FloatType, false);
    this.depthMip1Tex = makeTex(this.depthMip1, m1W, m1H, THREE.RGFormat, THREE.FloatType, false);
    this.depthMip2Tex = makeTex(this.depthMip2, m2W, m2H, THREE.RGFormat, THREE.FloatType, false);
    this.channelMaskTex = makeTex(this.channelMask, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);
    this.barrierMaskTex = makeTex(this.barrierMask, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, false);
    this.landuseTex = makeTex(this.landuse, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, false);
    this.topSoilTex = makeTex(this.topSoilMaterial, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, false);
    this.overlayTex = makeTex(this.overlayScalar, nx, ny, THREE.RedFormat, THREE.FloatType, false);
    this.bedrockTex = makeTex(this.bedrockDepthM, nx, ny, THREE.RedFormat, THREE.FloatType, false);

    if (this.barriers.length > 0) {
      rasterizeBarrierFaceMask(this.barriers, this.elevation, nx, ny, this.barrierMask);
      this.barrierMaskTex.needsUpdate = true;
    }
  }

  private disposeGridTextures(): void {
    this.elevationTex?.dispose(); this.elevationTex = null;
    this.flowTex?.dispose(); this.flowTex = null;
    this.depthMip1Tex?.dispose(); this.depthMip1Tex = null;
    this.depthMip2Tex?.dispose(); this.depthMip2Tex = null;
    this.channelMaskTex?.dispose(); this.channelMaskTex = null;
    this.barrierMaskTex?.dispose(); this.barrierMaskTex = null;
    this.landuseTex?.dispose(); this.landuseTex = null;
    this.topSoilTex?.dispose(); this.topSoilTex = null;
    this.overlayTex?.dispose(); this.overlayTex = null;
    this.bedrockTex?.dispose(); this.bedrockTex = null;
  }

  dispose(): void {
    this.disposeGridTextures();
    this.noiseTex?.dispose(); this.noiseTex = null;
    this.sedimentPaletteTex?.dispose(); this.sedimentPaletteTex = null;
    this.nx = 0; this.ny = 0; this.dx = 0;
    this.lastTerrainRevision = -1; this.lastLoadEpoch = -1; this.lastSimTimeSec = null;
    this.lastFrameRef = null; this.channelCaptured = false;
    this.hasOverlay = false; this.hasBedrock = false; this.shallowBedrock = false; this.overlayKind = null;
  }
}
