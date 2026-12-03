import { type ColumnRect, type OverlayScalarKind } from '../core/inspect/columnTypes';

/** Quality tier identifier matching Raspberry Pi 5, standard laptops, and high-RAM desktops. */
export type QualityPresetId = 'pi5' | 'balanced' | 'high';

export interface QualityPresetConfig {
  readonly id: QualityPresetId;
  readonly maxPixelRatio: number;
  readonly antialias: boolean;
  readonly shadowsEnabled: boolean;
  readonly shadowMapSize: number;
  /** Distance multipliers (relative to chunk world span) for LOD0->LOD1 and LOD1->LOD2 transitions. */
  readonly lodDistanceMultipliers: readonly [number, number];
  /** Procedural terrain micro-noise amplitude [0..1]. */
  readonly detailNoiseStrength: number;
  /** Upper instance budget hint for downstream vegetation/building layers. */
  readonly maxInstancedTrees: number;
  /** Enables Fresnel water reflections in the water shader layer. */
  readonly waterReflections: boolean;
}

export const QUALITY_PRESETS: Readonly<Record<QualityPresetId, QualityPresetConfig>> = Object.freeze({
  pi5: Object.freeze({
    id: 'pi5',
    maxPixelRatio: 1.0,
    antialias: false,
    shadowsEnabled: false,
    shadowMapSize: 0,
    lodDistanceMultipliers: [1.35, 2.7] as const,
    detailNoiseStrength: 0.45,
    maxInstancedTrees: 400,
    waterReflections: false,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    maxPixelRatio: 1.5,
    antialias: true,
    shadowsEnabled: false,
    shadowMapSize: 1024,
    lodDistanceMultipliers: [2.1, 4.2] as const,
    detailNoiseStrength: 0.8,
    maxInstancedTrees: 1500,
    waterReflections: true,
  }),
  high: Object.freeze({
    id: 'high',
    maxPixelRatio: 2.0,
    antialias: true,
    shadowsEnabled: true,
    shadowMapSize: 2048,
    lodDistanceMultipliers: [3.2, 6.4] as const,
    detailNoiseStrength: 1.0,
    maxInstancedTrees: 4000,
    waterReflections: true,
  }),
});

export function getQualityPreset(id: QualityPresetId): QualityPresetConfig {
  return QUALITY_PRESETS[id];
}

/**
 * Structural render-frame contract matching src/worker/protocol.ts RenderFrameTransfer.
 * Declared locally so src/renderer stays decoupled from src/worker (enforced by check:boundaries).
 */
export interface RenderFrameTransfer {
  readonly loadEpoch: number;
  readonly simTimeSec: number;
  readonly terrainRevision: number;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly edgeCurtainCols: number;
  readonly edgeCurtainRows: number;
  readonly waterDepth: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly surfaceMoisture: Float32Array;
  readonly snowSwe: Float32Array;
  readonly edgeCurtainRgba: Uint8Array;
  readonly rainMmPerHr?: number;
  readonly airTempC?: number;
  readonly snowRefElevationM?: number;
  readonly elevation?: Float32Array;
  readonly landuse?: Uint8Array;
  readonly topSoilMaterial?: Uint8Array;
  readonly channelMask?: Uint8Array;
  readonly edgeLayerDepthM?: Float32Array;
  readonly overlayScalar?: Float32Array;
  readonly overlayKind?: OverlayScalarKind;
  readonly bedrockDepthM?: Float32Array;
}

/** Zero-Worker-message surface sample read directly from main-thread renderer buffers for HoverProbe. */
export interface SurfaceProbeSample {
  readonly cellX: number;
  readonly cellY: number;
  readonly elevationM: number;
  readonly waterDepthM: number;
  readonly velXMs: number;
  readonly velYMs: number;
  readonly speedMs: number;
  readonly surfaceMoisture: number;
  readonly channelMask: number;
  readonly landuseId: number;
  readonly topSoilMaterialId: number;
  readonly overlayScalar: number | null;
  readonly bedrockDepthM: number | null;
}

/** Extensibility hook for downstream renderer layers (water surface, geology curtain, instanced assets). */
export interface RendererLayerPlugin {
  readonly id: string;
  applyFrame(frame: RenderFrameTransfer): void;
  setQualityPreset?(preset: QualityPresetConfig): void;
  update?(cameraPosition: readonly [number, number, number]): void;
  dispose(): void;
}

/** Main UI <-> 3D WebGL2 renderer contract (docs/contracts.md section 5). */
export interface RendererBridge {
  mount(canvas: HTMLCanvasElement): void;
  resize(width: number, height: number): void;
  /**
   * Ingests a new transferred simulation frame and returns the previously held frame
   * for Main-Thread -> Worker Transferable ping-pong recycling (or null on first frame).
   */
  applyFrame(frame: RenderFrameTransfer): RenderFrameTransfer | null;
  setQualityPreset(preset: QualityPresetId): void;
  /** Projects Normalized Device Coordinates ([-1, 1]) onto the terrain and returns [cx, cy] or null. */
  raycastCell(ndcX: number, ndcY: number): [number, number] | null;
  /** Highlights an inspected single cell or rectangular area on the 3D terrain surface. */
  setSelectionRect?(rect: ColumnRect | null): void;
  /** Samples live surface flow & moisture at grid cell (x, y) without Worker round-trips. */
  sampleSurface?(x: number, y: number): SurfaceProbeSample | null;
  /** Returns true when at least one cell in the active subsurface bedrock field has depth < 1 m. */
  hasShallowBedrock?(): boolean;
  dispose(): void;
}
