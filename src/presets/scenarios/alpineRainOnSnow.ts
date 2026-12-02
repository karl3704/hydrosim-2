import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import { SOIL_MATERIAL_IDS, type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import {
  SCENARIO_SCHEMA_VERSION,
  type BuildingRecordV1,
  type ScenarioFileV1,
} from '../../io/scenarioTypes';
import {
  clampCoord,
  deterministicRelief,
  gaussian,
  packScenarioRasters,
  smoothstep,
  type PresetGridOverride,
} from '../proceduralHelpers';

const ALPINE_VALLEY_REF_ELEV_M = 1220;
const HAMLET_BUILDING_SIZE_M = 8;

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

interface HamletTemplate {
  readonly u: number;
  readonly v: number;
  readonly stories: number;
  readonly occupancy: BuildingRecordV1['occupancy'];
}

// Placed strictly on the flat alluvial-fan terraces flanking the torrent (P1-7c).
const HAMLET_LAYOUT: readonly HamletTemplate[] = [
  { u: 0.81, v: 0.30, stories: 2, occupancy: 'residential' },
  { u: 0.86, v: 0.31, stories: 2, occupancy: 'residential' },
  { u: 0.81, v: 0.71, stories: 2, occupancy: 'residential' },
  { u: 0.86, v: 0.70, stories: 2, occupancy: 'infrastructure' },
];

function terraceWeight(u: number, v: number): number {
  const uW = smoothstep(0.74, 0.78, u) * (1 - smoothstep(0.89, 0.93, u));
  const northBench = smoothstep(0.22, 0.26, v) * (1 - smoothstep(0.34, 0.38, v));
  const southBench = smoothstep(0.63, 0.67, v) * (1 - smoothstep(0.75, 0.79, v));
  return uW * Math.max(northBench, southBench);
}

function buildAlpineHamlet(nx: number, ny: number, dx: number, z: Float32Array): BuildingRecordV1[] {
  const occupied = new Set<number>();
  const buildings: BuildingRecordV1[] = [];
  // Resolution-independent physical footprint in meters (P2-15).
  const size = Math.max(1, Math.min(Math.floor(nx / 8), Math.round(HAMLET_BUILDING_SIZE_M / dx)));
  let nextId = 1;

  for (const tpl of HAMLET_LAYOUT) {
    const cx = clampCoord(tpl.u * (nx - 1), 2, nx - 3);
    const cy = clampCoord(tpl.v * (ny - 1), 2, ny - 3);
    const x0 = Math.max(2, Math.min(nx - 2 - size, cx - (size >> 1)));
    const y0 = Math.max(2, Math.min(ny - 2 - size, cy - (size >> 1)));

    const cells: Array<readonly [number, number]> = [];
    let overlap = false;
    let zSum = 0;
    for (let dy = 0; dy < size && !overlap; dy++) {
      for (let bxOff = 0; bxOff < size; bxOff++) {
        const bx = x0 + bxOff;
        const by = y0 + dy;
        const flat = by * nx + bx;
        if (occupied.has(flat)) { overlap = true; break; }
        cells.push([bx, by]);
        zSum += z[flat] ?? 0;
      }
    }
    if (overlap || cells.length === 0) continue;
    for (const [bx, by] of cells) occupied.add(by * nx + bx);
    buildings.push({
      id: nextId++,
      footprintCells: cells,
      floorElevationM: Math.fround(zSum / cells.length + 0.2),
      stories: tpl.stories,
      occupancy: tpl.occupancy,
    });
  }
  return buildings;
}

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
      const valleyCenter = 0.5 + 0.04 * Math.sin(u * Math.PI * 2.0);
      const dist = Math.abs(v - valleyCenter);
      const outletFan = smoothstep(0.65, 1.0, u);

      const longitudinal = 1320.0 - 96.0 * u + 6.0 * outletFan * outletFan;
      const wallWidth = 0.06 + 0.055 * outletFan;
      const ridgeHeight = (195.0 - 70.0 * outletFan) * Math.pow(Math.min(1, dist / 0.44), 1.35);
      const headwall = 42.0 * Math.pow(Math.max(0, 1 - u / 0.28), 1.6);
      const thalwegCut = 4.5 * gaussian(dist, wallWidth);
      const micro = 2.6 * deterministicRelief(u, v, 11) * Math.min(1, dist / 0.08);
      const rawElev = longitudinal + ridgeHeight + headwall - thalwegCut + micro;

      // Grade two level alluvial-fan benches (~1242 m, ~4 m above torrent) for the alpine hamlet (P1-7c).
      const tw = terraceWeight(u, v);
      const terraceTarget = 1242.0 - 1.2 * (u - 0.80);
      const elevM = Math.fround(rawElev * (1 - tw) + terraceTarget * tw);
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
