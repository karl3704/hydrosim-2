import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { encodeFloat32Base64, encodeFloat32Rle, encodeUint8Rle } from '../io/rasterEncoding';
import { type ScenarioBarrierEntry, type ScenarioRastersV1 } from '../io/scenarioTypes';

export interface PresetGridOverride {
  readonly nx?: number;
  readonly ny?: number;
  readonly dx?: number;
}

/** Deterministic smooth value micro-relief in [-1, 1] with zero RNG state. */
export function deterministicRelief(u: number, v: number, seed = 0): number {
  const s = seed * 1.7320508;
  const a = Math.sin((u * 9.4 + s) * Math.PI) * Math.cos((v * 7.2 - s * 0.5) * Math.PI);
  const b = Math.sin(((u * 17.3 + v * 13.1) + s * 1.3) * Math.PI);
  const c = Math.cos(((u * 29.0 - v * 23.5) - s * 0.7) * Math.PI);
  return 0.55 * a + 0.3 * b + 0.15 * c;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function gaussian(dist: number, halfWidth: number): number {
  const r = dist / halfWidth;
  return Math.exp(-r * r);
}

export function clampCoord(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

export interface RawRasterFields {
  readonly z: Float32Array;
  readonly initialDepth?: Float32Array;
  readonly landuse: Uint8Array;
  readonly vegType: Uint8Array;
  readonly vegAge: Float32Array;
  readonly soilProfileIdx?: Uint8Array;
  readonly barriersX?: readonly ScenarioBarrierEntry[];
  readonly barriersY?: readonly ScenarioBarrierEntry[];
}

export function packScenarioRasters(fields: RawRasterFields): ScenarioRastersV1 {
  return {
    elevationB64: encodeFloat32Base64(fields.z),
    ...(fields.initialDepth ? { initialDepthB64: encodeFloat32Base64(fields.initialDepth) } : {}),
    landuseRle: encodeUint8Rle(fields.landuse),
    vegTypeRle: encodeUint8Rle(fields.vegType),
    vegAgeRle: encodeFloat32Rle(fields.vegAge),
    ...(fields.soilProfileIdx ? { soilProfileIndexRle: encodeUint8Rle(fields.soilProfileIdx) } : {}),
    ...(fields.barriersX && fields.barriersX.length > 0 ? { barriersX: fields.barriersX } : {}),
    ...(fields.barriersY && fields.barriersY.length > 0 ? { barriersY: fields.barriersY } : {}),
  };
}

export function withUniformSaturation(
  layers: readonly SoilLayerTemplate[],
  sat: number,
): SoilLayerTemplate[] {
  return layers.map((l) => ({ ...l, initialSaturation: sat }));
}
