import { type OverlayScalarKind } from '../core/inspect/columnTypes';
import { type GridConfig, type SimStateArena } from '../core/state/arena';
import { desingularizeVelocity } from '../core/swe/hllFlux';
import {
  getEdgeCurtainDimensions,
  packEdgeCurtainRgba,
  packEdgeLayerDepths,
} from './edgeCurtainPacker';
import { type RenderFrameTransfer } from './protocolFrame';
import {
  appendOneShotTransferables,
  packTerrainOneShotBuffers,
  stripOneShotTerrainBuffers,
} from './terrainOneShotPacker';

export {
  getEdgeCurtainDimensions,
  packEdgeCurtainRgba,
  packEdgeLayerDepths,
  stripOneShotTerrainBuffers,
};

export const DOUBLE_BUFFER_SLOTS = 2 as const;

export interface RenderFrameSlot {
  readonly waterDepth: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly surfaceMoisture: Float32Array;
  readonly snowSwe: Float32Array;
  readonly edgeCurtainRgba: Uint8Array;
  hasSnow?: boolean;
}

export interface PackRenderFrameOptions {
  readonly loadEpoch?: number;
  readonly simTimeSec: number;
  readonly terrainRevision: number;
  readonly includeTerrain: boolean;
  readonly rainMmPerHr?: number;
  readonly airTempC?: number;
  readonly snowRefElevationM?: number;
  readonly channelMask?: Uint8Array | null;
  readonly scenarioId?: string;
  readonly overlayKind?: OverlayScalarKind;
  readonly overlayBuffer?: Float32Array | null;
  readonly fillOverlay?: (out: Float32Array) => void;
  readonly bedrockDepthM?: Float32Array;
}

export interface FramePoolStats {
  readonly loadEpoch: number;
  readonly availableCount: number;
  readonly inFlightCount: number;
  readonly totalAcquired: number;
  readonly totalReleased: number;
  readonly droppedStaleCount: number;
  readonly allocatedOverlayCount: number;
  readonly availableOverlayCount: number;
}

export function createRenderFrameSlot(config: GridConfig): RenderFrameSlot {
  const cellCount = config.nx * config.ny;
  const { cols, rows } = getEdgeCurtainDimensions(config);
  return {
    waterDepth: new Float32Array(cellCount),
    velX: new Float32Array(cellCount),
    velY: new Float32Array(cellCount),
    surfaceMoisture: new Float32Array(cellCount),
    snowSwe: new Float32Array(cellCount),
    edgeCurtainRgba: new Uint8Array(cols * rows * 4),
  };
}

function hasDetachedBuffers(slot: RenderFrameSlot): boolean {
  return (
    slot.waterDepth.buffer.byteLength === 0 ||
    slot.velX.buffer.byteLength === 0 ||
    slot.velY.buffer.byteLength === 0 ||
    slot.surfaceMoisture.buffer.byteLength === 0 ||
    slot.snowSwe.buffer.byteLength === 0 ||
    slot.edgeCurtainRgba.buffer.byteLength === 0
  );
}

function sharesAnyBuffer(a: RenderFrameSlot, b: RenderFrameSlot): boolean {
  return (
    a.waterDepth.buffer === b.waterDepth.buffer ||
    a.velX.buffer === b.velX.buffer ||
    a.velY.buffer === b.velY.buffer ||
    a.surfaceMoisture.buffer === b.surfaceMoisture.buffer ||
    a.snowSwe.buffer === b.snowSwe.buffer ||
    a.edgeCurtainRgba.buffer === b.edgeCurtainRgba.buffer
  );
}

/**
 * Double-buffered Transferable slot pool owned by the Worker.
 * Guarantees zero steady-state allocations, enforces backpressure, and rejects foreign load epochs.
 */
export class FrameBufferPool {
  readonly config: GridConfig;
  readonly loadEpoch: number;
  private readonly cellCount: number;
  private readonly curtainBytes: number;
  private readonly available: RenderFrameSlot[] = [];
  private readonly availableOverlays: Float32Array[] = [];
  private readonly maxOverlaySlots: number;
  private allocatedOverlayCount = 0;
  private inFlightCount = 0;
  private totalAcquired = 0;
  private totalReleased = 0;
  private droppedStaleCount = 0;

