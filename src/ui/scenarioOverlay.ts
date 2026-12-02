import { type GridConfig } from '../core/state/arena';
import { type Season } from '../core/state/vegetationSpecs';
import { decodeFloat32Rle, decodeUint8Rle } from '../io/rasterEncoding';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { type InstancedOverlayConfig } from '../renderer/instancedLayers';
import {
  type BarrierSegmentSpec,
  type BarrierVisualKind,
  type GaugeMarkerSpec,
} from '../renderer/instancedPlacement';

const HIGH_RAM_CELL_THRESHOLD = 1024 * 1024;
const HIGH_RAM_LAYER_THRESHOLD = 6;

/** Returns true when a scenario grid exceeds the 1024^2 x 6-layer RAM warning threshold. */
export function shouldWarnRamBudget(grid: GridConfig): boolean {
  return grid.nx * grid.ny >= HIGH_RAM_CELL_THRESHOLD && grid.nLayers > HIGH_RAM_LAYER_THRESHOLD;
}

function inferBarrierKind(scenario: ScenarioFileV1): BarrierVisualKind {
  if (scenario.v2Data?.defences.some((d) => d.kind === 'levee')) return 'levee';
  if (scenario.id.toLowerCase().includes('levee')) return 'levee';
  return 'floodwall';
}

/**
 * Extracts InstancedLayers overlay inputs (barriers, gauges, vegetation type/age, and season)
 * from a ScenarioFileV1 so 3D procedural assets stay synchronized with preset/imported scenarios.
 */
export function extractInstancedOverlayFromScenario(
  scenario: ScenarioFileV1,
  seasonOverride?: Season,
): InstancedOverlayConfig {
  const cellCount = scenario.grid.nx * scenario.grid.ny;
  const rasters = scenario.rasters;

  let vegType: Uint8Array | null = null;
  if (rasters.vegTypeRle) {
    vegType = decodeUint8Rle(rasters.vegTypeRle, cellCount, 'rasters.vegTypeRle');
  } else if (rasters.landuseRle) {
    vegType = decodeUint8Rle(rasters.landuseRle, cellCount, 'rasters.landuseRle');
  }

  const vegAge = rasters.vegAgeRle
    ? decodeFloat32Rle(rasters.vegAgeRle, cellCount, 'rasters.vegAgeRle', 0)
    : null;

  const defaultKind = inferBarrierKind(scenario);
  const barriers: BarrierSegmentSpec[] = [];
  if (rasters.barriersX) {
    for (const b of rasters.barriersX) {
      barriers.push({ axis: 'x', x: b.x, y: b.y, crestM: b.crestM, kind: defaultKind });
    }
  }
  if (rasters.barriersY) {
    for (const b of rasters.barriersY) {
      barriers.push({ axis: 'y', x: b.x, y: b.y, crestM: b.crestM, kind: defaultKind });
    }
  }

  const gauges: GaugeMarkerSpec[] = scenario.gauges.map((g) => ({
    id: g.id,
    labelKey: g.labelKey,
    cellsA: g.cellsA,
    cellsB: g.cellsB,
  }));

  return {
    season: seasonOverride ?? scenario.season,
    vegType,
    vegAge,
    barriers,
    gauges,
  };
}

/** Produces a ScenarioFileV1 copy with the active UI season applied for JSON export. */
export function buildExportScenario(scenario: ScenarioFileV1, activeSeason: Season): ScenarioFileV1 {
  if (scenario.season === activeSeason) return scenario;
  return {
    ...scenario,
    season: activeSeason,
  };
}

/** Generates a safe filename for ScenarioFileV1 JSON download. */
export function buildScenarioFilename(scenarioId: string): string {
  const sanitized = scenarioId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${sanitized || 'scenario'}.hydrosim.json`;
}
