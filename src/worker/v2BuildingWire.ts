import { type BuildingState } from '../core/v2/buildingValidation';
import { type V2BuildingSnapshot, type V2BuildingUpdate, type V2TelemetryWire } from './protocolFrame';

/** Visual-only building extras (real outline + height) keyed by building id; never touch the physics. */
export type BuildingVisualExtras = Pick<V2BuildingSnapshot, 'outlineM' | 'heightM'>;

/**
 * Worker-side encoder for the building part of the v2 wire snapshot: the full list (with footprints) once
 * per load or building add/remove, afterwards only the buildings whose live state changed.
 */
export class BuildingWireTracker {
  private readonly lastSent = new Map<number, V2BuildingUpdate>();
  private needFull = true;
  private visuals: ReadonlyMap<number, BuildingVisualExtras> = new Map();

  /**
   * Remembers outline/height of the scenario's buildings (Session 28.2). Entries are kept by id, so a
   * removed OSM building that is restored with the same id (undo) gets its real shape back.
   */
  setVisuals(records: readonly (BuildingVisualExtras & { readonly id: number })[]): void {
    const next = new Map<number, BuildingVisualExtras>();
    for (const r of records) {
      if (r.outlineM === undefined && r.heightM === undefined) continue;
      next.set(r.id, {
        ...(r.outlineM !== undefined ? { outlineM: r.outlineM } : {}),
        ...(r.heightM !== undefined ? { heightM: r.heightM } : {}),
      });
    }
    this.visuals = next;
    this.needFull = true;
  }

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
      return { full: buildings.map((b) => toSnapshot(b, nx, this.visuals.get(b.id))) };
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

function toSnapshot(b: BuildingState, nx: number, extras: BuildingVisualExtras | undefined): V2BuildingSnapshot {
  const footprintCells: Array<readonly [number, number]> = new Array(b.footprintIndices.length);
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const idx = b.footprintIndices[i]!;
    const x = idx % nx;
    footprintCells[i] = [x, (idx - x) / nx] as const;
  }
  return {
    id: b.id, occupancy: b.occupancy, stories: b.stories, floorElevationM: b.floorElevationM,
    footprintCells, structuralState: b.structuralState, cellarVolumeM3: b.cellarVolumeM3,
    cellarCapacityM3: b.cellarCapacityM3, maxFloodLoad: b.maxFloodLoad, ...extras,
  };
}
