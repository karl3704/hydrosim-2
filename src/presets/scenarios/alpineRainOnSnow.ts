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

const ALPINE_SCREE_SOIL: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.15 },
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.3 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 0.7 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

const ALPINE_MEADOW_SOIL: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.25 },
  { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.45 },
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.2 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

const ALPINE_TORRENT_BED: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.5 },
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 1.0 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.2 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

interface HamletTemplate {
  readonly u: number;
  readonly v: number;
  readonly stories: number;
  readonly occupancy: BuildingRecordV1['occupancy'];
}

const HAMLET_LAYOUT: readonly HamletTemplate[] = [
  { u: 0.77, v: 0.35, stories: 2, occupancy: 'residential' },
  { u: 0.83, v: 0.36, stories: 2, occupancy: 'residential' },
  { u: 0.80, v: 0.65, stories: 2, occupancy: 'residential' },
  { u: 0.85, v: 0.62, stories: 2, occupancy: 'infrastructure' },
];

function buildAlpineHamlet(nx: number, ny: number, z: Float32Array): BuildingRecordV1[] {
  const occupied = new Set<number>();
  const buildings: BuildingRecordV1[] = [];
  const size = nx >= 128 ? 4 : nx >= 32 ? 2 : 1;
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
      for (let dx = 0; dx < size; dx++) {
        const bx = x0 + dx;
        const by = y0 + dy;
        const flat = by * nx + bx;
        if (occupied.has(flat)) {
          overlap = true;
          break;
        }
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
 * High-relief alpine catchment (1215–1470 m) with elevation temperature lapse (0.0065 °C/m),
 * pre-initialized 140 mm SWE snowpack, cold-peak snowfall transition, and warm Föhn Rain-on-Snow surge.
 */
export function buildAlpineRainOnSnowScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
  const grid = createGridConfig({
    nx: override.nx ?? 256,
    ny: override.ny ?? 256,
    dx: override.dx ?? 2,
    nLayers: 6,
  });
  const { nx, ny } = grid;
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
      const valleyCenter = 0.5 + 0.06 * Math.sin(u * Math.PI * 2.5);
      const dist = Math.abs(v - valleyCenter);
      const outletFan = smoothstep(0.65, 1.0, u);

      const longitudinal = 1315.0 - 95.0 * u + 8.0 * outletFan * outletFan;
      const wallWidth = 0.06 + 0.07 * outletFan;
      const ridgeHeight = (128.0 - 44.0 * outletFan) * Math.pow(Math.min(1, dist / 0.44), 1.35);
      const headwall = 28.0 * Math.pow(Math.max(0, 1 - u / 0.28), 1.6);
      const thalwegCut = 4.5 * gaussian(dist, wallWidth);
      const micro = 3.0 * deterministicRelief(u, v, 11) * Math.min(1, dist / 0.08);
      const elevM = Math.fround(longitudinal + ridgeHeight + headwall - thalwegCut + micro);
      z[idx] = elevM;

      if (dist < wallWidth * 1.1) {
        landuse[idx] = outletFan > 0.5 ? VEG_TYPES.WETLAND : VEG_TYPES.BARE;
        vegType[idx] = landuse[idx]!;
        vegAge[idx] = outletFan > 0.5 ? 4 : 0;
        soilProfileIdx[idx] = 2; // Permeable alpine gravel torrent bed
      } else if (elevM > 1375) {
        landuse[idx] = VEG_TYPES.BARE; vegType[idx] = VEG_TYPES.BARE; vegAge[idx] = 0; soilProfileIdx[idx] = 0;
      } else if (elevM > 1350) {
        landuse[idx] = VEG_TYPES.SHRUB; vegType[idx] = VEG_TYPES.SHRUB; vegAge[idx] = 12; soilProfileIdx[idx] = 0;
      } else if (elevM > 1285) {
        landuse[idx] = VEG_TYPES.CONIFEROUS_FOREST; vegType[idx] = VEG_TYPES.CONIFEROUS_FOREST; vegAge[idx] = 45; soilProfileIdx[idx] = 1;
      } else {
        landuse[idx] = VEG_TYPES.GRASS; vegType[idx] = VEG_TYPES.GRASS; vegAge[idx] = 6; soilProfileIdx[idx] = 1;
      }
    }
  }

  const buildings = buildAlpineHamlet(nx, ny, z);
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
        { tSec: 0, value: 2.0 },
        { tSec: 2700, value: 12.0 },
        { tSec: 5400, value: 4.0 },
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

  // Phase 1: cool front (snowline ~1338 m -> snowfall on peaks, rain in valley)
  // Phase 2: warm Föhn Rain-on-Snow surge (+10..12 °C across snowpack)
  // Phase 3: post-storm cooling & melt recession
  const hyetograph: StormHyetograph = {
    segments: [
      { durationSec: 600, intensityMmPerHr: 22, tempC: 8.7 },
      { durationSec: 900, intensityMmPerHr: 42, tempC: 18.5 },
      { durationSec: 900, intensityMmPerHr: 64, tempC: 20.0 },
      { durationSec: 900, intensityMmPerHr: 48, tempC: 19.5 },
      { durationSec: 900, intensityMmPerHr: 26, tempC: 17.5 },
      { durationSec: 3600, intensityMmPerHr: 0, tempC: 8.9 },
    ],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'alpine-rain-on-snow',
    name: { en: 'Alpine Rain-on-Snow', de: 'Alpiner Regen auf Schnee' },
    description: {
      en: 'High-relief alpine basin (1215–1470 m) with 140 mm snowpack, elevation temperature lapse, peak snowfall transition, and a warm Rain-on-Snow flood surge.',
      de: 'Alpines Einzugsgebiet (1215–1470 m) mit 140 mm Schneedecke, Höhenstufen-Temperaturgradient, Gipfel-Schneefallgrenze und warmem Regen-auf-Schnee-Ereignis.',
    },
    grid,
    season: 'spring',
    soilTemplates: ALPINE_SCREE_SOIL,
    soilProfiles: [ALPINE_MEADOW_SOIL, ALPINE_TORRENT_BED],
    rasters: packScenarioRasters({ z, landuse, vegType, vegAge, soilProfileIdx }),
    boundaries,
    gauges,
    hyetograph,
    waterTableInit: { enabled: true, depthBelowSurfaceM: 2.2, seedRiverDepthM: 0.25 },
    v2Data: { buildings, defences: [], snowInitMm: 140 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
