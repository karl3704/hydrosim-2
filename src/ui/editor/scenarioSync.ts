import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { NO_BARRIER, type GridConfig } from '../../core/state/arena';
import { SOIL_MATERIAL_IDS, type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEG_TYPES, type Season } from '../../core/state/vegetationSpecs';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from '../../io/rasterEncoding';
import { type BuildingRecordV1, type DefenceRecordV1, type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type InstancedOverlayConfig } from '../../renderer/instancedLayers';
import {
  classifyBarrierFreeboardKind,
  sampleBarrierBankElevationM,
  type BarrierSegmentSpec,
  type BarrierVisualKind,
  type GaugeMarkerSpec,
} from '../../renderer/instancedPlacement';
import { type BuildingVisualSpec, type RetentionBasinVisualSpec } from '../../renderer/v2Placements';
import { iterateBrushDiskCells } from '../../worker/brushApplier';
import { type EditorBrushCommand, type RenderFrameTransfer, type V2TelemetrySnapshot } from '../../worker/protocol';
import { cloneDefenceRecord, defenceSpecToRecord, isLegacyEditorBarrierId } from './defenceRecordHelpers';

export { cloneDefenceRecord, defenceSpecToRecord, isLegacyEditorBarrierId };

export interface PreDefenceVegCell {
  readonly landuse: number;
  readonly vegType: number;
  readonly vegAge: number;
}

export interface EditableScenarioBuffer {
  readonly grid: GridConfig;
  readonly elevation: Float32Array;
  readonly landuse: Uint8Array;
  readonly vegType: Uint8Array;
  readonly vegAge: Float32Array;
  readonly soilTemplates: SoilLayerTemplate[];
  readonly soilProfiles: SoilLayerTemplate[][];
  readonly soilProfileIndex: Uint8Array;
  readonly barriers: Map<string, BarrierSegmentSpec>;
  readonly boundaries: BoundarySpec[];
  readonly gauges: GaugeStationSpec[];
  readonly buildings: BuildingRecordV1[];
  readonly defences: DefenceRecordV1[];
  readonly preAfforestationVeg: Map<number, PreDefenceVegCell>;
  snowInitMm: number;
  drainageMmPerHr: number;
  hyetograph: StormHyetograph;
  manualEditsApplied: boolean;
  terrainDirty: boolean;
  landuseDirty: boolean;
  soilDirty: boolean;
}

export interface BufferBrushSyncFlags {
  readonly overlayDirty: boolean;
  readonly scenarioMetaDirty: boolean;
}

const barrierKey = (axis: 'x' | 'y', x: number, y: number): string => `${axis}:${x}:${y}`;

function inferDefaultBarrierKind(scenario: ScenarioFileV1): BarrierVisualKind {
  if (scenario.v2Data?.defences.some((d) => d.kind === 'levee')) return 'levee';
  return scenario.id.toLowerCase().includes('levee') ? 'levee' : 'floodwall';
}

function soilColumnSignature(layers: readonly SoilLayerTemplate[]): string {
  return layers.map((l) => `${l.materialId}:${l.thicknessM}:${l.initialSaturation ?? ''}:${l.porosity ?? ''}:${l.ks ?? ''}`).join('|');
}

