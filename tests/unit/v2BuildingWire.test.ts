import { describe, expect, it } from 'vitest';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { serializeScenario } from '../../src/io/scenarioCodec';
import { SceneManager } from '../../src/renderer/sceneManager';
import { pickListedBuildings, MAX_LISTED_BUILDINGS } from '../../src/ui/panels/V2DamageSection';
import { SimController } from '../../src/ui/simController';
import { mergeV2Wire } from '../../src/ui/v2SnapshotMerge';
import { type V2BuildingSnapshot, type V2TelemetrySnapshot, type WorkerEvent } from '../../src/worker/protocol';
import { createInProcessWorkerPair } from './openDataTestHelpers';

function manyBuildingsScenario(count: number) {
  const base = createPresetScenario('floodplain-town', { nx: 128, ny: 128, dx: 8 });
  const buildings = [];
  let id = 1;
  for (let y = 4; y < 124 && buildings.length < count; y += 3) {
    for (let x = 4; x < 124 && buildings.length < count; x += 3) {
      buildings.push({
        id: id++, footprintCells: [[x, y], [x + 1, y]] as Array<readonly [number, number]>,
        floorElevationM: 0, stories: 2, occupancy: 'residential' as const,
      });
    }
  }
  return { ...base, v2Data: { ...base.v2Data!, buildings, defences: [] } };
}

describe('v2 building delta protocol (thousands of imported buildings)', () => {
  it('sends footprints once per load, then only changed buildings; the UI still sees every footprint', () => {
    const { client, runtime } = createInProcessWorkerPair();
    const events: WorkerEvent[] = [];
    const ctrl = new SimController({
      workerClient: client, renderer: new SceneManager({ initialQuality: 'pi5', autoStartLoop: false }), initialQuality: 'pi5',
    });
    client.onEvent((e: WorkerEvent) => { events.push(e); });
    ctrl.importScenarioJson(serializeScenario(manyBuildingsScenario(1200)));
    const state = ctrl.getState();
    expect(state.v2!.buildings).toHaveLength(1200);
    expect(state.v2!.buildings.every((b) => b.footprintCells.length === 2)).toBe(true);
    expect('buildings' in state.v2!.damage).toBe(false);

    const loadedAt = events.findIndex((e) => e.type === 'SCENARIO_LOADED');
    const firstFrame = events.findIndex((e, i) => i > loadedAt && (e.type === 'FRAME' || e.type === 'TELEMETRY'));
    for (let i = 0; i < 5; i++) runtime.handleCommand({ type: 'STEP_ONCE' });
    const later = events.filter((e, i) => i > firstFrame && (e.type === 'FRAME' || e.type === 'TELEMETRY') && e.v2);
    expect(later.length).toBeGreaterThanOrEqual(5);
    for (const e of later) {
      const wire = (e as Extract<WorkerEvent, { type: 'FRAME' }>).v2!;
      expect(wire.buildings.full).toBeUndefined();
      expect((wire.buildings.updates ?? []).length).toBeLessThan(1200);
    }
    expect(ctrl.getState().v2!.buildings).toHaveLength(1200);
    ctrl.dispose();
  });

  it('merges updates by id and keeps list identity when nothing changed', () => {
    const b = (id: number): V2BuildingSnapshot => ({
      id, occupancy: 'residential', stories: 2, floorElevationM: 1, footprintCells: [[id, 0]],
      structuralState: 'intact', cellarVolumeM3: 0, cellarCapacityM3: 10, maxFloodLoad: 0,
    });
    const prev = { buildings: [b(1), b(2)] } as unknown as V2TelemetrySnapshot;
    const rest = { defences: [], damage: {} } as unknown as Omit<V2TelemetrySnapshot, 'buildings'>;
    const same = mergeV2Wire(prev, { ...rest, buildings: {} });
    expect(same.buildings).toBe(prev.buildings);
    const merged = mergeV2Wire(prev, {
      ...rest, buildings: { updates: [{ id: 2, structuralState: 'collapsed', cellarVolumeM3: 3, cellarCapacityM3: 10, maxFloodLoad: 9 }] },
    });
    expect(merged.buildings[0]).toBe(prev.buildings[0]);
    expect(merged.buildings[1]).toMatchObject({ id: 2, structuralState: 'collapsed', footprintCells: [[2, 0]] });
  });

  it('lists the most affected buildings first and caps long lists', () => {
    const list: V2BuildingSnapshot[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1, occupancy: 'residential', stories: 2, floorElevationM: 0, footprintCells: [[i, 0]],
      structuralState: i === 70 ? 'collapsed' : i === 50 ? 'damaged' : 'intact', cellarVolumeM3: 0, cellarCapacityM3: 0, maxFloodLoad: 0,
    }));
    const shown = pickListedBuildings(list);
    expect(shown).toHaveLength(MAX_LISTED_BUILDINGS);
    expect(shown.slice(0, 2).map((x) => x.id)).toEqual([71, 51]);
  });
});
