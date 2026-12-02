import { cellIndex, layerIndex, type GridConfig, type SimStateArena } from '../core/state/arena';
import { SOIL_MATERIALS } from '../core/state/soilProfiles';
import { desingularizeVelocity } from '../core/swe/hllFlux';
import { type RenderFrameTransfer } from './protocol';

export const DOUBLE_BUFFER_SLOTS = 2 as const;

export interface RenderFrameSlot {
  readonly waterDepth: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly surfaceMoisture: Float32Array;
  readonly edgeCurtainRgba: Uint8Array;
}

export interface PackRenderFrameOptions {
  readonly simTimeSec: number;
  readonly terrainRevision: number;
  readonly includeTerrain: boolean;
}

export interface FramePoolStats {
  readonly availableCount: number;
  readonly inFlightCount: number;
  readonly totalAcquired: number;
  readonly totalReleased: number;
  readonly droppedStaleCount: number;
}

export function getEdgeCurtainDimensions(config: GridConfig): { readonly cols: number; readonly rows: number } {
  return { cols: 2 * (config.nx + config.ny), rows: config.nLayers };
}

export function createRenderFrameSlot(config: GridConfig): RenderFrameSlot {
  const cellCount = config.nx * config.ny;
  const { cols, rows } = getEdgeCurtainDimensions(config);
  return {
    waterDepth: new Float32Array(cellCount),
    velX: new Float32Array(cellCount),
    velY: new Float32Array(cellCount),
    surfaceMoisture: new Float32Array(cellCount),
    edgeCurtainRgba: new Uint8Array(cols * rows * 4),
  };
}

function hasDetachedBuffers(slot: RenderFrameSlot): boolean {
  return (
    slot.waterDepth.buffer.byteLength === 0 ||
    slot.velX.buffer.byteLength === 0 ||
    slot.velY.buffer.byteLength === 0 ||
    slot.surfaceMoisture.buffer.byteLength === 0 ||
    slot.edgeCurtainRgba.buffer.byteLength === 0
  );
}

function sharesAnyBuffer(a: RenderFrameSlot, b: RenderFrameSlot): boolean {
  return (
    a.waterDepth.buffer === b.waterDepth.buffer ||
    a.velX.buffer === b.velX.buffer ||
    a.velY.buffer === b.velY.buffer ||
    a.surfaceMoisture.buffer === b.surfaceMoisture.buffer ||
    a.edgeCurtainRgba.buffer === b.edgeCurtainRgba.buffer
  );
}

/**
 * Double-buffered Transferable slot pool owned by the Worker.
 * Guarantees zero steady-state allocations and enforces backpressure when both slots are in-flight.
 */
export class FrameBufferPool {
  readonly config: GridConfig;
  private readonly cellCount: number;
  private readonly curtainBytes: number;
  private readonly available: RenderFrameSlot[] = [];
  private inFlightCount = 0;
  private totalAcquired = 0;
  private totalReleased = 0;
  private droppedStaleCount = 0;

  constructor(config: GridConfig, slotCount: number = DOUBLE_BUFFER_SLOTS) {
    this.config = config;
    this.cellCount = config.nx * config.ny;
    const { cols, rows } = getEdgeCurtainDimensions(config);
    this.curtainBytes = cols * rows * 4;
    for (let i = 0; i < slotCount; i++) {
      this.available.push(createRenderFrameSlot(config));
    }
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
    const matchesGrid =
      buffers.nx === this.config.nx &&
      buffers.ny === this.config.ny &&
      buffers.waterDepth.length === this.cellCount &&
      buffers.velX.length === this.cellCount &&
      buffers.velY.length === this.cellCount &&
      buffers.surfaceMoisture.length === this.cellCount &&
      buffers.edgeCurtainRgba.byteLength === this.curtainBytes;

    if (!matchesGrid) {
      this.droppedStaleCount++;
      return false;
    }
    for (const existing of this.available) {
      if (sharesAnyBuffer(existing, buffers)) {
        throw new RangeError('Duplicate ArrayBuffer returned to FrameBufferPool.');
      }
    }

    this.available.push({
      waterDepth: buffers.waterDepth,
      velX: buffers.velX,
      velY: buffers.velY,
      surfaceMoisture: buffers.surfaceMoisture,
      edgeCurtainRgba: buffers.edgeCurtainRgba,
    });
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    this.totalReleased++;
    return true;
  }

  getStats(): FramePoolStats {
    return {
      availableCount: this.available.length,
      inFlightCount: this.inFlightCount,
      totalAcquired: this.totalAcquired,
      totalReleased: this.totalReleased,
      droppedStaleCount: this.droppedStaleCount,
    };
  }
}