/** Decodes a ScenarioFileV1 into an editable main-thread mirror for InstancedLayers & JSON export. */
export function createEditableScenarioBuffer(scenario: ScenarioFileV1): EditableScenarioBuffer {
  const cellCount = scenario.grid.nx * scenario.grid.ny;
  const { rasters } = scenario;
  const elevation = decodeFloat32Base64(rasters.elevationB64, cellCount, 'rasters.elevationB64');
  const landuse = rasters.landuseRle ? decodeUint8Rle(rasters.landuseRle, cellCount, 'rasters.landuseRle') : new Uint8Array(cellCount);
  const vegType = rasters.vegTypeRle ? decodeUint8Rle(rasters.vegTypeRle, cellCount, 'rasters.vegTypeRle') : new Uint8Array(landuse);
  const vegAge = rasters.vegAgeRle ? decodeFloat32Rle(rasters.vegAgeRle, cellCount, 'rasters.vegAgeRle', 0) : new Float32Array(cellCount);
  const soilProfileIndex = rasters.soilProfileIndexRle
    ? decodeUint8Rle(rasters.soilProfileIndexRle, cellCount, 'rasters.soilProfileIndexRle')
    : new Uint8Array(cellCount);

  const defaultKind = inferDefaultBarrierKind(scenario);
  const defenceKindByFace = new Map<string, BarrierVisualKind>();
  const defenceKindByCoord = new Map<string, BarrierVisualKind>();
  for (const def of scenario.v2Data?.defences ?? []) {
    if (def.kind !== 'levee' && def.kind !== 'floodwall' && def.kind !== 'mobile_barrier') continue;
    if (def.faces && def.faces.length > 0) {
      for (const f of def.faces) defenceKindByFace.set(barrierKey(f.axis, f.x, f.y), def.kind);
    } else if (def.cells) {
      for (const [dx, dy] of def.cells) defenceKindByCoord.set(`${dx}:${dy}`, def.kind);
    }
  }
  const barriers = new Map<string, BarrierSegmentSpec>();
  for (const b of rasters.barriersX ?? []) {
    const key = barrierKey('x', b.x, b.y);
    const baseKind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
    const freeboard = b.crestM - sampleBarrierBankElevationM(elevation, scenario.grid.nx, scenario.grid.ny, 'x', b.x, b.y);
    barriers.set(key, { axis: 'x', x: b.x, y: b.y, crestM: b.crestM, kind: classifyBarrierFreeboardKind(baseKind, freeboard) });
  }
  for (const b of rasters.barriersY ?? []) {
    const key = barrierKey('y', b.x, b.y);
    const baseKind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
    const freeboard = b.crestM - sampleBarrierBankElevationM(elevation, scenario.grid.nx, scenario.grid.ny, 'y', b.x, b.y);
    barriers.set(key, { axis: 'y', x: b.x, y: b.y, crestM: b.crestM, kind: classifyBarrierFreeboardKind(baseKind, freeboard) });
  }

  const defences = (scenario.v2Data?.defences ?? [])
    .filter((d) => !isLegacyEditorBarrierId(d.id))
    .map(cloneDefenceRecord);

  return {
    grid: { ...scenario.grid }, elevation, landuse, vegType, vegAge,
    soilTemplates: scenario.soilTemplates.map((l) => ({ ...l })),
    soilProfiles: (scenario.soilProfiles ?? []).map((col) => col.map((l) => ({ ...l }))),
    soilProfileIndex, barriers,
    boundaries: scenario.boundaries.map((b) => ({ ...b, ...(b.series ? { series: b.series.map((pt) => ({ ...pt })) } : {}) })),
    gauges: scenario.gauges.map((g) => ({ ...g, cellsA: [g.cellsA[0], g.cellsA[1]] as const, cellsB: [g.cellsB[0], g.cellsB[1]] as const })),
    buildings: (scenario.v2Data?.buildings ?? []).map((b) => ({ ...b, footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const) })),
    defences, preAfforestationVeg: new Map(),
    snowInitMm: scenario.v2Data?.snowInitMm ?? 0,
    drainageMmPerHr: scenario.v2Data?.drainage?.capacityMmPerHr ?? 0,
    hyetograph: { segments: scenario.hyetograph.segments.map((s) => ({ ...s })) },
    manualEditsApplied: scenario.provenance?.manualEditsApplied ?? false,
    terrainDirty: false, landuseDirty: false, soilDirty: false,
  };
}

/** Mirrors authoritative terrain elevation/landuse transferred from the Worker when terrainRevision changes. */
export function syncBufferFromFrame(buf: EditableScenarioBuffer, frame: RenderFrameTransfer): void {
  const cellCount = buf.grid.nx * buf.grid.ny;
  if (frame.elevation && frame.elevation.length === cellCount) buf.elevation.set(frame.elevation);
  if (frame.landuse && frame.landuse.length === cellCount) buf.landuse.set(frame.landuse);
}

function findOrRegisterSoilProfileIndex(buf: EditableScenarioBuffer, layers: readonly SoilLayerTemplate[]): number {
  const targetSig = soilColumnSignature(layers);
  if (soilColumnSignature(buf.soilTemplates) === targetSig) return 0;
  for (let i = 0; i < buf.soilProfiles.length; i++) {
    if (soilColumnSignature(buf.soilProfiles[i]!) === targetSig) return i + 1;
  }
  if (buf.soilProfiles.length >= 255) throw new RangeError('Maximum of 255 custom soil profiles exceeded.');
  buf.soilProfiles.push(layers.map((l) => ({ ...l })));
  return buf.soilProfiles.length;
}