  constructor(config: GridConfig, slotCount: number = DOUBLE_BUFFER_SLOTS, loadEpoch = 0) {
    this.config = config;
    this.loadEpoch = loadEpoch;
    this.cellCount = config.nx * config.ny;
    this.maxOverlaySlots = slotCount;
    const { cols, rows } = getEdgeCurtainDimensions(config);
    this.curtainBytes = cols * rows * 4;
    for (let i = 0; i < slotCount; i++) {
      this.available.push(createRenderFrameSlot(config));
    }
  }

  /** Lazily acquires a pooled Float32Array[cellCount] for soilMoisture/subsurface overlayScalar ping-pong. */
  acquireOverlay(): Float32Array {
    const recycled = this.availableOverlays.pop();
    if (recycled) {
      if (recycled.buffer.byteLength === 0) {
        throw new Error('FrameBufferPool encountered a detached overlayScalar buffer still marked available.');
      }
      return recycled;
    }
    this.allocatedOverlayCount = Math.min(this.maxOverlaySlots + 1, this.allocatedOverlayCount + 1);
    return new Float32Array(this.cellCount);
  }

  acquire(): RenderFrameSlot | null {
    const slot = this.available.pop();
    if (!slot) return null;
    if (hasDetachedBuffers(slot)) {
      throw new Error('FrameBufferPool encountered a detached buffer still marked available.');
    }
    this.inFlightCount++;
    this.totalAcquired++;
    return slot;
  }

  /** Returns a ping-pong buffer from the Main Thread back into the Worker pool. */
  release(buffers: RenderFrameTransfer): boolean {
    if (hasDetachedBuffers(buffers)) {
      throw new RangeError('Cannot release detached RenderFrameTransfer buffers back into pool.');
    }
    const matchesEpoch = buffers.loadEpoch === this.loadEpoch;
    const matchesGrid =
      buffers.nx === this.config.nx &&
      buffers.ny === this.config.ny &&
      buffers.waterDepth.length === this.cellCount &&
      buffers.velX.length === this.cellCount &&
      buffers.velY.length === this.cellCount &&
      buffers.surfaceMoisture.length === this.cellCount &&
      buffers.snowSwe.length === this.cellCount &&
      buffers.edgeCurtainRgba.byteLength === this.curtainBytes;

    if (!matchesEpoch || !matchesGrid) {
      this.droppedStaleCount++;
      return false;
    }
    for (const existing of this.available) {
      if (sharesAnyBuffer(existing, buffers)) {
        throw new RangeError('Duplicate ArrayBuffer returned to FrameBufferPool.');
      }
    }

    if (buffers.overlayScalar !== undefined) {
      if (buffers.overlayScalar.buffer.byteLength === 0) {
        throw new RangeError('Cannot release detached overlayScalar buffer back into pool.');
      }
      if (buffers.overlayScalar.length === this.cellCount) {
        if (this.availableOverlays.some((b) => b.buffer === buffers.overlayScalar!.buffer)) {
          throw new RangeError('Duplicate overlayScalar ArrayBuffer returned to FrameBufferPool.');
        }
        if (this.availableOverlays.length < this.maxOverlaySlots) {
          this.availableOverlays.push(buffers.overlayScalar);
        }
      }
    }

    this.available.push({
      waterDepth: buffers.waterDepth,
      velX: buffers.velX,
      velY: buffers.velY,
      surfaceMoisture: buffers.surfaceMoisture,
      snowSwe: buffers.snowSwe,
      edgeCurtainRgba: buffers.edgeCurtainRgba,
      hasSnow: buffers.hasSnow ?? true,
    });
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    this.totalReleased++;
    return true;
  }

  getStats(): FramePoolStats {
    return {
      loadEpoch: this.loadEpoch,
      availableCount: this.available.length,
      inFlightCount: this.inFlightCount,
      totalAcquired: this.totalAcquired,
      totalReleased: this.totalReleased,
      droppedStaleCount: this.droppedStaleCount,
      allocatedOverlayCount: this.allocatedOverlayCount,
      availableOverlayCount: this.availableOverlays.length,
    };
  }
}

