import { type BuildingStructuralState } from '../core/v2/buildingRegistry';
import { type BuildingRecordV1 } from '../io/scenarioTypes';
import { type BuildingVisualSpec } from '../renderer/v2Placements';

/** Scenario record or Worker snapshot → renderer building spec (real outline + height when present, Session 28.2). */
export function toBuildingVisualSpec(
  b: Pick<BuildingRecordV1, 'id' | 'footprintCells' | 'floorElevationM' | 'stories' | 'occupancy' | 'outlineM' | 'heightM'>,
  structuralState: BuildingStructuralState,
): BuildingVisualSpec {
  return {
    id: b.id, footprintCells: b.footprintCells, floorElevationM: b.floorElevationM, stories: b.stories,
    occupancy: b.occupancy, structuralState,
    ...(b.outlineM !== undefined ? { outlineM: b.outlineM } : {}),
    ...(b.heightM !== undefined ? { heightM: b.heightM } : {}),
  };
}