function syncLanduseTopsoilProfile(
  buf: EditableScenarioBuffer,
  idx: number,
  isUrban: boolean,
  remapCache: Map<number, number>,
): void {
  const curIdx = buf.soilProfileIndex[idx] ?? 0;
  let nextIdx = remapCache.get(curIdx);
  if (nextIdx === undefined) {
    const col = curIdx === 0 ? buf.soilTemplates : buf.soilProfiles[curIdx - 1];
    if (!col || col.length === 0) {
      remapCache.set(curIdx, curIdx);
      return;
    }
    const topMat = col[0]!.materialId;
    if (isUrban && topMat !== SOIL_MATERIAL_IDS.URBAN_SEALED) {
      const sealedCol = col.map((l, i) => (i === 0 ? { materialId: SOIL_MATERIAL_IDS.URBAN_SEALED, thicknessM: l.thicknessM } : { ...l }));
      nextIdx = findOrRegisterSoilProfileIndex(buf, sealedCol);
    } else if (!isUrban && topMat === SOIL_MATERIAL_IDS.URBAN_SEALED) {
      const loamCol = col.map((l, i) => (i === 0 ? { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: l.thicknessM } : { ...l }));
      nextIdx = findOrRegisterSoilProfileIndex(buf, loamCol);
    } else {
      nextIdx = curIdx;
    }
    remapCache.set(curIdx, nextIdx);
  }
  if (nextIdx !== curIdx) {
    buf.soilProfileIndex[idx] = nextIdx;
    buf.soilDirty = true;
  }
}

