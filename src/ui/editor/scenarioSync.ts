import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { NO_BARRIER, type GridConfig } from '../../core/state/arena';
import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { type Season } from '../../core/state/vegetationSpecs';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from '../../io/rasterEncoding';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type InstancedOverlayConfig } from '../../renderer/instancedLayers';
import {
  type BarrierSegmentSpec,
  type BarrierVisualKind,
  type GaugeMarkerSpec,
} from '../../renderer/instancedPlacement';
import { iterateBrushDiskCells } from '../../worker/brushApplier';
import { type EditorBrushCommand, type RenderFrameTransfer } from '../../worker/protocol';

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
  return layers
    .map((l) => `${l.materialId}:${l.thicknessM}:${l.initialSaturation ?? ''}:${l.porosity ?? ''}:${l.ks ?? ''}`)
    .join('|');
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
    if (def.kind !== 'levee' && def.kind !== 'floodwall') continue;
    if (def.faces && def.faces.length > 0) {
      for (const f of def.faces) defenceKindByFace.set(barrierKey(f.axis, f.x, f.y), def.kind);
    } else {
      for (const [dx, dy] of def.cells) defenceKindByCoord.set(`${dx}:${dy}`, def.kind);
    }
  }
  const barriers = new Map<string, BarrierSegmentSpec>();
  for (const b of rasters.barriersX ?? []) {
    const key = barrierKey('x', b.x, b.y);
    const kind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
    barriers.set(key, { axis: 'x', x: b.x, y: b.y, crestM: b.crestM, kind });
  }
  for (const b of rasters.barriersY ?? []) {
    const key = barrierKey('y', b.x, b.y);
    const kind = defenceKindByFace.get(key) ?? defenceKindByCoord.get(`${b.x}:${b.y}`) ?? defaultKind;
    barriers.set(key, { axis: 'y', x: b.x, y: b.y, crestM: b.crestM, kind });
  }

  return {
    grid: { ...scenario.grid },
    elevation,
    landuse,
    vegType,
    vegAge,
    soilTemplates: scenario.soilTemplates.map((l) => ({ ...l })),
    soilProfiles: (scenario.soilProfiles ?? []).map((col) => col.map((l) => ({ ...l }))),
    soilProfileIndex,
    barriers,
    boundaries: scenario.boundaries.map((b) => ({ ...b, ...(b.series ? { series: b.series.map((pt) => ({ ...pt })) } : {}) })),
    gauges: scenario.gauges.map((g) => ({ ...g, cellsA: [g.cellsA[0], g.cellsA[1]] as const, cellsB: [g.cellsB[0], g.cellsB[1]] as const })),
    hyetograph: { segments: scenario.hyetograph.segments.map((s) => ({ ...s })) },
    manualEditsApplied: scenario.provenance?.manualEditsApplied ?? false,
    terrainDirty: false,
    landuseDirty: false,
    soilDirty: false,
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
  if (buf.soilProfiles.length >= 255) {
    throw new RangeError('Maximum of 255 custom soil profiles exceeded.');
  }
  buf.soilProfiles.push(layers.map((l) => ({ ...l })));
  return buf.soilProfiles.length;
}

/** Mirrors an EditorBrushCommand into the main-thread buffer for immediate 3D overlay sync & JSON export. */
export function applyBrushToScenarioBuffer(
  buf: EditableScenarioBuffer,
  brush: EditorBrushCommand,
  barrierKind: BarrierVisualKind = 'floodwall',
): BufferBrushSyncFlags {
  const { nx, ny } = buf.grid;
  buf.manualEditsApplied = true;

  switch (brush.kind) {
    case 'raise_lower':
    case 'smooth':
    case 'carve_river':
      buf.terrainDirty = true;
      return { overlayDirty: false, scenarioMetaDirty: false };

    case 'paint_soil': {
      const pIdx = findOrRegisterSoilProfileIndex(buf, brush.layers);
      iterateBrushDiskCells(nx, ny, brush.centerX, brush.centerY, brush.radiusCells, (_x, _y, idx) => {
        buf.soilProfileIndex[idx] = pIdx;
      });
      buf.soilDirty = true;
      return { overlayDirty: false, scenarioMetaDirty: false };
    }

    case 'paint_landuse': {
      const lu = brush.landuseId & 0xff;
      const age = Math.max(0, brush.vegAgeYears);
      iterateBrushDiskCells(nx, ny, brush.centerX, brush.centerY, brush.radiusCells, (_x, _y, idx) => {
        buf.landuse[idx] = lu;
        buf.vegType[idx] = brush.vegType;
        buf.vegAge[idx] = age;
      });
      buf.landuseDirty = true;
      return { overlayDirty: true, scenarioMetaDirty: false };
    }

    case 'place_source':
      buf.boundaries.push(brush.boundary);
      return { overlayDirty: false, scenarioMetaDirty: true };

    case 'place_gauge':
      buf.gauges.push(brush.gauge);
      return { overlayDirty: true, scenarioMetaDirty: true };

    case 'draw_barrier': {
      const key = barrierKey(brush.axis, brush.x, brush.y);
      if (brush.crestM <= NO_BARRIER) buf.barriers.delete(key);
      else buf.barriers.set(key, { axis: brush.axis, x: brush.x, y: brush.y, crestM: Math.fround(brush.crestM), kind: barrierKind });
      return { overlayDirty: true, scenarioMetaDirty: true };
    }

    case 'place_building':
      return { overlayDirty: false, scenarioMetaDirty: false };

    case 'apply_defence':
      if (brush.defence.kind === 'retention_basin') buf.terrainDirty = true;
      if (brush.defence.kind === 'afforestation') buf.landuseDirty = true;
      return { overlayDirty: true, scenarioMetaDirty: true };

    case 'remove_defence':
    case 'toggle_mobile_barrier':
      buf.terrainDirty = true;
      return { overlayDirty: true, scenarioMetaDirty: true };
  }
}

/** Produces an InstancedOverlayConfig synchronized with all live manual edits. */
export function buildInstancedOverlayFromBuffer(buf: EditableScenarioBuffer, season: Season): InstancedOverlayConfig {
  const gauges: GaugeMarkerSpec[] = buf.gauges.map((g) => ({ id: g.id, labelKey: g.labelKey, cellsA: g.cellsA, cellsB: g.cellsB }));
  return { season, vegType: buf.vegType, vegAge: buf.vegAge, barriers: Array.from(buf.barriers.values()), gauges };
}
