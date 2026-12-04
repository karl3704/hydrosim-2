import { type BoundarySpec } from '../core/engine/computeBackend';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import {
  NO_BARRIER,
  barrierXIndex,
  barrierYIndex,
  layerIndex,
  type SimStateArena,
} from '../core/state/arena';
import {
  SOIL_MATERIALS,
  type SoilLayerTemplate,
  type SoilMaterialId,
} from '../core/state/soilProfiles';
import { isDomainEdgeFace } from '../core/state/domainMask';
import { type Season } from '../core/state/vegetationSpecs';
import { encodeFloat32Base64, encodeFloat32Rle, encodeUint8Rle } from './rasterEncoding';
import { extractScenarioDomain } from './scenarioDomain';
import {
  SCENARIO_SCHEMA_VERSION,
  type LocalizedText,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
  type ScenarioProvenance,
  type ScenarioV2Data,
  type ScenarioWaterTableInit,
} from './scenarioTypes';

export interface ScenarioExtractMetadata {
  readonly id: string;
  readonly name: LocalizedText;
  readonly description: LocalizedText;
  readonly season: Season;
  readonly boundaries: readonly BoundarySpec[];
  readonly gauges: readonly GaugeStationSpec[];
  readonly hyetograph: StormHyetograph;
  readonly waterTableInit: ScenarioWaterTableInit;
  readonly v2Data?: ScenarioV2Data;
  readonly provenance?: ScenarioProvenance;
}

function extractSoilColumns(arena: SimStateArena): {
  soilTemplates: SoilLayerTemplate[];
  soilProfiles: SoilLayerTemplate[][] | undefined;
  soilProfileIndexRle: number[] | undefined;
} {
  const { cellCount } = arena;
  const { nLayers } = arena.config;
  const sigToIdx = new Map<string, number>();
  const profiles: SoilLayerTemplate[][] = [];
  const satSums: Float64Array[] = [];
  const counts: number[] = [];
  const cellProfile = new Uint8Array(cellCount);
  // Outside cells (sealed, empty soil) are not real columns: they reuse the default template (Session 25.1).
  const dm = arena.domain.state?.mask ?? null;

  for (let i = 0; i < cellCount; i++) {
    if (dm !== null && dm[i] === 0) continue;
    let sig = '';
    for (let l = 0; l < nLayers; l++) {
      const idx = layerIndex(cellCount, l, i);
      sig += `${arena.layerMatId[idx]}:${arena.layerDz[idx]}:${arena.layerPorosity[idx]}:${arena.layerKs[idx]}|`;
    }
    let pIdx = sigToIdx.get(sig);
    if (pIdx === undefined) {
      pIdx = profiles.length;
      if (pIdx > 255) {
        throw new RangeError('Cannot extract more than 256 distinct soil columns into ScenarioFileV1.');
      }
      sigToIdx.set(sig, pIdx);
      const col: SoilLayerTemplate[] = [];
      for (let l = 0; l < nLayers; l++) {
        const idx = layerIndex(cellCount, l, i);
        col.push({
          materialId: arena.layerMatId[idx]! as SoilMaterialId,
          thicknessM: arena.layerDz[idx]!,
          porosity: arena.layerPorosity[idx]!,
          ks: arena.layerKs[idx]!,
        });
      }
      profiles.push(col);
      satSums.push(new Float64Array(nLayers));
      counts.push(0);
    }
    const sums = satSums[pIdx]!;
    for (let l = 0; l < nLayers; l++) {
      const idx = layerIndex(cellCount, l, i);
      const mat = SOIL_MATERIALS[arena.layerMatId[idx]!]!;
      const phi = arena.layerPorosity[idx]!;
      const res = Math.min(mat.residualTheta, phi);
      const sat = phi > res ? Math.max(0, Math.min(1, (arena.layerTheta[idx]! - res) / (phi - res))) : 0;
      sums[l] = (sums[l] ?? 0) + sat;
    }
    counts[pIdx] = (counts[pIdx] ?? 0) + 1;
    cellProfile[i] = pIdx;
  }

  for (let p = 0; p < profiles.length; p++) {
    const cnt = counts[p] ?? 1;
    const sums = satSums[p]!;
    profiles[p] = profiles[p]!.map((layer, l) => ({
      ...layer,
      initialSaturation: Math.round((sums[l]! / cnt) * 1e6) / 1e6,
    }));
  }

  let bestIdx = 0;
  for (let p = 1; p < counts.length; p++) {
    if (counts[p]! > counts[bestIdx]!) bestIdx = p;
  }
  if (bestIdx !== 0) {
    const tmp = profiles[0]!;
    profiles[0] = profiles[bestIdx]!;
    profiles[bestIdx] = tmp;
    for (let i = 0; i < cellCount; i++) {
      if (cellProfile[i] === bestIdx) cellProfile[i] = 0;
      else if (cellProfile[i] === 0) cellProfile[i] = bestIdx;
    }
  }
  if (dm !== null) for (let i = 0; i < cellCount; i++) if (dm[i] === 0) cellProfile[i] = 0;

  const soilTemplates = profiles[0]!;
  if (profiles.length === 1) {
    return { soilTemplates, soilProfiles: undefined, soilProfileIndexRle: undefined };
  }
  return {
    soilTemplates,
    soilProfiles: profiles.slice(1),
    soilProfileIndexRle: encodeUint8Rle(cellProfile),
  };
}