/** Mirrors an EditorBrushCommand into the main-thread buffer for immediate 3D overlay sync & JSON export. */
export function applyBrushToScenarioBuffer(
  buf: EditableScenarioBuffer, brush: EditorBrushCommand, barrierKind: BarrierVisualKind = 'floodwall',
): BufferBrushSyncFlags {
  const { nx, ny } = buf.grid;
  buf.manualEditsApplied = true;
  switch (brush.kind) {
    case 'raise_lower': case 'smooth': case 'carve_river':
      buf.terrainDirty = true;
      return { overlayDirty: false, scenarioMetaDirty: false };
    case 'paint_soil': {
      const pIdx = findOrRegisterSoilProfileIndex(buf, brush.layers);
      iterateBrushDiskCells(nx, ny, brush.centerX, brush.centerY, brush.radiusCells, (_x, _y, idx) => { buf.soilProfileIndex[idx] = pIdx; });
      buf.soilDirty = true;
      return { overlayDirty: false, scenarioMetaDirty: false };
    }
    case 'paint_landuse': {
      const lu = brush.landuseId & 0xff;
      const age = Math.max(0, brush.vegAgeYears);
      const isUrban = brush.vegType === VEG_TYPES.URBAN;
      const soilRemap = new Map<number, number>();
      iterateBrushDiskCells(nx, ny, brush.centerX, brush.centerY, brush.radiusCells, (_x, _y, idx) => {
        buf.landuse[idx] = lu; buf.vegType[idx] = brush.vegType; buf.vegAge[idx] = age;
        syncLanduseTopsoilProfile(buf, idx, isUrban, soilRemap);
        if (buf.preAfforestationVeg.has(idx)) buf.preAfforestationVeg.set(idx, { landuse: lu, vegType: brush.vegType, vegAge: age });
      });
      buf.landuseDirty = true;
      return { overlayDirty: true, scenarioMetaDirty: false };
    }
    case 'place_source': buf.boundaries.push(brush.boundary); return { overlayDirty: false, scenarioMetaDirty: true };
    case 'place_gauge': buf.gauges.push(brush.gauge); return { overlayDirty: true, scenarioMetaDirty: true };
    case 'draw_barrier': {
      const key = barrierKey(brush.axis, brush.x, brush.y);
      if (brush.crestM <= NO_BARRIER) buf.barriers.delete(key);
      else buf.barriers.set(key, { axis: brush.axis, x: brush.x, y: brush.y, crestM: Math.fround(brush.crestM), kind: barrierKind });
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
    case 'place_building': {
      const next: BuildingRecordV1 = {
        id: brush.buildingId, footprintCells: brush.cells.map(([x, y]) => [x, y] as const),
        floorElevationM: brush.floorElevationM ?? 0, stories: brush.stories ?? 2, occupancy: brush.occupancy ?? 'residential',
      };
      const idx = buf.buildings.findIndex((b) => b.id === brush.buildingId);
      if (idx >= 0) buf.buildings[idx] = next; else buf.buildings.push(next);
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
    case 'remove_building': {
      const idx = buf.buildings.findIndex((b) => b.id === brush.buildingId);
      if (idx >= 0) buf.buildings.splice(idx, 1);
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
    case 'apply_defence': {
      const rec = defenceSpecToRecord(brush.defence);
      const idx = buf.defences.findIndex((d) => d.id === rec.id);
      if (idx >= 0) buf.defences[idx] = rec; else buf.defences.push(rec);
      if (brush.defence.kind === 'afforestation') {
        const age = Math.max(0, brush.defence.vegAgeYears ?? 15);
        const vt = brush.defence.vegType ?? 5;
        for (const [cx, cy] of brush.defence.cells) {
          if (cx >= 0 && cx < nx && cy >= 0 && cy < ny) {
            const i = cy * nx + cx;
            if (!buf.preAfforestationVeg.has(i)) {
              buf.preAfforestationVeg.set(i, { landuse: buf.landuse[i]!, vegType: buf.vegType[i]!, vegAge: buf.vegAge[i]! });
            }
            buf.landuse[i] = vt; buf.vegType[i] = vt; buf.vegAge[i] = age;
          }
        }
      }
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
    case 'remove_defence': {
      const idx = buf.defences.findIndex((d) => d.id === brush.defenceId);
      if (idx >= 0) {
        const removed = buf.defences.splice(idx, 1)[0]!;
        if (removed.kind === 'afforestation') {
          for (const [cellIdx, prev] of buf.preAfforestationVeg) {
            buf.landuse[cellIdx] = prev.landuse; buf.vegType[cellIdx] = prev.vegType; buf.vegAge[cellIdx] = prev.vegAge;
          }
          for (const d of buf.defences) {
            if (d.kind !== 'afforestation' || !d.cells) continue;
            const vt = d.vegType ?? 5; const age = d.vegAgeYears ?? 15;
            for (const [cx, cy] of d.cells) {
              const i = cy * nx + cx; buf.landuse[i] = vt; buf.vegType[i] = vt; buf.vegAge[i] = age;
            }
          }
        }
      }
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
    case 'toggle_mobile_barrier': {
      const idx = buf.defences.findIndex((d) => d.id === brush.defenceId);
      if (idx >= 0) {
        const cur = buf.defences[idx]!;
        const prevDep = cur.deployed ?? true;
        const prevCount = cur.deploymentCount ?? (prevDep ? 1 : 0);
        buf.defences[idx] = { ...cur, deployed: brush.deployed, deploymentCount: !prevDep && brush.deployed ? prevCount + 1 : prevCount };
      }
      return { overlayDirty: true, scenarioMetaDirty: true };
    }
  }
}

/** Produces an InstancedOverlayConfig synchronized with live manual edits & Worker v2 state. */
export function buildInstancedOverlayFromBuffer(
  buf: EditableScenarioBuffer, season: Season, v2?: V2TelemetrySnapshot | null,
): InstancedOverlayConfig {
  const gauges: GaugeMarkerSpec[] = buf.gauges.map((g) => ({ id: g.id, labelKey: g.labelKey, cellsA: g.cellsA, cellsB: g.cellsB }));
  const mergedBarriers = new Map<string, BarrierSegmentSpec>(buf.barriers);
  const retentionBasins: RetentionBasinVisualSpec[] = [];
  const defList = v2 ? v2.defences : buf.defences;

  for (const def of defList) {
    if (def.kind === 'floodwall' || def.kind === 'levee' || def.kind === 'mobile_barrier') {
      const deployed = def.deployed ?? true;
      const kind: BarrierVisualKind = def.kind === 'mobile_barrier' ? (deployed ? 'mobile_barrier' : 'mobile_barrier_retracted') : def.kind;
      for (const f of def.faces ?? []) {
        mergedBarriers.set(barrierKey(f.axis, f.x, f.y), { axis: f.axis, x: f.x, y: f.y, crestM: f.crestM ?? 0, kind, defenceId: def.id });
      }
    } else if (def.kind === 'retention_basin' && def.cells && def.cells.length > 0) {
      retentionBasins.push({ id: def.id, cells: def.cells, excavationDepthM: def.excavationDepthM ?? 1 });
    }
  }

  const buildings: BuildingVisualSpec[] = v2
    ? v2.buildings.map((b) => ({ id: b.id, footprintCells: b.footprintCells, floorElevationM: b.floorElevationM, stories: b.stories, occupancy: b.occupancy, structuralState: b.structuralState }))
    : buf.buildings.map((b) => ({ id: b.id, footprintCells: b.footprintCells, floorElevationM: b.floorElevationM, stories: b.stories, occupancy: b.occupancy, structuralState: 'intact' }));
  return { season, vegType: buf.vegType, vegAge: buf.vegAge, barriers: Array.from(mergedBarriers.values()), gauges, buildings, retentionBasins };
}
