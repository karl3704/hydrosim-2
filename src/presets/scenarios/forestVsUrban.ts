import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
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
 * Forest vs. Urban Twin Catchment preset.
 * Two geometrically identical parallel valleys separated by a central ridge:
 * - North half: mature deciduous forest on permeable alluvial/loam soil
 * - South half: sealed urban catchment with low Manning roughness
 * Twin outlet gauges expose the classic A-Level storm hydrograph contrast (peak Q & lag time).
 */
export function buildForestVsUrbanScenario(override: PresetGridOverride = {}): ScenarioFileV1 {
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
  const halfY = ny >> 1;

  for (let y = 0; y < ny; y++) {
    const isForest = y < halfY;
    // Mirror v identically across north and south sub-catchments for exact geometric symmetry
    const localV = isForest ? y / (halfY - 1) : (y - halfY) / (ny - halfY - 1);
    const distChannel = Math.abs(localV - 0.5);

    for (let x = 0; x < nx; x++) {
      const u = x / (nx - 1);
      const idx = y * nx + x;
      const slope = 26.0 - 15.0 * u;
      const sideWalls = 11.0 * Math.pow(distChannel / 0.5, 1.5);
      const centralDivide = 3.5 * gaussian(y / (ny - 1) - 0.5, 0.035);
      const channelCut = 1.8 * gaussian(distChannel, 0.09);
      const micro = 0.25 * deterministicRelief(u, localV, 2) * Math.min(1, distChannel / 0.12);

      z[idx] = Math.fround(slope + sideWalls + centralDivide - channelCut + micro);

      if (isForest) {
        if (distChannel < 0.09) {
          landuse[idx] = VEG_TYPES.GRASS;
          vegType[idx] = VEG_TYPES.GRASS;
          vegAge[idx] = 5;
        } else {
          landuse[idx] = VEG_TYPES.DECIDUOUS_FOREST;
          vegType[idx] = VEG_TYPES.DECIDUOUS_FOREST;
          vegAge[idx] = 45;
        }
        soilProfileIdx[idx] = 0; // Permeable forest loam/alluvial
      } else {
        if (distChannel < 0.08) {
          landuse[idx] = VEG_TYPES.BARE;
          vegType[idx] = VEG_TYPES.BARE;
          vegAge[idx] = 0;
        } else {
          landuse[idx] = VEG_TYPES.URBAN;
          vegType[idx] = VEG_TYPES.URBAN;
          vegAge[idx] = 0;
        }
        soilProfileIdx[idx] = 1; // Sealed urban catchment
      }
    }
  }

  const boundaries: BoundarySpec[] = [
    { side: 'E', rangeStart: 1, rangeEnd: halfY - 2, type: 'free_outfall' },
    { side: 'E', rangeStart: halfY + 1, rangeEnd: ny - 2, type: 'free_outfall' },
  ];

  const gaugeX = clampCoord(nx * 0.88, 2, nx - 3);
  const gauges: GaugeStationSpec[] = [
    {
      id: 'gauge_forest_outlet',
      labelKey: 'gauge.forestOutlet',
      cellsA: [gaugeX, 2],
      cellsB: [gaugeX, Math.max(3, halfY - 3)],
    },
    {
      id: 'gauge_urban_outlet',
      labelKey: 'gauge.urbanOutlet',
      cellsA: [gaugeX, Math.min(ny - 4, halfY + 2)],
      cellsB: [gaugeX, ny - 3],
    },
  ];

  const hyetograph = {
    segments: [
      { durationSec: 300, intensityMmPerHr: 26, tempC: 19 },
      { durationSec: 300, intensityMmPerHr: 48, tempC: 18.5 },
      { durationSec: 900, intensityMmPerHr: 75, tempC: 18 },
      { durationSec: 900, intensityMmPerHr: 55, tempC: 18.5 },
      { durationSec: 900, intensityMmPerHr: 28, tempC: 19 },
      { durationSec: 5400, intensityMmPerHr: 0, tempC: 20 },
    ],
  };

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: 'forest-vs-urban',
    name: { en: 'Forest vs. Urban Twin Catchment', de: 'Wald vs. Stadt (Zwillings-Einzugsgebiet)' },
    description: {
      en: 'Two identical parallel valleys comparing mature forest interception and root infiltration against a sealed urban catchment.',
      de: 'Zwei identische Paralleltäler im Direktvergleich: alter Laubwald mit Wurzelinfiltration gegen versiegeltes Stadtgebiet.',
    },
    grid,
    season: 'summer',
    soilTemplates: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
    soilProfiles: [DEFAULT_SOIL_PROFILES.urbanCatchment!.layers],
    rasters: packScenarioRasters({ z, landuse, vegType, vegAge, soilProfileIdx }),
    boundaries,
    gauges,
    hyetograph,
    // Start dry (seedRiverDepthM = 0) so twin rainfall-runoff hydrographs have zero fake drainage spike
    waterTableInit: { enabled: true, depthBelowSurfaceM: 2.0, seedRiverDepthM: 0 },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
}
