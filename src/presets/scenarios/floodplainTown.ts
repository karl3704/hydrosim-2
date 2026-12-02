import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { createTriangularStorm } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import { DEFAULT_SOIL_PROFILES, SOIL_MATERIAL_IDS, type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import {
  SCENARIO_SCHEMA_VERSION,
  type BuildingRecordV1,
  type DefenceFaceRecordV1,
  type DefenceRecordV1,
  type ScenarioFileV1,
} from '../../io/scenarioTypes';
import {
  clampCoord, deterministicRelief, gaussian, packScenarioRasters, type PresetGridOverride,
} from '../proceduralHelpers';

const FLOODPLAIN_MEADOW_SOIL: readonly SoilLayerTemplate[] = [
  { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.3 },
  { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.5 },
  { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.8 },
  { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 1.0 },
  { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.5 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.5 },
];

type TownTpl = readonly [u: number, v: number, w256: number, h256: number, stories: number, occ: BuildingRecordV1['occupancy']];

const TOWN_BUILDING_LAYOUT: readonly TownTpl[] = [
  // Western residential quarter (behind earth levee)
  [0.16, 0.48, 8, 5, 3, 'residential'], [0.25, 0.48, 8, 5, 3, 'residential'], [0.35, 0.48, 8, 5, 3, 'residential'],
  [0.16, 0.58, 8, 5, 3, 'residential'], [0.26, 0.58, 9, 5, 3, 'residential'], [0.36, 0.58, 8, 5, 3, 'residential'],
  [0.21, 0.68, 9, 5, 3, 'residential'],
  // Central commercial promenade (behind deployable mobile barrier)
  [0.47, 0.47, 9, 6, 4, 'commercial'], [0.57, 0.47, 10, 6, 4, 'commercial'], [0.66, 0.47, 8, 6, 4, 'commercial'],
  [0.50, 0.58, 9, 5, 3, 'commercial'], [0.61, 0.58, 9, 5, 3, 'commercial'],
  // Civic infrastructure (hospital, town hall, substation)
  [0.35, 0.69, 10, 6, 4, 'infrastructure'], [0.52, 0.69, 9, 6, 3, 'infrastructure'], [0.66, 0.69, 8, 5, 3, 'infrastructure'],
  // Eastern riverfront industrial apron (unprotected by default — extensible in editor)
  [0.77, 0.49, 9, 6, 2, 'industrial'], [0.86, 0.51, 8, 6, 2, 'industrial'], [0.80, 0.63, 9, 6, 2, 'industrial'],
];

function buildTownBuildings(nx: number, ny: number, z: Float32Array, minY: number, maxY: number): BuildingRecordV1[] {
  const occupied = new Set<number>();
  const buildings: BuildingRecordV1[] = [];
  const scale = Math.min(nx, ny) / 256;
  let nextId = 1;

  for (const [u, v, w256, h256, stories, occupancy] of TOWN_BUILDING_LAYOUT) {
    const w = nx >= 128 ? w256 : nx >= 32 ? Math.max(2, Math.round(w256 * scale * 1.6)) : 1;
    const h = ny >= 128 ? h256 : ny >= 32 ? Math.max(2, Math.round(h256 * scale * 1.6)) : 1;
    const x0 = Math.max(2, Math.min(nx - 2 - w, clampCoord(u * (nx - 1), 2, nx - 3) - (w >> 1)));
    const y0 = Math.max(minY, Math.min(maxY - h + 1, clampCoord(v * (ny - 1), minY, maxY) - (h >> 1)));
    const cells: Array<readonly [number, number]> = [];
    let overlap = false;
    let zSum = 0;
    for (let dy = 0; dy < h && !overlap; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const flat = (y0 + dy) * nx + (x0 + dx);
        if (occupied.has(flat)) { overlap = true; break; }
        cells.push([x0 + dx, y0 + dy]);
        zSum += z[flat] ?? 0;
      }
    }
    if (overlap || cells.length === 0) continue;
    for (const [bx, by] of cells) occupied.add(by * nx + bx);
    buildings.push({ id: nextId++, footprintCells: cells, floorElevationM: Math.fround(zSum / cells.length + 0.15), stories, occupancy });
  }
  return buildings;
}

