import { type Season } from '../../core/state/vegetationSpecs';
import { encodeFloat32Base64, encodeFloat32Rle, encodeUint8Rle } from '../../io/rasterEncoding';
import {
  type DefenceFaceRecordV1,
  type DefenceRecordV1,
  type ScenarioBarrierEntry,
  type ScenarioFileV1,
  type ScenarioV2Data,
} from '../../io/scenarioTypes';
import { cloneDefenceRecord, type EditableScenarioBuffer } from './scenarioSync';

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

  // Persist all 5 budgeted v2 defence kinds (including deployed/removed states) from buf.defences (P0-3).
  const nextDefences: DefenceRecordV1[] = buf.defences.map(cloneDefenceRecord);
  if (leveeFaces.length > 0) {
    nextDefences.push({
      id: 'editor-levees', kind: 'levee',
      crestM: Number.isFinite(maxLeveeCrest) ? maxLeveeCrest : 0, cells: leveeCells, faces: leveeFaces,
    });
  }
  if (wallFaces.length > 0) {
    nextDefences.push({
      id: 'editor-floodwalls', kind: 'floodwall',
      crestM: Number.isFinite(maxWallCrest) ? maxWallCrest : 0, cells: wallCells, faces: wallFaces,
    });
  }

  const hasBuildings = buf.buildings.length > 0;
  const hasSnow = buf.snowInitMm > 0;
  const hasRefElev = baseV2?.snowRefElevationM !== undefined;
  const hasDrainage = buf.drainageMmPerHr > 0 || baseV2?.drainage !== undefined;
  if (!baseV2 && nextDefences.length === 0 && !hasBuildings && !hasSnow && !hasDrainage) return undefined;
  return {
    buildings: buf.buildings.map((b) => ({ ...b, footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const) })),
    defences: nextDefences,
    ...(hasSnow ? { snowInitMm: buf.snowInitMm } : baseV2?.snowInitMm !== undefined ? { snowInitMm: buf.snowInitMm } : {}),
    ...(hasRefElev ? { snowRefElevationM: baseV2.snowRefElevationM } : {}),
    ...(hasDrainage ? { drainage: { capacityMmPerHr: buf.drainageMmPerHr } } : {}),
  };
}

/** Strips active retention-basin excavation offsets from live elevation so re-hydration never double-excavates. */
function buildBaselineElevationForExport(buf: EditableScenarioBuffer): Float32Array {
  const { nx, ny } = buf.grid;
  const maxBasinDepth = new Map<number, number>();
  for (const d of buf.defences) {
    if (d.kind !== 'retention_basin' || !d.cells || !d.excavationDepthM) continue;
    for (const [cx, cy] of d.cells) {
      if (cx < 0 || cx >= nx || cy < 0 || cy >= ny) continue;
      const idx = cy * nx + cx;
      if (d.excavationDepthM > (maxBasinDepth.get(idx) ?? 0)) maxBasinDepth.set(idx, d.excavationDepthM);
    }
  }
  if (maxBasinDepth.size === 0) return buf.elevation;
  const out = new Float32Array(buf.elevation);
  for (const [idx, depth] of maxBasinDepth) out[idx] = Math.fround(out[idx]! + depth);
  return out;
}

/** Restores pre-afforestation vegetation before raster encoding so re-hydration applies afforestation cleanly. */
function buildBaselineVegForExport(buf: EditableScenarioBuffer): {
  landuse: Uint8Array; vegType: Uint8Array; vegAge: Float32Array;
} {
  if (buf.preAfforestationVeg.size === 0) {
    return { landuse: buf.landuse, vegType: buf.vegType, vegAge: buf.vegAge };
  }
  const landuse = new Uint8Array(buf.landuse);
  const vegType = new Uint8Array(buf.vegType);
  const vegAge = new Float32Array(buf.vegAge);
  for (const [idx, prev] of buf.preAfforestationVeg) {
    landuse[idx] = prev.landuse; vegType[idx] = prev.vegType; vegAge[idx] = prev.vegAge;
  }
  return { landuse, vegType, vegAge };
}

/** Materializes a portable ScenarioFileV1 containing all live terrain, soil, veg, defence, building, gauge, BC & storm edits. */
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
  const exportVeg = buf.landuseDirty ? buildBaselineVegForExport(buf) : null;
  const cleanRasters: ScenarioFileV1['rasters'] = {
    ...restRasters,
    elevationB64: buf.terrainDirty
      ? encodeFloat32Base64(buildBaselineElevationForExport(buf))
      : baseScenario.rasters.elevationB64,
    ...(exportVeg
      ? {
          landuseRle: encodeUint8Rle(exportVeg.landuse),
          vegTypeRle: encodeUint8Rle(exportVeg.vegType),
          vegAgeRle: encodeFloat32Rle(exportVeg.vegAge),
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
      ...(baseScenario.provenance?.layerSources ? { layerSources: { ...baseScenario.provenance.layerSources } } : {}),
    },
  };
}
