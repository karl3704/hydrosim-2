import { type BoundaryType } from '../../core/engine/computeBackend';
import { MAX_SUBSURFACE_LAYERS, MIN_SUBSURFACE_LAYERS } from '../../core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
  SOIL_MATERIAL_IDS,
  SOIL_MATERIALS,
  type SoilLayerTemplate,
  type SoilMaterialId,
} from '../../core/state/soilProfiles';
import { VEG_TYPES, type VegTypeId } from '../../core/state/vegetationSpecs';
import { type BuildingOccupancy } from '../../core/v2/buildingRegistry';
import { ALL_DEFENCE_KINDS, type DefenceKind } from '../../core/v2/defences';
import { type BarrierVisualKind } from '../../renderer/instancedPlacement';

export type EditorToolId =
  | 'navigate'
  | 'raise_lower'
  | 'smooth'
  | 'carve_river'
  | 'paint_soil'
  | 'paint_landuse'
  | 'place_source'
  | 'place_gauge'
  | 'draw_barrier'
  | 'place_building'
  | 'place_defence';

export const EDITOR_TOOL_IDS: readonly EditorToolId[] = Object.freeze([
  'navigate',
  'raise_lower',
  'smooth',
  'carve_river',
  'paint_soil',
  'paint_landuse',
  'place_source',
  'place_gauge',
  'draw_barrier',
  'place_building',
  'place_defence',
]);

export const BUILDING_OCCUPANCY_OPTIONS: readonly BuildingOccupancy[] = Object.freeze([
  'residential',
  'commercial',
  'industrial',
  'infrastructure',
]);

export const DEFENCE_KIND_OPTIONS: readonly DefenceKind[] = ALL_DEFENCE_KINDS;

export type RaiseLowerMode = 'raise' | 'lower';
export type SourceSideOption = 'auto' | 'N' | 'S' | 'E' | 'W';
export type SoilPresetId = 'alluvialValley' | 'clayHillslope' | 'urbanCatchment' | 'peatWetland';

export const SOIL_PRESET_IDS: readonly SoilPresetId[] = Object.freeze([
  'alluvialValley',
  'clayHillslope',
  'urbanCatchment',
  'peatWetland',
]);

export const BOUNDARY_TYPE_OPTIONS: readonly BoundaryType[] = Object.freeze([
  'inflow',
  'fixed_stage',
  'open',
  'free_outfall',
  'wall',
]);

export const SOURCE_SIDE_OPTIONS: readonly SourceSideOption[] = Object.freeze([
  'auto',
  'N',
  'S',
  'E',
  'W',
]);

export const MIN_BRUSH_RADIUS_CELLS = 1;
export const MAX_BRUSH_RADIUS_CELLS = 24;

export interface EditorBrushConfig {
  readonly activeTool: EditorToolId;
  readonly radiusCells: number;
  readonly raiseLowerMode: RaiseLowerMode;
  readonly deltaM: number;
  readonly smoothStrength: number;
  readonly carveDepthM: number;
  readonly soilLayers: readonly SoilLayerTemplate[];
  readonly vegType: VegTypeId;
  readonly vegAgeYears: number;
  readonly sourceSide: SourceSideOption;
  readonly sourceType: BoundaryType;
  readonly sourceSpanCells: number;
  readonly sourceValue: number;
  readonly gaugeSpanCells: number;
  readonly gaugeLabel: string;
  readonly gaugePendingStart: readonly [number, number] | null;
  readonly barrierHeightM: number;
  readonly barrierKind: BarrierVisualKind;
  readonly barrierErase: boolean;
  readonly buildingOccupancy: BuildingOccupancy;
  readonly buildingStories: number;
  readonly buildingFootprintSize: 1 | 2 | 3;
  readonly defenceKind: DefenceKind;
  readonly defenceHeightM: number;
  readonly defenceExcavationM: number;
  readonly defencePendingStart: readonly [number, number] | null;
}

const PEAT_WETLAND_LAYERS: readonly SoilLayerTemplate[] = Object.freeze([
  { materialId: SOIL_MATERIAL_IDS.PEAT, thicknessM: 0.3, initialSaturation: 0.85 },
  { materialId: SOIL_MATERIAL_IDS.PEAT, thicknessM: 0.5, initialSaturation: 0.9 },
  { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.7, initialSaturation: 0.92 },
  { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 1.0, initialSaturation: 0.95 },
  { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 1.5, initialSaturation: 0.95 },
  { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.5, initialSaturation: 0.5 },
]);

/** Clamps a soil layer count to the valid core range [5, 10]. */
export function clampSoilLayerCount(nLayers: number): number {
  if (!Number.isFinite(nLayers)) return 6;
  return Math.max(MIN_SUBSURFACE_LAYERS, Math.min(MAX_SUBSURFACE_LAYERS, Math.round(nLayers)));
}