function buildTownDefences(nx: number, ny: number, z: Float32Array, defenceFaceY: number): DefenceRecordV1[] {
  const westStartX = clampCoord(nx * 0.05, 1, nx - 5);
  const westEndX = clampCoord(nx * 0.43, westStartX + 2, nx - 4);
  const mobileStartX = Math.min(nx - 3, westEndX + 1);
  const mobileEndX = clampCoord(nx * 0.72, mobileStartX + 1, nx - 3);
  const wingEndY = clampCoord(ny * 0.66, defenceFaceY + 2, ny - 2);

  const leveeFaces: DefenceFaceRecordV1[] = [];
  const leveeCells: Array<readonly [number, number]> = [];
  let maxLeveeCrest = -Infinity;
  for (let x = westStartX; x <= westEndX; x++) {
    const crestM = Math.fround(Math.max(z[(defenceFaceY - 1) * nx + x] ?? 0, z[defenceFaceY * nx + x] ?? 0) + 2.6);
    leveeFaces.push({ axis: 'y', x, y: defenceFaceY, crestM });
    leveeCells.push([x, defenceFaceY]);
    if (crestM > maxLeveeCrest) maxLeveeCrest = crestM;
  }
  for (let y = defenceFaceY; y <= wingEndY; y++) {
    const crestM = Math.fround(Math.max(z[y * nx + Math.max(0, westStartX - 1)] ?? 0, z[y * nx + westStartX] ?? 0) + 2.6);
    leveeFaces.push({ axis: 'x', x: westStartX, y, crestM });
    leveeCells.push([westStartX, y]);
    if (crestM > maxLeveeCrest) maxLeveeCrest = crestM;
  }

  const mobileFaces: DefenceFaceRecordV1[] = [];
  const mobileCells: Array<readonly [number, number]> = [];
  let maxMobileCrest = -Infinity;
  for (let x = mobileStartX; x <= mobileEndX; x++) {
    const crestM = Math.fround(Math.max(z[(defenceFaceY - 1) * nx + x] ?? 0, z[defenceFaceY * nx + x] ?? 0) + 2.4);
    mobileFaces.push({ axis: 'y', x, y: defenceFaceY, crestM });
    mobileCells.push([x, defenceFaceY]);
    if (crestM > maxMobileCrest) maxMobileCrest = crestM;
  }

  return [
    { id: 'town-west-levee', kind: 'levee', crestM: maxLeveeCrest, cells: leveeCells, faces: leveeFaces },
    { id: 'town-promenade-mobile', kind: 'mobile_barrier', crestM: maxMobileCrest, cells: mobileCells, faces: mobileFaces },
  ];
}

/**
 * Floodplain Town (v2) preset.
 * Lowland riverfront town with residential, commercial, civic & industrial quarters protected
 * by an earth levee + deployable mobile barrier for EU-JRC flood damage and ROI comparison.
 */