/** Zero-allocation steady-state frame packer writing into an owned ping-pong RenderFrameSlot. */
export function packRenderFrame(
  arena: SimStateArena,
  slot: RenderFrameSlot,
  options: PackRenderFrameOptions,
): RenderFrameTransfer {
  const { nx, ny, dx } = arena.config;
  const { cellCount, h, qx, qy, layerPorosity, layerTheta, snowSwe: arenaSnow } = arena;
  const { waterDepth, velX, velY, surfaceMoisture, snowSwe, edgeCurtainRgba } = slot;

  waterDepth.set(h);
  let arenaHasSnow = false;
  for (let i = 0; i < cellCount; i++) {
    if (arenaSnow[i]! > 0) { arenaHasSnow = true; break; }
  }
  if (arenaHasSnow) {
    snowSwe.set(arenaSnow);
    slot.hasSnow = true;
  } else if (slot.hasSnow !== false) {
    snowSwe.fill(0);
    slot.hasSnow = false;
  }
  for (let i = 0; i < cellCount; i++) {
    const hi = h[i]!;
    if (hi > 0) {
      velX[i] = desingularizeVelocity(hi, qx[i]!);
      velY[i] = desingularizeVelocity(hi, qy[i]!);
    } else {
      velX[i] = 0;
      velY[i] = 0;
    }
    const phi0 = layerPorosity[i]!;
    const sat0 = phi0 > 0 ? layerTheta[i]! / phi0 : 0;
    surfaceMoisture[i] = sat0 < 0 ? 0 : sat0 > 1 ? 1 : sat0;
  }

  packEdgeCurtainRgba(arena, edgeCurtainRgba);
  const { cols, rows } = getEdgeCurtainDimensions(arena.config);
  const oneShot = options.includeTerrain
    ? packTerrainOneShotBuffers(arena, cols, rows, options.channelMask, options.scenarioId)
    : undefined;
  let overlayScalar: Float32Array | undefined;
  if (options.overlayKind && options.overlayBuffer && options.fillOverlay) {
    options.fillOverlay(options.overlayBuffer);
    overlayScalar = options.overlayBuffer;
  }

  return {
    loadEpoch: options.loadEpoch ?? 0, simTimeSec: options.simTimeSec, terrainRevision: options.terrainRevision,
    nx, ny, dx, edgeCurtainCols: cols, edgeCurtainRows: rows,
    waterDepth, velX, velY, surfaceMoisture, snowSwe, hasSnow: arenaHasSnow, edgeCurtainRgba,
    ...(options.rainMmPerHr !== undefined ? { rainMmPerHr: options.rainMmPerHr } : {}),
    ...(options.airTempC !== undefined ? { airTempC: options.airTempC } : {}),
    ...(options.snowRefElevationM !== undefined ? { snowRefElevationM: options.snowRefElevationM } : {}),
    ...(oneShot ?? {}),
    ...(overlayScalar && options.overlayKind ? { overlayScalar, overlayKind: options.overlayKind } : {}),
    ...(options.bedrockDepthM ? { bedrockDepthM: options.bedrockDepthM } : {}),
  };
}

/** Collects reusable ping-pong ArrayBuffers (6 core + optional pooled overlayScalar) for Main -> Worker return. */
export function collectReusableTransferables(frame: RenderFrameTransfer): ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [
    frame.waterDepth.buffer as ArrayBuffer,
    frame.velX.buffer as ArrayBuffer,
    frame.velY.buffer as ArrayBuffer,
    frame.surfaceMoisture.buffer as ArrayBuffer,
    frame.snowSwe.buffer as ArrayBuffer,
    frame.edgeCurtainRgba.buffer as ArrayBuffer,
  ];
  if (frame.overlayScalar) buffers.push(frame.overlayScalar.buffer as ArrayBuffer);
  return Array.from(new Set<ArrayBuffer>(buffers));
}

/** Collects all unique ArrayBuffers to transfer from Worker -> Main Thread. */
export function collectFrameTransferables(frame: RenderFrameTransfer): ArrayBuffer[] {
  return appendOneShotTransferables(frame, collectReusableTransferables(frame));
}
