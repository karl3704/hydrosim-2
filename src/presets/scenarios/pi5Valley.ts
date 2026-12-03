import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import { DEFAULT_SOIL_PROFILES } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { SCENARIO_SCHEMA_VERSION, type ScenarioFileV1 } from '../../io/scenarioTypes';
import {
  clampCoord,
  deterministicRelief,
  fillChannelStageDepth,
  gaussian,
  packScenarioRasters,
  type PresetGridOverride,
} from '../proceduralHelpers';

const valleyCenterV = (u: number): number => 0.5 + 0.11 * Math.sin(u * Math.PI * 2.2);

/**
 * Default 256x256 Raspberry Pi 5 / Classroom Alluvial Valley preset.
 * Gentle meandering river valley with broad low-lying floodplain meadows, forested north slope,
 * agricultural south terrace, equilibrium baseflow channel at t = 0, and a 90-min storm + flood wave
 * that rises smoothly and visibly overflows onto the alluvial floodplain.
 */
export function buildPi5ValleyScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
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
      const riverCenterV = valleyCenterV(u);
      const distRiver = Math.abs(v - riverCenterV);

      // Gentle ~1% alluvial slope + flat floodplain terrace (dist < 0.14) + forested/farmland hillslopes
      const valleySlope = 14.0 - 5.0 * u;
      const floodplainRim = Math.max(0, distRiver - 0.13);
      const hillRise = 13.5 * Math.pow(floodplainRim / 0.37, 1.55) + 0.32 * Math.min(distRiver / 0.13, 1);
      const riverCut = 1.15 * gaussian(distRiver, 0.036);
      const tributaryDist = Math.abs(v - (0.18 + 0.45 * u));
      const tributaryCut = u < 0.65 ? 0.75 * gaussian(tributaryDist, 0.035) * (1 - u / 0.65) : 0;
      const micro = 0.28 * deterministicRelief(u, v, 1) * Math.min(1, distRiver / 0.09);

      z[idx] = Math.fround(valleySlope + hillRise - riverCut - tributaryCut + micro);

      if (distRiver < 0.055) {
        landuse[idx] = VEG_TYPES.WETLAND;
        vegType[idx] = VEG_TYPES.WETLAND;
        vegAge[idx] = 6;
        soilProfileIdx[idx] = 0; // Alluvial valley
      } else if (distRiver < 0.145) {
        landuse[idx] = VEG_TYPES.GRASS;
        vegType[idx] = VEG_TYPES.GRASS;
        vegAge[idx] = 4;
        soilProfileIdx[idx] = 0;
      } else if (v < riverCenterV) {
        landuse[idx] = VEG_TYPES.DECIDUOUS_FOREST;
        vegType[idx] = VEG_TYPES.DECIDUOUS_FOREST;
        vegAge[idx] = 35;
        soilProfileIdx[idx] = 1; // Clay hillslope
      } else {
        landuse[idx] = VEG_TYPES.CROPLAND;
        vegType[idx] = VEG_TYPES.CROPLAND;
        vegAge[idx] = 1;
        soilProfileIdx[idx] = 1;
      }
    }
  }

  // Hydrostatic flat-stage baseflow in the thalweg matching Q(t=0) = 6 m³/s (zero initial shrinkage)
  const initialDepth = fillChannelStageDepth(z, nx, ny, valleyCenterV, 0.06, 0.42);

  const riverInY = clampCoord(valleyCenterV(0) * (ny - 1), 2, ny - 3);
  const riverOutY = clampCoord(valleyCenterV(1) * (ny - 1), 2, ny - 3);
  const mouthHalf = Math.max(4, Math.round(ny * 0.05));
  const outHalf = Math.max(12, Math.round(ny * 0.22));

  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(riverInY - mouthHalf, 0, ny - 1),
      rangeEnd: clampCoord(riverInY + mouthHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 6.0 },
        { tSec: 300, value: 14.0 },
        { tSec: 1200, value: 42.0 },
        { tSec: 2100, value: 52.0 },
        { tSec: 3600, value: 24.0 },
        { tSec: 5400, value: 10.0 },
      ],
    },
    {
      side: 'E',
      rangeStart: clampCoord(riverOutY - outHalf, 0, ny - 1),
      rangeEnd: clampCoord(riverOutY + outHalf, 0, ny - 1),
      type: 'free_outfall',
    },
  ];

  const gauges: GaugeStationSpec[] = [
    {
      id: 'gauge_upstream',
      labelKey: 'gauge.upstream',
      cellsA: [clampCoord(nx * 0.25, 2, nx - 3), clampCoord(ny * 0.24, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.25, 2, nx - 3), clampCoord(ny * 0.78, 1, ny - 2)],
    },
    {
      id: 'gauge_downstream',
      labelKey: 'gauge.downstream',
      cellsA: [clampCoord(nx * 0.8, 2, nx - 3), clampCoord(ny * 0.22, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.8, 2, nx - 3), clampCoord(ny * 0.78, 1, ny - 2)],
    },
  ];

  // Immediate visible rain from t = 0 rising into an intense 64 mm/h storm core, then dry recession
  const hyetograph: StormHyetograph = {
    segments: [
      { durationSec: 300, intensityMmPerHr: 16, tempC: 18 },
      { durationSec: 300, intensityMmPerHr: 28, tempC: 18 },
      { durationSec: 600, intensityMmPerHr: 46, tempC: 17.5 },
      { durationSec: 900, intensityMmPerHr: 64, tempC: 17 },
      { durationSec: 900, intensityMmPerHr: 48, tempC: 17.5 },
      { durationSec: 900, intensityMmPerHr: 26, tempC: 18 },
      { durationSec: 1500, intensityMmPerHr: 10, tempC: 18.5 },
      { durationSec: 3600, intensityMmPerHr: 0, tempC: 19 },
    ],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'pi5-valley-256',
    name: { en: 'Alluvial River Valley', de: 'Auen-Flusstal' },
    description: {
      en: 'Meandering river valley with forested north slope, farmland terrace, and a 90-minute storm.',
      de: 'Mäandrierendes Flusstal mit bewaldetem Nordhang, Ackerterrasse und 90-Minuten-Starkregen.',
    },
    grid,
    season: 'summer',
    soilTemplates: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
    soilProfiles: [DEFAULT_SOIL_PROFILES.clayHillslope!.layers],
    rasters: packScenarioRasters({ z, initialDepth, landuse, vegType, vegAge, soilProfileIdx }),
    boundaries,
    gauges,
    hyetograph,
    waterTableInit: { enabled: true, depthBelowSurfaceM: 1.25, seedRiverDepthM: 0 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