export function buildFloodplainTownScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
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

  const riverCenterV = 0.26;
  const defenceFaceY = clampCoord(ny * 0.40, 4, ny - 6);

  for (let y = 0; y < ny; y++) {
    const v = y / (ny - 1);
    for (let x = 0; x < nx; x++) {
      const u = x / (nx - 1);
      const idx = y * nx + x;
      const meander = riverCenterV + 0.015 * Math.sin(u * Math.PI * 2);
      const distRiver = Math.abs(v - meander);

      const valleySlope = 11.4 - 1.4 * u;
      const northSlope = v < 0.14 ? 8.5 * Math.pow((0.14 - v) / 0.14, 1.45) : 0;
      const southTerrace = v > 0.80 ? 5.6 * Math.pow((v - 0.80) / 0.20, 1.4) : 0;
      const riverBed = 1.65 * gaussian(distRiver, 0.062);
      const townBasin = v > 0.41 && v < 0.79 ? 0.9 * gaussian(v - 0.56, 0.2) : 0;
      const micro = 0.12 * deterministicRelief(u, v, 9);

      z[idx] = Math.fround(valleySlope + northSlope + southTerrace - riverBed - townBasin + micro);

      if (distRiver < 0.075) {
        landuse[idx] = VEG_TYPES.WETLAND; vegType[idx] = VEG_TYPES.WETLAND; vegAge[idx] = 5; soilProfileIdx[idx] = 0;
      } else if (v < 0.15) {
        landuse[idx] = VEG_TYPES.DECIDUOUS_FOREST; vegType[idx] = VEG_TYPES.DECIDUOUS_FOREST; vegAge[idx] = 35; soilProfileIdx[idx] = 0;
      } else if (v >= 0.42 && v <= 0.77 && u >= 0.08 && u <= 0.92) {
        landuse[idx] = VEG_TYPES.URBAN; vegType[idx] = VEG_TYPES.URBAN; vegAge[idx] = 0; soilProfileIdx[idx] = 1;
      } else if (v > 0.80) {
        landuse[idx] = VEG_TYPES.CROPLAND; vegType[idx] = VEG_TYPES.CROPLAND; vegAge[idx] = 1; soilProfileIdx[idx] = 2;
      } else {
        landuse[idx] = VEG_TYPES.GRASS; vegType[idx] = VEG_TYPES.GRASS; vegAge[idx] = 4; soilProfileIdx[idx] = 2;
      }
    }
  }

  const minTownY = Math.min(ny - 3, defenceFaceY + 2);
  const maxTownY = Math.max(minTownY, clampCoord(ny * 0.75, minTownY, ny - 3));
  const buildings = buildTownBuildings(nx, ny, z, minTownY, maxTownY);
  const defences = buildTownDefences(nx, ny, z, defenceFaceY);

  const riverY = clampCoord(riverCenterV * (ny - 1), 2, ny - 3);
  const riverHalf = Math.max(4, Math.round(ny * 0.065));
  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(riverY - riverHalf, 0, ny - 1),
      rangeEnd: clampCoord(riverY + riverHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 45.0 },
        { tSec: 450, value: 260.0 },
        { tSec: 2400, value: 240.0 },
        { tSec: 4200, value: 60.0 },
      ],
    },
    {
      side: 'E',
      rangeStart: clampCoord(riverY - riverHalf * 2, 0, ny - 1),
      rangeEnd: clampCoord(ny - 2, riverY + riverHalf, ny - 1),
      type: 'free_outfall',
    },
  ];

  const gauges: GaugeStationSpec[] = [
    {
      id: 'gauge_town_upstream',
      labelKey: 'gauge.townUpstream',
      cellsA: [clampCoord(nx * 0.14, 2, nx - 3), clampCoord(ny * 0.14, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.14, 2, nx - 3), Math.max(2, defenceFaceY - 1)],
    },
    {
      id: 'gauge_town_center',
      labelKey: 'gauge.townCenter',
      cellsA: [clampCoord(nx * 0.56, 2, nx - 3), Math.min(ny - 2, defenceFaceY + 1)],
      cellsB: [clampCoord(nx * 0.56, 2, nx - 3), clampCoord(ny * 0.74, 2, ny - 2)],
    },
    {
      id: 'gauge_town_outlet',
      labelKey: 'gauge.townOutlet',
      cellsA: [clampCoord(nx * 0.90, 2, nx - 3), clampCoord(ny * 0.14, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.90, 2, nx - 3), clampCoord(ny * 0.76, 2, ny - 2)],
    },
  ];

  const storm = createTriangularStorm(2400, 28, 0.4, 8, 17);
  const hyetograph = {
    segments: [...storm.segments, { durationSec: 3600, intensityMmPerHr: 0, tempC: 16 }],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'floodplain-town',
    name: { en: 'Floodplain Town (Defences & ROI)', de: 'Auenstadt (Hochwasserschutz & ROI)' },
    description: {
      en: 'Riverfront town with residential, commercial, civic & industrial buildings protected by a levee and deployable mobile barrier for EU-JRC damage and ROI comparison.',
      de: 'Flussstadt mit Wohn-, Gewerbe-, Infrastruktur- und Industriegebäuden, geschützt durch Deich und mobile Hochwasserwand für EU-JRC-Schadens- & ROI-Vergleiche.',
    },
    grid,
    season: 'autumn',
    soilTemplates: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
    soilProfiles: [DEFAULT_SOIL_PROFILES.urbanCatchment!.layers, FLOODPLAIN_MEADOW_SOIL],
    rasters: packScenarioRasters({ z, landuse, vegType, vegAge, soilProfileIdx }),
    boundaries,
    gauges,
    hyetograph,
    waterTableInit: { enabled: true, depthBelowSurfaceM: 1.2, seedRiverDepthM: 0.65 },
    v2Data: { buildings, defences },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
