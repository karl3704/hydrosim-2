import { type MapLayerMode } from '../core/inspect/columnTypes';
import { WATER_DRY_THRESHOLD_M } from './waterMath';

export type { MapLayerMode };

export const MAP_LAYER_MODES: readonly MapLayerMode[] = Object.freeze([
  'realistic',
  'waterways',
  'soilMoisture',
  'subsurface',
]);

export type WaterwayStageId = 'slopeRunoff' | 'pondedRain' | 'overbankFlood' | 'riverChannel';
export type WaterwayPatternId = 'streaks' | 'dots' | 'solid' | 'channelOutline';

export interface WaterwayStageSpec {
  readonly id: WaterwayStageId;
  readonly hex: string;
  readonly rgb: readonly [number, number, number];
  readonly pattern: WaterwayPatternId;
}

export interface RampStageSpec {
  readonly id: string;
  readonly hex: string;
  readonly rgb: readonly [number, number, number];
}

/** Validated neutral warm-paper hillshade base for analytical map layers (Review #7 §4.1). */
export const WATERWAYS_HILLSHADE_HEX = '#efece6';
export const WATERWAYS_HILLSHADE_RGB: readonly [number, number, number] = Object.freeze([0.937, 0.925, 0.902]);

export const WATERWAYS_OVERBANK_DEPTH_M = 0.05;
export const WATERWAYS_POND_MIN_DEPTH_M = 0.005;
export const WATERWAYS_POND_MAX_SPEED_MS = 0.05;

/** Colorblind-safe, monotonically ordered single-hue Waterways palette (Review #7 §4.1). */
export const WATERWAYS_STAGES: readonly WaterwayStageSpec[] = Object.freeze([
  { id: 'slopeRunoff', hex: '#74a9dd', rgb: [0.455, 0.663, 0.867], pattern: 'streaks' },
  { id: 'pondedRain', hex: '#4a8fd6', rgb: [0.290, 0.561, 0.839], pattern: 'dots' },
  { id: 'overbankFlood', hex: '#2766b8', rgb: [0.153, 0.400, 0.722], pattern: 'solid' },
  { id: 'riverChannel', hex: '#16427a', rgb: [0.086, 0.259, 0.478], pattern: 'channelOutline' },
]);

/** Validated 5-step single-hue Soil Moisture root-zone saturation ramp (0..100 %, Review #7 §4.1). */
export const SOIL_MOISTURE_STAGES: readonly RampStageSpec[] = Object.freeze([
  { id: 's0', hex: '#7eb0df', rgb: [0.494, 0.690, 0.875] },
  { id: 's1', hex: '#5c93cb', rgb: [0.361, 0.576, 0.796] },
  { id: 's2', hex: '#3c75b3', rgb: [0.235, 0.459, 0.702] },
  { id: 's3', hex: '#245791', rgb: [0.141, 0.341, 0.569] },
  { id: 's4', hex: '#123a6b', rgb: [0.071, 0.227, 0.420] },
]);

/** Validated single-hue Subsurface groundwater-depth ramp (shallow = dark, deep = light, Review #7 §4.1). */
export const SUBSURFACE_GW_STAGES: readonly RampStageSpec[] = Object.freeze([
  { id: 'g0', hex: '#0c4a44', rgb: [0.047, 0.290, 0.267] },
  { id: 'g1', hex: '#20655e', rgb: [0.125, 0.396, 0.369] },
  { id: 'g2', hex: '#488d85', rgb: [0.282, 0.553, 0.522] },
  { id: 'g3', hex: '#7fb3ac', rgb: [0.498, 0.702, 0.675] },
]);

/** Maximum groundwater depth [m] mapped to the light end of the subsurface ramp. */
export const SUBSURFACE_MAX_DEPTH_M = 4.0;

/** Encodes MapLayerMode into shader uniform float (0=realistic, 1=waterways, 2=soilMoisture, 3=subsurface). */
export function mapLayerModeToUniform(mode: MapLayerMode): number {
  if (mode === 'waterways') return 1.0;
  if (mode === 'soilMoisture') return 2.0;
  if (mode === 'subsurface') return 3.0;
  return 0.0;
}

/** CPU mirror of the 4-stage Waterways water classifier (Review #7 §2.4 & §4.1). */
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

/** CPU mirror of the 5-step Soil Moisture color ramp matching overlayChunk.glsl.ts. */
export function sampleSoilMoistureColor(saturation01: number): readonly [number, number, number] {
  const s = Number.isFinite(saturation01) ? Math.max(0, Math.min(1, saturation01)) : 0;
  const idx = Math.min(4, Math.floor(s * 5));
  return SOIL_MOISTURE_STAGES[idx]!.rgb;
}

/** CPU mirror of the Subsurface groundwater-depth color ramp (depthM < 0 -> neutral hillshade). */
export function sampleSubsurfaceGwColor(depthM: number): readonly [number, number, number] {
  if (!Number.isFinite(depthM) || depthM < 0) return WATERWAYS_HILLSHADE_RGB;
  const t = Math.max(0, Math.min(1, depthM / SUBSURFACE_MAX_DEPTH_M));
  const idx = Math.min(3, Math.floor(t * 4));
  return SUBSURFACE_GW_STAGES[idx]!.rgb;
}
