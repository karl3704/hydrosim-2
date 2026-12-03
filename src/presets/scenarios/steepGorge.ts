import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { createTriangularStorm } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import {
  SOIL_MATERIAL_IDS,
  type SoilLayerTemplate,
} from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import {
  SCENARIO_SCHEMA_VERSION,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
} from '../../io/scenarioTypes';
import {
  clampCoord,
  deterministicRelief,
  fillChannelStageDepth,
  gaussian,
  packScenarioRasters,
  type PresetGridOverride,
} from '../proceduralHelpers';

const ALPINE_BEDROCK_SLOPE: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.15 },
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.25 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 0.6 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

const GORGE_GRAVEL_BED: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.5 },
  { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 1.0 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.2 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
];

/**
 * Steep Alpine Gorge Flash Flood preset.
 * High-gradient V-shaped bedrock canyon with convective cloudburst and a mid-gorge
 * debris check-dam (Geschiebesperre) demonstrating supercritical flow and weir overtopping.
 */
export function buildSteepGorgeScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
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
      const canyonCenter = 0.5 + 0.08 * Math.sin(u * Math.PI * 3.0);
      const dist = Math.abs(v - canyonCenter);

      // Steep 10% longitudinal drop flattening slightly onto an outlet alluvial fan
      const fanFactor = u > 0.72 ? (u - 0.72) / 0.28 : 0;
      const longitudinal = 64.0 - 52.0 * u + 4.0 * fanFactor * fanFactor;
      const wallWidth = 0.06 + 0.14 * fanFactor;
      const gorgeWalls = (42.0 - 24.0 * fanFactor) * Math.min(1, Math.pow(dist / 0.42, 1.3));
      const thalwegCut = 4.2 * gaussian(dist, wallWidth);
      const rockRoughness = 1.2 * deterministicRelief(u, v, 3) * Math.min(1, dist / 0.06);

      z[idx] = Math.fround(longitudinal + gorgeWalls - thalwegCut + rockRoughness);

      if (dist < wallWidth * 1.15) {
        landuse[idx] = VEG_TYPES.BARE;
        vegType[idx] = VEG_TYPES.BARE;
        vegAge[idx] = 0;
        soilProfileIdx[idx] = 1; // Gravel gorge bed
      } else if (dist < 0.22 && fanFactor < 0.4) {
        landuse[idx] = VEG_TYPES.BARE;
        vegType[idx] = VEG_TYPES.BARE;
        vegAge[idx] = 0;
        soilProfileIdx[idx] = 0; // Shallow rocky slope
      } else if (fanFactor >= 0.4 && dist < 0.26) {
        landuse[idx] = VEG_TYPES.SHRUB;
        vegType[idx] = VEG_TYPES.SHRUB;
        vegAge[idx] = 8;
        soilProfileIdx[idx] = 1;
      } else {
        landuse[idx] = VEG_TYPES.CONIFEROUS_FOREST;
        vegType[idx] = VEG_TYPES.CONIFEROUS_FOREST;
        vegAge[idx] = 40;
        soilProfileIdx[idx] = 0;
      }
    }
  }

  // Equilibrium narrow mountain stream baseflow in thalweg (zero initial slump / shrinkage)
  const initialDepth = fillChannelStageDepth(
    z, nx, ny, (u) => 0.5 + 0.08 * Math.sin(u * Math.PI * 3.0), 0.09, 0.30,
  );

  // Mid-gorge check-dam (sub-grid thin barrier along X-face) at x = 0.52 * nx
  const damFaceX = clampCoord(nx * 0.52, 4, nx - 4);
  const damCenterV = 0.5 + 0.08 * Math.sin(0.52 * Math.PI * 3.0);
  const damStartY = clampCoord((damCenterV - 0.11) * (ny - 1), 1, ny - 2);
  const damEndY = clampCoord((damCenterV + 0.11) * (ny - 1), 1, ny - 2);
  const centerCellZ = z[clampCoord(damCenterV * (ny - 1), 0, ny - 1) * nx + damFaceX]!;
  const damCrestM = Math.fround(centerCellZ + 2.4);
  const barriersX: ScenarioBarrierEntry[] = [];
  for (let y = damStartY; y <= damEndY; y++) {
    barriersX.push({ x: damFaceX, y, crestM: damCrestM });
  }

  const headY = clampCoord(0.5 * (ny - 1), 2, ny - 3);
  const headHalf = Math.max(3, Math.round(ny * 0.04));
  const outHalf = Math.max(10, Math.round(ny * 0.18));

  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(headY - headHalf, 0, ny - 1),
      rangeEnd: clampCoord(headY + headHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 4.5 },
        { tSec: 450, value: 32.0 },
        { tSec: 1050, value: 65.0 },
        { tSec: 2100, value: 12.0 },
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
      id: 'gauge_gorge_mid',
      labelKey: 'gauge.gorgeMid',
      cellsA: [clampCoord(nx * 0.58, 2, nx - 3), clampCoord(ny * 0.3, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.58, 2, nx - 3), clampCoord(ny * 0.7, 1, ny - 2)],
    },
    {
      id: 'gauge_fan_outlet',
      labelKey: 'gauge.fanOutlet',
      cellsA: [clampCoord(nx * 0.88, 2, nx - 3), clampCoord(ny * 0.25, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.88, 2, nx - 3), clampCoord(ny * 0.75, 1, ny - 2)],
    },
  ];

  const cloudburst = createTriangularStorm(1800, 95, 0.35, 9, 20);
  const hyetograph = {
    segments: [...cloudburst.segments, { durationSec: 3600, intensityMmPerHr: 0, tempC: 18 }],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'steep-gorge',
    name: { en: 'Steep Alpine Gorge Flash Flood', de: 'Steile Gebirgsschlucht (Sturzflut)' },
    description: {
      en: 'High-gradient V-shaped rocky gorge with a 30-minute cloudburst and a debris check-dam (traps boulders, holds back little floodwater — fills in ~3 min).',
      de: 'Steile, felsige V-Schlucht mit 30-Minuten-Gewitterstarkregen und Geschiebesperre (hält Geröll zurück, kaum Hochwasser – nach ~3 min voll).',
    },
    grid,
    season: 'summer',
    soilTemplates: ALPINE_BEDROCK_SLOPE,
    soilProfiles: [GORGE_GRAVEL_BED],
    rasters: packScenarioRasters({ z, initialDepth, landuse, vegType, vegAge, soilProfileIdx, barriersX }),
    boundaries,
    gauges,
    hyetograph,
    waterTableInit: { enabled: true, depthBelowSurfaceM: 2.5, seedRiverDepthM: 0 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
