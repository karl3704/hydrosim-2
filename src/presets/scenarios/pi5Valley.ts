import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { createTriangularStorm } from '../../core/hydro/hyetograph';
import { createGridConfig } from '../../core/state/arena';
import { DEFAULT_SOIL_PROFILES } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { SCENARIO_SCHEMA_VERSION, type ScenarioFileV1 } from '../../io/scenarioTypes';
import {
  clampCoord,
  deterministicRelief,
  gaussian,
  packScenarioRasters,
  type PresetGridOverride,
} from '../proceduralHelpers';

/**
 * Default 256x256 Raspberry Pi 5 / Classroom Alluvial Valley preset.
 * Gentle meandering river valley with forested north slope, agricultural south terrace,
 * equilibrium phreatic water table with seeded river baseflow, and a 90-min design storm.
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
  const initialDepth = new Float32Array(cellCount);
  const landuse = new Uint8Array(cellCount);
  const vegType = new Uint8Array(cellCount);
  const vegAge = new Float32Array(cellCount);
  const soilProfileIdx = new Uint8Array(cellCount);

  for (let y = 0; y < ny; y++) {
    const v = y / (ny - 1);
    for (let x = 0; x < nx; x++) {
      const u = x / (nx - 1);
      const idx = y * nx + x;
      const riverCenterV = 0.5 + 0.11 * Math.sin(u * Math.PI * 2.2);
      const distRiver = Math.abs(v - riverCenterV);

      const valleySlope = 22.0 - 12.0 * u;
      const hillRise = 14.0 * Math.pow(distRiver / 0.5, 1.65);
      const riverCut = 2.4 * gaussian(distRiver, 0.048);
      const tributaryDist = Math.abs(v - (0.18 + 0.45 * u));
      const tributaryCut = u < 0.65 ? 1.1 * gaussian(tributaryDist, 0.04) * (1 - u / 0.65) : 0;
      const micro = 0.45 * deterministicRelief(u, v, 1) * Math.min(1, distRiver / 0.08);

      z[idx] = Math.fround(valleySlope + hillRise - riverCut - tributaryCut + micro);

      // Visible meandering baseflow river at t = 0 so the channel is immediately legible (P0-2)
      if (distRiver < 0.038) {
        const t = distRiver / 0.038;
        initialDepth[idx] = Math.fround(0.46 * (1 - t * t));
      }

      if (distRiver < 0.055) {
        landuse[idx] = VEG_TYPES.WETLAND;
        vegType[idx] = VEG_TYPES.WETLAND;
        vegAge[idx] = 6;
        soilProfileIdx[idx] = 0; // Alluvial valley
      } else if (distRiver < 0.14) {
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

  const riverInY = clampCoord(0.5 * (ny - 1), 2, ny - 3);
  const riverOutY = clampCoord((0.5 + 0.11 * Math.sin(Math.PI * 2.2)) * (ny - 1), 2, ny - 3);
  const mouthHalf = Math.max(4, Math.round(ny * 0.05));
  const outHalf = Math.max(8, Math.round(ny * 0.12));

  const boundaries: BoundarySpec[] = [
    {
      side: 'W',
      rangeStart: clampCoord(riverInY - mouthHalf, 0, ny - 1),
      rangeEnd: clampCoord(riverInY + mouthHalf, 0, ny - 1),
      type: 'inflow',
      series: [
        { tSec: 0, value: 4.0 },
        { tSec: 2400, value: 14.0 },
        { tSec: 5400, value: 6.0 },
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
      cellsA: [clampCoord(nx * 0.25, 2, nx - 3), clampCoord(ny * 0.3, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.25, 2, nx - 3), clampCoord(ny * 0.72, 1, ny - 2)],
    },
    {
      id: 'gauge_downstream',
      labelKey: 'gauge.downstream',
      cellsA: [clampCoord(nx * 0.8, 2, nx - 3), clampCoord(ny * 0.28, 1, ny - 2)],
      cellsB: [clampCoord(nx * 0.8, 2, nx - 3), clampCoord(ny * 0.74, 1, ny - 2)],
    },
  ];

  const storm = createTriangularStorm(5400, 45, 0.38, 12, 18);
  const hyetograph = {
    segments: [...storm.segments, { durationSec: 3600, intensityMmPerHr: 0, tempC: 19 }],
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
    waterTableInit: { enabled: true, depthBelowSurfaceM: 1.8, seedRiverDepthM: 0 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
