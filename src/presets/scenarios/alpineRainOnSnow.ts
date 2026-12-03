import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import { SOIL_MATERIAL_IDS, type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { SCENARIO_SCHEMA_VERSION, type ScenarioFileV1 } from '../../io/scenarioTypes';
import {
  clampCoord,
  deterministicRelief,
  packScenarioRasters,
  smoothstep,
  type PresetGridOverride,
} from '../proceduralHelpers';
import { buildAlpineHamlet, hamletPadGrade, smoothValleyElevation, valleyCenterV } from './alpineTerrain';

const ALPINE_VALLEY_REF_ELEV_M = 1220;

// Wet spring alpine till & bedrock beneath snowpack (high antecedent moisture -> realistic RoS runoff).
const ALPINE_SCREE_SOIL: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.15, initialSaturation: 0.85 },
  { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.25, initialSaturation: 0.88 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 0.6, initialSaturation: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0, initialSaturation: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

const ALPINE_MEADOW_SOIL: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.22, initialSaturation: 0.88 },
  { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.4, initialSaturation: 0.9 },
  { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.7, initialSaturation: 0.85 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.2, initialSaturation: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

const ALPINE_TORRENT_BED: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.35, initialSaturation: 0.92 },
  { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.6, initialSaturation: 0.9 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0, initialSaturation: 0.85 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.2, initialSaturation: 0.85 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

/**
 * Alpine Rain-on-Snow (v2) preset.
 * High-relief alpine catchment (1220–1560 m) with valley reference elevation (1220 m),
 * 140 mm SWE snowpack, flat alluvial hamlet terraces, zero startup river surge, and
 * a warm Föhn Rain-on-Snow surge that strongly amplifies peak discharge & volume (P1-7).
 */
export function buildAlpineRainOnSnowScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
  const grid = createGridConfig({
    nx: override.nx ?? 256,
    ny: override.ny ?? 256,
    dx: override.dx ?? 2,
    nLayers: 6,
  });
  const { nx, ny, dx } = grid;
  const cellCount = nx * ny;
  const z = new Float32Array(cellCount);
  const landuse = new Uint8Array(cellCount);
  const vegType = new Uint8Array(cellCount);
  const vegAge = new Float32Array(cellCount);
  const soilProfileIdx = new Uint8Array(cellCount);

  for (let y = 0; y < ny; y++) {
    const v = y / (ny - 1);
    for (let x = 0; x < nx; x++) {
      const u = x / (nx - 1);
      const idx = y * nx + x;
      const dist = Math.abs(v - valleyCenterV(u));
      const outletFan = smoothstep(0.65, 1.0, u);
      const wallWidth = 0.06 + 0.055 * outletFan;
      const micro = 2.6 * deterministicRelief(u, v, 11) * Math.min(1, dist / 0.08);
      const rawElev = smoothValleyElevation(u, dist) + micro;

      // Gently grade a level pad under each hamlet house on the alluvial-fan floor (P1-7c).
      const pad = hamletPadGrade(u, v);
      const tw = pad.weight;
      const elevM = Math.fround(rawElev * (1 - tw) + pad.targetM * tw);
      z[idx] = elevM;

      if (dist < wallWidth * 1.1 && tw < 0.3) {
        landuse[idx] = outletFan > 0.5 ? VEG_TYPES.WETLAND : VEG_TYPES.BARE;
        vegType[idx] = landuse[idx]!;
        vegAge[idx] = outletFan > 0.5 ? 4 : 0;
        soilProfileIdx[idx] = 2;
      } else if (elevM > 1420) {
        landuse[idx] = VEG_TYPES.BARE; vegType[idx] = VEG_TYPES.BARE; vegAge[idx] = 0; soilProfileIdx[idx] = 0;
      } else if (elevM > 1380) {
        landuse[idx] = VEG_TYPES.SHRUB; vegType[idx] = VEG_TYPES.SHRUB; vegAge[idx] = 12; soilProfileIdx[idx] = 0;
      } else if (elevM > 1295) {
        landuse[idx] = VEG_TYPES.CONIFEROUS_FOREST; vegType[idx] = VEG_TYPES.CONIFEROUS_FOREST; vegAge[idx] = 45; soilProfileIdx[idx] = 1;
      } else {
        landuse[idx] = VEG_TYPES.GRASS; vegType[idx] = VEG_TYPES.GRASS; vegAge[idx] = 6; soilProfileIdx[idx] = 1;
      }
    }
  }

  const buildings = buildAlpineHamlet(nx, ny, dx, z);
  const headY = clampCoord(0.5 * (ny - 1), 2, ny - 3);
  const headHalf = Math.max(2, Math.round(ny * 0.04));
  const outHalf = Math.max(6, Math.round(ny * 0.16));

  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(headY - headHalf, 0, ny - 1),
      rangeEnd: clampCoord(headY + headHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 0.5 },
        { tSec: 2700, value: 2.5 },
        { tSec: 5400, value: 1.0 },
      ],
    },
    {
      side: 'E',
      rangeStart: clampCoord(headY - outHalf, 0, ny - 1),
      rangeEnd: clampCoord(headY + outHalf, 0, ny - 1),
      type: 'free_outfall',
    },
  ];

  const gauges: GaugeStationSpec[] = [
    {
      id: 'gauge_alpine_cirque',
      labelKey: 'gauge.alpineCirque',
      cellsA: [clampCoord(nx * 0.36, 2, nx - 3), clampCoord(ny * 0.28, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.36, 2, nx - 3), clampCoord(ny * 0.72, 1, ny - 2)],
    },
    {
      id: 'gauge_alpine_valley',
      labelKey: 'gauge.alpineValley',
      cellsA: [clampCoord(nx * 0.90, 2, nx - 3), clampCoord(ny * 0.25, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.90, 2, nx - 3), clampCoord(ny * 0.75, 1, ny - 2)],
    },
  ];

  // Temperatures are defined at valley floor reference elevation (1220 m):
  // Phase 1 (0..600 s): cool front (+1.0 °C in valley -> freezing above ~1374 m -> peak snowfall + valley melt)
  // Phase 2 (600..4200 s): warm Föhn Rain-on-Snow surge (+13.5..15.0 °C in valley -> turbulent RoS flood surge)
  // Phase 3 (4200..7800 s): post-storm cooling & melt recession
  const hyetograph: StormHyetograph = {
    segments: [
      { durationSec: 600, intensityMmPerHr: 22, tempC: 1.0 },
      { durationSec: 900, intensityMmPerHr: 36, tempC: 13.5 },
      { durationSec: 900, intensityMmPerHr: 48, tempC: 15.0 },
      { durationSec: 900, intensityMmPerHr: 38, tempC: 14.5 },
      { durationSec: 900, intensityMmPerHr: 24, tempC: 12.5 },
      { durationSec: 3600, intensityMmPerHr: 0, tempC: 1.5 },
    ],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'alpine-rain-on-snow',
    name: { en: 'Alpine Rain-on-Snow', de: 'Alpiner Regen auf Schnee' },
    description: {
      en: 'High-relief alpine basin (1220–1560 m) with 140 mm snowpack, valley-referenced lapse rate, terraced hamlet, and a warm Föhn Rain-on-Snow surge.',
      de: 'Alpines Einzugsgebiet (1220–1560 m) mit 140 mm Schneedecke, talbezogenem Temperaturgradienten, Weiler auf Schwemmfächer-Terrasse und warmem Regen-auf-Schnee-Hochwasser.',
    },
    grid,
    season: 'spring',
    soilTemplates: ALPINE_SCREE_SOIL,
    soilProfiles: [ALPINE_MEADOW_SOIL, ALPINE_TORRENT_BED],
    rasters: packScenarioRasters({ z, landuse, vegType, vegAge, soilProfileIdx }),
    boundaries,
    gauges,
    hyetograph,
    // seedRiverDepthM = 0 avoids artificial t=16 s surge on steep 18% torrent (P1-7a).
    waterTableInit: { enabled: true, depthBelowSurfaceM: 2.2, seedRiverDepthM: 0 },
    v2Data: { buildings, defences: [], snowInitMm: 140, snowRefElevationM: ALPINE_VALLEY_REF_ELEV_M },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
