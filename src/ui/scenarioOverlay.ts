import { type GridConfig } from '../core/state/arena';
import { type Season } from '../core/state/vegetationSpecs';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from '../io/rasterEncoding';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { type InstancedOverlayConfig } from '../renderer/instancedLayers';
import {
  classifyBarrierFreeboardKind,
  sampleBarrierBankElevationM,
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
  const defenceKindByFace = new Map<string, BarrierVisualKind>();
  const defenceKindByCoord = new Map<string, BarrierVisualKind>();
  for (const def of scenario.v2Data?.defences ?? []) {
    if (def.kind !== 'levee' && def.kind !== 'floodwall' && def.kind !== 'mobile_barrier') continue;
    const visualKind: BarrierVisualKind =
      def.kind === 'mobile_barrier' && def.deployed === false ? 'mobile_barrier_retracted' : def.kind;
    if (def.faces && def.faces.length > 0) {
      for (const f of def.faces) defenceKindByFace.set(`${f.axis}:${f.x}:${f.y}`, visualKind);
    } else if (def.cells) {
      for (const [dx, dy] of def.cells) defenceKindByCoord.set(`${dx}:${dy}`, visualKind);
    }
  }

  const hasRasterBarriers = (rasters.barriersX?.length ?? 0) > 0 || (rasters.barriersY?.length ?? 0) > 0;
  const elevation = hasRasterBarriers
    ? decodeFloat32Base64(rasters.elevationB64, cellCount, 'rasters.elevationB64')
    : null;

  const barriers: BarrierSegmentSpec[] = [];
  const seenBarrierFace = new Set<string>();
  if (rasters.barriersX) {
    for (const b of rasters.barriersX) {
      const key = `x:${b.x}:${b.y}`;
      const baseKind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
      const freeboard = elevation
        ? b.crestM - sampleBarrierBankElevationM(elevation, scenario.grid.nx, scenario.grid.ny, 'x', b.x, b.y)
        : Number.POSITIVE_INFINITY;
      const kind = classifyBarrierFreeboardKind(baseKind, freeboard);
      barriers.push({ axis: 'x', x: b.x, y: b.y, crestM: b.crestM, kind });
      seenBarrierFace.add(key);
    }
  }
  if (rasters.barriersY) {
    for (const b of rasters.barriersY) {
      const key = `y:${b.x}:${b.y}`;
      const baseKind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
      const freeboard = elevation
        ? b.crestM - sampleBarrierBankElevationM(elevation, scenario.grid.nx, scenario.grid.ny, 'y', b.x, b.y)
        : Number.POSITIVE_INFINITY;
      const kind = classifyBarrierFreeboardKind(baseKind, freeboard);
      barriers.push({ axis: 'y', x: b.x, y: b.y, crestM: b.crestM, kind });
      seenBarrierFace.add(key);
    }
  }
  const retentionBasins: Array<{ readonly id: string; readonly cells: readonly (readonly [number, number])[]; readonly excavationDepthM: number }> = [];
  for (const def of scenario.v2Data?.defences ?? []) {
    if (def.kind === 'retention_basin' && def.cells && def.cells.length > 0) {
      retentionBasins.push({ id: def.id, cells: def.cells, excavationDepthM: def.excavationDepthM ?? 1 });
      continue;
    }
    if (def.kind !== 'levee' && def.kind !== 'floodwall' && def.kind !== 'mobile_barrier') continue;
    const visualKind: BarrierVisualKind =
      def.kind === 'mobile_barrier' && def.deployed === false ? 'mobile_barrier_retracted' : def.kind;
    for (const f of def.faces ?? []) {
      const key = `${f.axis}:${f.x}:${f.y}`;
      if (seenBarrierFace.has(key)) continue;
      seenBarrierFace.add(key);
      barriers.push({ axis: f.axis, x: f.x, y: f.y, crestM: f.crestM ?? 0, kind: visualKind, defenceId: def.id });
    }
  }

  const gauges: GaugeMarkerSpec[] = scenario.gauges.map((g) => ({
    id: g.id,
    labelKey: g.labelKey,
    cellsA: g.cellsA,
    cellsB: g.cellsB,
  }));

  const buildings = (scenario.v2Data?.buildings ?? []).map((b) => ({
    id: b.id,
    footprintCells: b.footprintCells,
    floorElevationM: b.floorElevationM,
    stories: b.stories,
    occupancy: b.occupancy,
    structuralState: 'intact' as const,
  }));

  return {
    season: seasonOverride ?? scenario.season,
    vegType,
    vegAge,
    barriers,
    gauges,
    buildings,
    retentionBasins,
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