function writeEdgeColumn(arena: SimStateArena, out: Uint8Array, col: number, totalCols: number, cellIdx: number): void {
  const { nLayers } = arena.config;
  const { cellCount, layerMatId, layerPorosity, layerTheta } = arena;
  for (let l = 0; l < nLayers; l++) {
    const idx = layerIndex(cellCount, l, cellIdx);
    const mat = SOIL_MATERIALS[layerMatId[idx] ?? 0] ?? SOIL_MATERIALS[0]!;
    const phi = layerPorosity[idx] ?? 0;
    const sat = phi > 0 ? Math.max(0, Math.min(1, (layerTheta[idx] ?? 0) / phi)) : 0;

    // Darken soil RGB progressively with moisture and add subtle phreatic blue tint near saturation
    const darken = 1.0 - 0.45 * sat;
    const blueBoost = sat > 0.9 ? (sat - 0.9) * 10 * 36 : 0;
    const r = Math.min(255, Math.round(((mat.colorHex >> 16) & 0xff) * darken));
    const g = Math.min(255, Math.round(((mat.colorHex >> 8) & 0xff) * darken + blueBoost * 0.35));
    const b = Math.min(255, Math.round((mat.colorHex & 0xff) * darken + blueBoost));
    const a = Math.round(sat * 255);

    const pixelOffset = (l * totalCols + col) * 4;
    out[pixelOffset] = r; out[pixelOffset + 1] = g; out[pixelOffset + 2] = b; out[pixelOffset + 3] = a;
  }
}

/** Packs the 4-border geological cross-section skirt (N, E, S, W edges x nLayers) into RGBA bytes. */
export function packEdgeCurtainRgba(arena: SimStateArena, outRgba: Uint8Array): void {
  const { nx, ny } = arena.config;
  const totalCols = 2 * (nx + ny);
  let col = 0;
  for (let x = 0; x < nx; x++) writeEdgeColumn(arena, outRgba, col++, totalCols, cellIndex(nx, x, 0));
  for (let y = 0; y < ny; y++) writeEdgeColumn(arena, outRgba, col++, totalCols, cellIndex(nx, nx - 1, y));
  for (let x = 0; x < nx; x++) writeEdgeColumn(arena, outRgba, col++, totalCols, cellIndex(nx, x, ny - 1));
  for (let y = 0; y < ny; y++) writeEdgeColumn(arena, outRgba, col++, totalCols, cellIndex(nx, 0, y));
}

/** Zero-allocation steady-state frame packer writing into an owned ping-pong RenderFrameSlot. */
export function packRenderFrame(
  arena: SimStateArena,
  slot: RenderFrameSlot,
  options: PackRenderFrameOptions,
): RenderFrameTransfer {
  const { nx, ny, dx } = arena.config;
  const { cellCount, h, qx, qy, layerPorosity, layerTheta } = arena;
  const { waterDepth, velX, velY, surfaceMoisture, edgeCurtainRgba } = slot;

  waterDepth.set(h);
  for (let i = 0; i < cellCount; i++) {
    const hi = h[i]!;
    if (hi > 0) {
      velX[i] = desingularizeVelocity(hi, qx[i]!);
      velY[i] = desingularizeVelocity(hi, qy[i]!);
    } else {
      velX[i] = 0; velY[i] = 0;
    }
    const phi0 = layerPorosity[i]!;
    const sat0 = phi0 > 0 ? layerTheta[i]! / phi0 : 0;
    surfaceMoisture[i] = sat0 < 0 ? 0 : sat0 > 1 ? 1 : sat0;
  }

  packEdgeCurtainRgba(arena, edgeCurtainRgba);
  const { cols, rows } = getEdgeCurtainDimensions(arena.config);
  return {
    simTimeSec: options.simTimeSec, terrainRevision: options.terrainRevision,
    nx, ny, dx, edgeCurtainCols: cols, edgeCurtainRows: rows,
    waterDepth, velX, velY, surfaceMoisture, edgeCurtainRgba,
    ...(options.includeTerrain
      ? { elevation: new Float32Array(arena.z), landuse: new Uint8Array(arena.landuseId) }
      : {}),
  };
}

/** Collects only the 5 reusable ping-pong ArrayBuffers for Main Thread -> Worker return. */
export function collectReusableTransferables(frame: RenderFrameTransfer): ArrayBuffer[] {
  return Array.from(new Set<ArrayBuffer>([
    frame.waterDepth.buffer as ArrayBuffer,
    frame.velX.buffer as ArrayBuffer,
    frame.velY.buffer as ArrayBuffer,
    frame.surfaceMoisture.buffer as ArrayBuffer,
    frame.edgeCurtainRgba.buffer as ArrayBuffer,
  ]));
}

/** Collects all unique ArrayBuffers to transfer from Worker -> Main Thread. */
export function collectFrameTransferables(frame: RenderFrameTransfer): ArrayBuffer[] {
  const list = collectReusableTransferables(frame);
  if (frame.elevation && !list.includes(frame.elevation.buffer as ArrayBuffer)) list.push(frame.elevation.buffer as ArrayBuffer);
  if (frame.landuse && !list.includes(frame.landuse.buffer as ArrayBuffer)) list.push(frame.landuse.buffer as ArrayBuffer);
  return list;
}

/** Strips optional one-shot elevation/landuse fields before returning a reusable slot to the Worker. */
export function stripOneShotTerrainBuffers(frame: RenderFrameTransfer): RenderFrameTransfer {
  return {
    simTimeSec: frame.simTimeSec, terrainRevision: frame.terrainRevision,
    nx: frame.nx, ny: frame.ny, dx: frame.dx,
    edgeCurtainCols: frame.edgeCurtainCols, edgeCurtainRows: frame.edgeCurtainRows,
    waterDepth: frame.waterDepth, velX: frame.velX, velY: frame.velY,
    surfaceMoisture: frame.surfaceMoisture, edgeCurtainRgba: frame.edgeCurtainRgba,
  };
}
