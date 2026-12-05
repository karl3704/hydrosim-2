import { type V2BuildingUpdate, type V2TelemetrySnapshot, type V2TelemetryWire } from '../worker/protocol';

/**
 * Main-Thread half of the v2 building delta protocol: rebuilds a full `V2TelemetrySnapshot` from the
 * previous one plus the Worker's wire snapshot (full list after load/add/remove, else changed buildings).
 * Unchanged lists keep their identity, so React and the 3D overlay skip work when nothing moved.
 */
export function mergeV2Wire(prev: V2TelemetrySnapshot | null, wire: V2TelemetryWire): V2TelemetrySnapshot {
  const { buildings: wireBuildings, ...rest } = wire;
  let buildings: V2TelemetrySnapshot['buildings'];
  if (wireBuildings.full) {
    buildings = wireBuildings.full;
  } else {
    const base = prev?.buildings ?? [];
    const updates = wireBuildings.updates ?? [];
    if (updates.length === 0) {
      buildings = base;
    } else {
      const byId = new Map<number, V2BuildingUpdate>();
      for (const u of updates) byId.set(u.id, u);
      buildings = base.map((b) => {
        const u = byId.get(b.id);
        return u ? { ...b, ...u } : b;
      });
    }
  }
  return { ...rest, buildings };
}