/** Ensures a single soil layer template has valid materialId, thicknessM, and saturation. */
export function sanitizeSoilLayer(layer: SoilLayerTemplate): SoilLayerTemplate {
  const matId = Number.isInteger(layer.materialId) && layer.materialId >= 0 && layer.materialId < SOIL_MATERIALS.length
    ? (layer.materialId as SoilMaterialId)
    : SOIL_MATERIAL_IDS.LOAM;
  const mat = SOIL_MATERIALS[matId]!;
  const thicknessM = Number.isFinite(layer.thicknessM)
    ? Math.max(0.02, Math.min(20, Math.round(layer.thicknessM * 100) / 100))
    : 0.5;
  const defaultSat = mat.porosity > mat.residualTheta
    ? Math.max(0, Math.min(1, (mat.fieldCapacity - mat.residualTheta) / (mat.porosity - mat.residualTheta)))
    : 0.5;
  const initialSaturation = layer.initialSaturation !== undefined && Number.isFinite(layer.initialSaturation)
    ? Math.max(0, Math.min(1, Math.round(layer.initialSaturation * 1000) / 1000))
    : Math.round(defaultSat * 1000) / 1000;
  return {
    materialId: matId,
    thicknessM,
    initialSaturation,
  };
}

/**
 * Adapts any soil column template array to match the active grid's nLayers (5..10).
 * Keeps surface crust/topsoil and bedrock bottom anchored while trimming or interpolating mid-layers.
 */
export function adaptSoilLayersToCount(
  source: readonly SoilLayerTemplate[],
  targetCount: number,
): SoilLayerTemplate[] {
  const count = clampSoilLayerCount(targetCount);
  const base = source.length > 0 ? source.map(sanitizeSoilLayer) : DEFAULT_SOIL_PROFILES.alluvialValley!.layers.map(sanitizeSoilLayer);
  if (base.length === count) return base;

  const result: SoilLayerTemplate[] = [];
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0 : (i / (count - 1)) * (base.length - 1);
    const srcIdx = Math.min(base.length - 1, Math.round(t));
    result.push({ ...base[srcIdx]! });
  }
  return result;
}

/** Builds a named soil profile preset adapted to nLayers (5..10). */
export function buildSoilPresetLayers(presetId: SoilPresetId, nLayers: number): SoilLayerTemplate[] {
  if (presetId === 'peatWetland') return adaptSoilLayersToCount(PEAT_WETLAND_LAYERS, nLayers);
  const profile = DEFAULT_SOIL_PROFILES[presetId] ?? DEFAULT_SOIL_PROFILES.alluvialValley!;
  return adaptSoilLayersToCount(profile.layers, nLayers);
}

/** Returns true when a tool paints continuously across pointer drags. */
export function isDragPaintTool(tool: EditorToolId): boolean {
  return (
    tool === 'raise_lower' ||
    tool === 'smooth' ||
    tool === 'carve_river' ||
    tool === 'paint_soil' ||
    tool === 'paint_landuse' ||
    tool === 'draw_barrier'
  );
}

/** Returns the terrain hover preview radius [cells] for the active editor tool. */
export function getToolPreviewRadius(config: EditorBrushConfig): number {
  switch (config.activeTool) {
    case 'raise_lower':
    case 'smooth':
    case 'carve_river':
    case 'paint_soil':
    case 'paint_landuse':
      return Math.max(MIN_BRUSH_RADIUS_CELLS, config.radiusCells);
    case 'place_building':
      return Math.max(0.5, config.buildingFootprintSize * 0.6);
    case 'place_defence':
      return config.defenceKind === 'retention_basin' || config.defenceKind === 'afforestation'
        ? Math.max(MIN_BRUSH_RADIUS_CELLS, config.radiusCells)
        : 0.5;
    default:
      return 0.5;
  }
}

export function createDefaultEditorConfig(nLayers = 6): EditorBrushConfig {
  return {
    activeTool: 'navigate',
    radiusCells: 6,
    raiseLowerMode: 'raise',
    deltaM: 0.8,
    smoothStrength: 0.45,
    carveDepthM: 0.7,
    soilLayers: buildSoilPresetLayers('alluvialValley', nLayers),
    vegType: VEG_TYPES.DECIDUOUS_FOREST,
    vegAgeYears: 25,
    sourceSide: 'auto',
    sourceType: 'inflow',
    sourceSpanCells: 8,
    sourceValue: 12,
    gaugeSpanCells: 10,
    gaugeLabel: '',
    gaugePendingStart: null,
    barrierHeightM: 2.0,
    barrierKind: 'floodwall',
    barrierErase: false,
    buildingOccupancy: 'residential',
    buildingStories: 2,
    buildingFootprintSize: 3,
    defenceKind: 'floodwall',
    defenceHeightM: 2.0,
    defenceExcavationM: 2.0,
    defencePendingStart: null,
  };
}
