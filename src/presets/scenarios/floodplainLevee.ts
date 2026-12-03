import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { createTriangularStorm } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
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

const POLDER_PEAT_CLAY: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.25 },
  { materialId: SOIL_MATERIAL_IDS.PEAT, thicknessM: 0.45 },
  { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 1.2 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.5 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.5 },
];

/**
 * Floodplain Levee & Retention Polder preset.
 * Broad lowland river protected by a longitudinal sub-grid floodwall (`barrierY`)
 * featuring a lowered spillway notch into a wet alluvial polder & agricultural lowland.
 */
export function buildFloodplainLeveeScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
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

  const riverCenterV = 0.27;
  const leveeFaceY = clampCoord(ny * 0.41, 4, ny - 4);

  for (let y = 0; y < ny; y++) {
    const v = y / (ny - 1);
    for (let x = 0; x < nx; x++) {
      const u = x / (nx - 1);
      const idx = y * nx + x;
      const distRiver = Math.abs(v - riverCenterV);

      const gentleSlope = 11.0 - 2.6 * u;
      const northBankRise = v < 0.16 ? 7.5 * Math.pow((0.16 - v) / 0.16, 1.5) : 0;
      const southTerrace = v > 0.78 ? 6.5 * Math.pow((v - 0.78) / 0.22, 1.4) : 0;
      const riverBed = 1.65 * gaussian(distRiver, 0.058);
      const polderDip = v > 0.43 && v < 0.76 ? 1.15 * gaussian(v - 0.59, 0.13) : 0;
      const micro = 0.16 * deterministicRelief(u, v, 5);

      z[idx] = Math.fround(gentleSlope + northBankRise + southTerrace - riverBed - polderDip + micro);

      if (distRiver < 0.075) {
        landuse[idx] = VEG_TYPES.WETLAND;
        vegType[idx] = VEG_TYPES.WETLAND;
        vegAge[idx] = 5;
        soilProfileIdx[idx] = 0; // Alluvial gravel/sand beneath river
      } else if (v < 0.16) {
        landuse[idx] = VEG_TYPES.DECIDUOUS_FOREST;
        vegType[idx] = VEG_TYPES.DECIDUOUS_FOREST;
        vegAge[idx] = 30;
        soilProfileIdx[idx] = 0;
      } else if (v > 0.78 && u > 0.55) {
        landuse[idx] = VEG_TYPES.URBAN;
        vegType[idx] = VEG_TYPES.URBAN;
        vegAge[idx] = 0;
        soilProfileIdx[idx] = 2; // Urban terrace
      } else if (v > 0.43 && v < 0.74) {
        landuse[idx] = VEG_TYPES.CROPLAND;
        vegType[idx] = VEG_TYPES.CROPLAND;
        vegAge[idx] = 1;
        soilProfileIdx[idx] = 1; // Wet polder peat/clay
      } else {
        landuse[idx] = VEG_TYPES.GRASS;
        vegType[idx] = VEG_TYPES.GRASS;
        vegAge[idx] = 4;
        soilProfileIdx[idx] = 1;
      }
    }
  }

  // Equilibrium lowland river baseflow in thalweg (zero initial shrinkage)
  const initialDepth = fillChannelStageDepth(z, nx, ny, () => riverCenterV, 0.09, 0.52);

  // Longitudinal thin levee along Y-face separating river from southern polder (closed flush to west & east edges)
  const spillStartX = clampCoord(nx * 0.42, 2, nx - 3);
  const spillEndX = clampCoord(nx * 0.54, 2, nx - 3);
  const barriersY: ScenarioBarrierEntry[] = [];
  for (let x = 0; x < nx; x++) {
    const bankZ = Math.max(z[(leveeFaceY - 1) * nx + x]!, z[leveeFaceY * nx + x]!);
    const isSpillway = x >= spillStartX && x <= spillEndX;
    const freeboard = isSpillway ? 0.06 : 2.3;
    barriersY.push({ x, y: leveeFaceY, crestM: Math.fround(bankZ + freeboard) });
  }

  const riverY = clampCoord(riverCenterV * (ny - 1), 2, ny - 3);
  const riverHalf = Math.max(5, Math.round(ny * 0.06));
  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(riverY - riverHalf, 0, ny - 1),
      rangeEnd: clampCoord(riverY + riverHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 16.0 },
        { tSec: 600, value: 85.0 },
        { tSec: 1500, value: 145.0 },
        { tSec: 3600, value: 32.0 },
      ],
    },
    {
      side: 'E',
      rangeStart: clampCoord(riverY - riverHalf * 2, 0, ny - 1),
      rangeEnd: clampCoord(riverY + riverHalf * 2, 0, ny - 1),
      type: 'free_outfall',
    },
  ];

  const gauges: GaugeStationSpec[] = [
    {
      id: 'gauge_river_upstream',
      labelKey: 'gauge.riverUpstream',
      cellsA: [clampCoord(nx * 0.22, 2, nx - 3), clampCoord(ny * 0.14, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.22, 2, nx - 3), Math.max(2, leveeFaceY - 1)],
    },
    {
      id: 'gauge_river_downstream',
      labelKey: 'gauge.riverDownstream',
      cellsA: [clampCoord(nx * 0.82, 2, nx - 3), clampCoord(ny * 0.14, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.82, 2, nx - 3), Math.max(2, leveeFaceY - 1)],
    },
    {
      id: 'gauge_polder_spill',
      labelKey: 'gauge.polderSpill',
      // Oriented E -> W so southward (+y) spillway inflow into the polder reports positive +Q
      cellsA: [spillEndX, Math.min(ny - 2, leveeFaceY + 2)],
      cellsB: [spillStartX, Math.min(ny - 2, leveeFaceY + 2)],
    },
  ];

  const storm = createTriangularStorm(2700, 32, 0.42, 9, 15);
  const hyetograph = {
    segments: [...storm.segments, { durationSec: 3600, intensityMmPerHr: 0, tempC: 16 }],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'floodplain-levee',
    name: { en: 'Floodplain Levee & Retention Polder', de: 'Flussdeich & Retentionspolder' },
    description: {
      en: 'Lowland river protected by a sub-grid levee with a spillway notch into an agricultural polder under an upstream flood wave.',
      de: 'Tieflandfluss mit Sub-Grid-Deich und Überlaufschwelle in einen landwirtschaftlichen Retentionspolder bei Hochwasserwelle.',
    },
    grid,
    season: 'autumn',
    soilTemplates: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
    soilProfiles: [POLDER_PEAT_CLAY, DEFAULT_SOIL_PROFILES.urbanCatchment!.layers],
    rasters: packScenarioRasters({ z, initialDepth, landuse, vegType, vegAge, soilProfileIdx, barriersY }),
    boundaries,
    gauges,
    hyetograph,
    waterTableInit: { enabled: true, depthBelowSurfaceM: 1.0, seedRiverDepthM: 0 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
