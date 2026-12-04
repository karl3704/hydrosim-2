import { type SimStateArena } from '../core/state/arena';
import { packChannelMask } from './channelMaskPacker';
import { packEdgeLayerDepths } from './edgeCurtainPacker';
import { type RenderFrameTransfer } from './protocolFrame';

/** One-shot terrain/soil buffers packed ONLY when terrainRevision increments. */
export interface TerrainOneShotBuffers {
  readonly elevation: Float32Array;
  readonly landuse: Uint8Array;
  readonly topSoilMaterial: Uint8Array;
  readonly channelMask: Uint8Array;
  readonly edgeLayerDepthM: Float32Array;
}

/** Landuse sentinel for cells outside a free map shape (renderer discards them; Session 25.1). */
export const OUTSIDE_MAP_LANDUSE = 255;

function packLanduseWithDomain(arena: SimStateArena): Uint8Array {
  const out = new Uint8Array(arena.landuseId);
  const mask = arena.domain.state?.mask;
  if (mask) for (let i = 0; i < out.length; i++) if (mask[i] === 0) out[i] = OUTSIDE_MAP_LANDUSE;
  return out;
}

/** Packs one-shot elevation, landuse, topsoil material ID, river channel mask, and edge stratigraphy depths. */
export function packTerrainOneShotBuffers(
  arena: SimStateArena,
  edgeCols: number,
  edgeRows: number,
  persistedChannelMask?: Uint8Array | null,
  scenarioId?: string,
): TerrainOneShotBuffers {
  const edgeLayerDepthM = new Float32Array(edgeCols * edgeRows);
  packEdgeLayerDepths(arena, edgeLayerDepthM);
  return {
    elevation: new Float32Array(arena.z),
    landuse: packLanduseWithDomain(arena),
    topSoilMaterial: new Uint8Array(arena.layerMatId.subarray(0, arena.cellCount)),
    channelMask: packChannelMask(arena, persistedChannelMask, scenarioId),
    edgeLayerDepthM,
  };
}

/** Appends any present one-shot terrain ArrayBuffers to a Worker -> Main Thread transfer list. */
export function appendOneShotTransferables(
  frame: RenderFrameTransfer,
  target: ArrayBuffer[],
): ArrayBuffer[] {
  const pushUnique = (buf: ArrayBuffer | undefined): void => {
    if (buf && !target.includes(buf)) target.push(buf);
  };
  pushUnique(frame.elevation?.buffer as ArrayBuffer | undefined);
  pushUnique(frame.landuse?.buffer as ArrayBuffer | undefined);
  pushUnique(frame.topSoilMaterial?.buffer as ArrayBuffer | undefined);
  pushUnique(frame.channelMask?.buffer as ArrayBuffer | undefined);
  pushUnique(frame.edgeLayerDepthM?.buffer as ArrayBuffer | undefined);
  pushUnique(frame.bedrockDepthM?.buffer as ArrayBuffer | undefined);
  return target;
}

/** Strips optional one-shot terrain/stratigraphy/bedrock fields while keeping pooled overlayScalar for ping-pong return. */
export function stripOneShotTerrainBuffers(frame: RenderFrameTransfer): RenderFrameTransfer {
  return {
    loadEpoch: frame.loadEpoch,
    simTimeSec: frame.simTimeSec,
    terrainRevision: frame.terrainRevision,
    nx: frame.nx,
    ny: frame.ny,
    dx: frame.dx,
    edgeCurtainCols: frame.edgeCurtainCols,
    edgeCurtainRows: frame.edgeCurtainRows,
    waterDepth: frame.waterDepth,
    velX: frame.velX,
    velY: frame.velY,
    surfaceMoisture: frame.surfaceMoisture,
    snowSwe: frame.snowSwe,
    hasSnow: frame.hasSnow,
    edgeCurtainRgba: frame.edgeCurtainRgba,
    ...(frame.overlayScalar ? { overlayScalar: frame.overlayScalar } : {}),
  };
}
