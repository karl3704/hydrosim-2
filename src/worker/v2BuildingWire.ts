import { type BuildingState } from '../core/v2/buildingValidation';
import { type V2BuildingSnapshot, type V2BuildingUpdate, type V2TelemetryWire } from './protocolFrame';

/**
 * Worker-side encoder for the building part of the v2 wire snapshot: the full list (with footprints) once
 * per load or building add/remove, afterwards only the buildings whose live state changed.
 */
export class BuildingWireTracker {
  private readonly lastSent = new Map<number, V2BuildingUpdate>();
  private needFull = true;

  /** Forces the next snapshot to carry the full list (load, add/remove, or a fresh SCENARIO_LOADED). */
  markFull(): void { this.needFull = true; }

  encode(buildings: readonly BuildingState[], nx: number, forceFull = false): V2TelemetryWire['buildings'] {
    let full = forceFull || this.needFull || buildings.length !== this.lastSent.size;
    if (!full) {
      for (const b of buildings) {
        if (!this.lastSent.has(b.id)) { full = true; break; }
      }
    }
    if (full) {
      this.needFull = false;
      this.lastSent.clear();
      for (const b of buildings) this.lastSent.set(b.id, liveFields(b));
      return { full: buildings.map((b) => toSnapshot(b, nx)) };
    }
    const updates: V2BuildingUpdate[] = [];
    for (const b of buildings) {
      const last = this.lastSent.get(b.id)!;
      if (last.structuralState === b.structuralState && last.cellarVolumeM3 === b.cellarVolumeM3 &&
        last.cellarCapacityM3 === b.cellarCapacityM3 && last.maxFloodLoad === b.maxFloodLoad) continue;
      const next = liveFields(b);
      this.lastSent.set(b.id, next);
      updates.push(next);
    }
    return updates.length > 0 ? { updates } : {};
  }
}

function liveFields(b: BuildingState): V2BuildingUpdate {
  return {
    id: b.id, structuralState: b.structuralState, cellarVolumeM3: b.cellarVolumeM3,
    cellarCapacityM3: b.cellarCapacityM3, maxFloodLoad: b.maxFloodLoad,
  };
}

function toSnapshot(b: BuildingState, nx: number): V2BuildingSnapshot {
  const footprintCells: Array<readonly [number, number]> = new Array(b.footprintIndices.length);
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const idx = b.footprintIndices[i]!;
    const x = idx % nx;
    footprintCells[i] = [x, (idx - x) / nx] as const;
  }
  return {
    id: b.id, occupancy: b.occupancy, stories: b.stories, floorElevationM: b.floorElevationM,
    footprintCells, structuralState: b.structuralState, cellarVolumeM3: b.cellarVolumeM3,
    cellarCapacityM3: b.cellarCapacityM3, maxFloodLoad: b.maxFloodLoad,
  };
}
