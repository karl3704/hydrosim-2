import { WATER_DRY_THRESHOLD_M } from './waterMath';

/** Active visual map layer mode (extensible in Session 21.3 with soilMoisture & subsurface). */
export type MapLayerMode = 'realistic' | 'waterways';

export const MAP_LAYER_MODES: readonly MapLayerMode[] = Object.freeze(['realistic', 'waterways']);

export type WaterwayStageId = 'slopeRunoff' | 'pondedRain' | 'overbankFlood' | 'riverChannel';

export type WaterwayPatternId = 'streaks' | 'dots' | 'solid' | 'channelOutline';

export interface WaterwayStageSpec {
  readonly id: WaterwayStageId;
  readonly hex: string;
  readonly rgb: readonly [number, number, number];
  readonly pattern: WaterwayPatternId;
}

/** Validated neutral warm-paper hillshade base for analytical map layers (Review #7 §4.1). */
export const WATERWAYS_HILLSHADE_HEX = '#efece6';
export const WATERWAYS_HILLSHADE_RGB: readonly [number, number, number] = Object.freeze([0.937, 0.925, 0.902]);

/** Threshold separating shallow ponded rain / slope runoff from overbank flooding (5 cm). */
export const WATERWAYS_OVERBANK_DEPTH_M = 0.05;
/** Threshold separating thin overland film/runoff from ponded rain (5 mm). */
export const WATERWAYS_POND_MIN_DEPTH_M = 0.005;
/** Velocity ceiling below which 5 mm–5 cm off-channel water is classified as stagnant ponded rain. */
export const WATERWAYS_POND_MAX_SPEED_MS = 0.05;

/**
 * Colorblind-safe, monotonically ordered single-hue Waterways palette (Review #7 §4.1).
 * Each stage pairs a distinct lightness step with a dedicated texture pattern
 * (streaks, dots, solid fill, channel outline) so identity never relies on color alone.
 */
export const WATERWAYS_STAGES: readonly WaterwayStageSpec[] = Object.freeze([
  { id: 'slopeRunoff', hex: '#74a9dd', rgb: [0.455, 0.663, 0.867], pattern: 'streaks' },
  { id: 'pondedRain', hex: '#4a8fd6', rgb: [0.290, 0.561, 0.839], pattern: 'dots' },
  { id: 'overbankFlood', hex: '#2766b8', rgb: [0.153, 0.400, 0.722], pattern: 'solid' },
  { id: 'riverChannel', hex: '#16427a', rgb: [0.086, 0.259, 0.478], pattern: 'channelOutline' },
]);

/** Encodes MapLayerMode into the shader uniform float (0 = realistic, 1 = waterways). */
export function mapLayerModeToUniform(mode: MapLayerMode): number {
  return mode === 'waterways' ? 1.0 : 0.0;
}

/**
 * CPU mirror of the 4-stage Waterways water classifier (Review #7 §2.4 & §4.1):
 * 1. River Channel: inside initial channel mask (h0 > 5 cm)
 * 2. Overbank Flood: outside channel and h >= 5 cm
 * 3. Ponded Rain: outside channel, 5 mm <= h < 5 cm, slow/stagnant v < 5 cm/s
 * 4. Slope Runoff: outside channel, thin/moving overland flow (0.1 mm .. 5 cm)
 */
export function classifyWaterwayStage(
  depthM: number,
  speedMs: number,
  channelMask: number,
): WaterwayStageId | null {
  if (!Number.isFinite(depthM) || depthM <= WATER_DRY_THRESHOLD_M) return null;
  if (channelMask >= 0.5) return 'riverChannel';
  if (depthM >= WATERWAYS_OVERBANK_DEPTH_M) return 'overbankFlood';
  const speed = Number.isFinite(speedMs) && speedMs > 0 ? speedMs : 0;
  if (depthM >= WATERWAYS_POND_MIN_DEPTH_M && speed < WATERWAYS_POND_MAX_SPEED_MS) {
    return 'pondedRain';
  }
  return 'slopeRunoff';
}

export function getWaterwayStageSpec(stage: WaterwayStageId): WaterwayStageSpec {
  return WATERWAYS_STAGES.find((s) => s.id === stage) ?? WATERWAYS_STAGES[0]!;
}