/** Captures a live SimStateArena back into a portable ScenarioFileV1 JSON payload. */
export function extractScenarioFromArena(
  arena: SimStateArena,
  meta: ScenarioExtractMetadata,
): ScenarioFileV1 {
  const { nx, ny } = arena.config;
  const soil = extractSoilColumns(arena);
  const barriersX: ScenarioBarrierEntry[] = [];
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x <= nx; x++) {
      const crest = arena.barrierX[barrierXIndex(nx, x, y)]!;
      if (crest > NO_BARRIER && !isDomainEdgeFace(arena, 'x', x, y)) barriersX.push({ x, y, crestM: crest });
    }
  }
  const barriersY: ScenarioBarrierEntry[] = [];
  for (let y = 0; y <= ny; y++) {
    for (let x = 0; x < nx; x++) {
      const crest = arena.barrierY[barrierYIndex(nx, x, y)]!;
      if (crest > NO_BARRIER && !isDomainEdgeFace(arena, 'y', x, y)) barriersY.push({ x, y, crestM: crest });
    }
  }
  const domain = extractScenarioDomain(arena);
  let hasInitialDepth = false;
  for (let i = 0; i < arena.cellCount; i++) {
    if (arena.h[i]! > 0) {
      hasInitialDepth = true;
      break;
    }
  }
  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: meta.id,
    name: meta.name,
    description: meta.description,
    grid: { ...arena.config },
    season: meta.season,
    soilTemplates: soil.soilTemplates,
    ...(soil.soilProfiles ? { soilProfiles: soil.soilProfiles } : {}),
    rasters: {
      elevationB64: encodeFloat32Base64(arena.z),
      landuseRle: encodeUint8Rle(arena.landuseId),
      vegTypeRle: encodeUint8Rle(arena.vegType),
      vegAgeRle: encodeFloat32Rle(arena.vegAge),
      ...(soil.soilProfileIndexRle ? { soilProfileIndexRle: soil.soilProfileIndexRle } : {}),
      ...(hasInitialDepth ? { initialDepthB64: encodeFloat32Base64(arena.h) } : {}),
      ...(barriersX.length > 0 ? { barriersX } : {}),
      ...(barriersY.length > 0 ? { barriersY } : {}),
    },
    boundaries: meta.boundaries,
    gauges: meta.gauges,
    hyetograph: meta.hyetograph,
    waterTableInit: meta.waterTableInit,
    ...(meta.v2Data ? { v2Data: meta.v2Data } : {}),
    ...(meta.provenance ? { provenance: meta.provenance } : {}),
    ...(domain ? { domain } : {}),
  };
}
