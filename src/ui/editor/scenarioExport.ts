import { type Season } from '../../core/state/vegetationSpecs';
import { encodeFloat32Base64, encodeFloat32Rle, encodeUint8Rle } from '../../io/rasterEncoding';
import {
  type DefenceFaceRecordV1,
  type DefenceRecordV1,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
  type ScenarioV2Data,
} from '../../io/scenarioTypes';
import { type EditableScenarioBuffer } from './scenarioSync';

function buildExportV2Data(buf: EditableScenarioBuffer, baseV2?: ScenarioV2Data): ScenarioV2Data | undefined {
  const leveeCells: Array<readonly [number, number]> = [];
  const leveeFaces: DefenceFaceRecordV1[] = [];
  const wallCells: Array<readonly [number, number]> = [];
  const wallFaces: DefenceFaceRecordV1[] = [];
  let maxLeveeCrest = Number.NEGATIVE_INFINITY;
  let maxWallCrest = Number.NEGATIVE_INFINITY;
  for (const b of buf.barriers.values()) {
    if (b.kind === 'levee') {
      leveeCells.push([b.x, b.y]);
      leveeFaces.push({ axis: b.axis, x: b.x, y: b.y, crestM: b.crestM });
      if (b.crestM > maxLeveeCrest) maxLeveeCrest = b.crestM;
    } else {
      wallCells.push([b.x, b.y]);
      wallFaces.push({ axis: b.axis, x: b.x, y: b.y, crestM: b.crestM });
      if (b.crestM > maxWallCrest) maxWallCrest = b.crestM;
    }
  }
  const preserved = (baseV2?.defences ?? []).filter((d) => !d.id.startsWith('editor-'));
  const nextDefences: DefenceRecordV1[] = [...preserved];
  if (leveeFaces.length > 0) {
    nextDefences.push({
      id: 'editor-levees',
      kind: 'levee',
      crestM: Number.isFinite(maxLeveeCrest) ? maxLeveeCrest : 0,
      cells: leveeCells,
      faces: leveeFaces,
    });
  }
  if (wallFaces.length > 0) {
    nextDefences.push({
      id: 'editor-floodwalls',
      kind: 'floodwall',
      crestM: Number.isFinite(maxWallCrest) ? maxWallCrest : 0,
      cells: wallCells,
      faces: wallFaces,
    });
  }
  const hasBuildings = buf.buildings.length > 0;
  const hasSnow = buf.snowInitMm > 0;
  if (!baseV2 && nextDefences.length === 0 && !hasBuildings && !hasSnow) return undefined;
  return {
    buildings: buf.buildings.map((b) => ({ ...b, footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const) })),
    defences: nextDefences,
    ...(hasSnow ? { snowInitMm: buf.snowInitMm } : baseV2?.snowInitMm !== undefined ? { snowInitMm: baseV2.snowInitMm } : {}),
  };
}

/** Materializes a portable ScenarioFileV1 containing all live terrain, soil, veg, barrier, gauge, BC & storm edits. */
export function materializeScenarioFromBuffer(
  buf: EditableScenarioBuffer,
  baseScenario: ScenarioFileV1,
  activeSeason: Season,
): ScenarioFileV1 {
  const barriersX: ScenarioBarrierEntry[] = [];
  const barriersY: ScenarioBarrierEntry[] = [];
  for (const b of buf.barriers.values()) {
    if (b.axis === 'x') barriersX.push({ x: b.x, y: b.y, crestM: b.crestM });
    else barriersY.push({ x: b.x, y: b.y, crestM: b.crestM });
  }

  const { barriersX: _prevX, barriersY: _prevY, ...restRasters } = baseScenario.rasters;
  const cleanRasters: ScenarioFileV1['rasters'] = {
    ...restRasters,
    elevationB64: buf.terrainDirty ? encodeFloat32Base64(buf.elevation) : baseScenario.rasters.elevationB64,
    ...(buf.landuseDirty
      ? {
          landuseRle: encodeUint8Rle(buf.landuse),
          vegTypeRle: encodeUint8Rle(buf.vegType),
          vegAgeRle: encodeFloat32Rle(buf.vegAge),
        }
      : {}),
    ...(buf.soilDirty && buf.soilProfiles.length > 0
      ? { soilProfileIndexRle: encodeUint8Rle(buf.soilProfileIndex) }
      : {}),
    ...(barriersX.length > 0 ? { barriersX } : {}),
    ...(barriersY.length > 0 ? { barriersY } : {}),
  };

  const v2Data = buildExportV2Data(buf, baseScenario.v2Data);

  return {
    ...baseScenario,
    season: activeSeason,
    soilTemplates: buf.soilTemplates.map((l) => ({ ...l })),
    ...(buf.soilProfiles.length > 0
      ? { soilProfiles: buf.soilProfiles.map((col) => col.map((l) => ({ ...l }))) }
      : {}),
    rasters: cleanRasters,
    boundaries: buf.boundaries.map((b) => ({
      ...b,
      ...(b.series ? { series: b.series.map((pt) => ({ ...pt })) } : {}),
    })),
    gauges: buf.gauges.map((g) => ({
      ...g,
      cellsA: [g.cellsA[0], g.cellsA[1]] as const,
      cellsB: [g.cellsB[0], g.cellsB[1]] as const,
    })),
    hyetograph: { segments: buf.hyetograph.segments.map((s) => ({ ...s })) },
    ...(v2Data ? { v2Data } : {}),
    provenance: {
      source: baseScenario.provenance?.source ?? 'procedural',
      ...(baseScenario.provenance?.crs ? { crs: baseScenario.provenance.crs } : {}),
      manualEditsApplied: buf.manualEditsApplied,
    },
  };
}
