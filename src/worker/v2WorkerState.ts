import { type SimEngine } from '../core/engine/simEngine';
import { type SimStateArena } from '../core/state/arena';
import { activateAllTiles, markCellActive } from '../core/state/tileMask';
import { type BuildingSpec } from '../core/v2/buildingRegistry';
import {
  assessFloodDamage,
  createDamageHazardTracker,
  recordDamageHazardStep,
  type DamageHazardTracker,
} from '../core/v2/damage';
import {
  applyDefence,
  computeDefenceBudgetLedger,
  createDefenceSystem,
  setDefenceBudgetCap,
  type DefenceSystem,
} from '../core/v2/defences';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import {
  type EditorBrushCommand,
  type V2BuildingSnapshot,
  type V2DefenceSnapshot,
  type V2TelemetrySnapshot,
} from './protocol';

const SNOW_ACTIVE_EPS_M = 1e-4;

/**
 * Worker-owned v2 simulation state coordinator:
 * - Tracks live BuildingSpec list & mirrors structural states (intact/damaged/collapsed)
 * - Tracks DefenceSystem (CapEx/OpEx/NPV budget ledger + rollback baselines)
 * - Tracks DamageHazardTracker & produces honest [low, median, high] EU-JRC damage snapshots
 */
export class V2WorkerState {
  readonly defenceSystem: DefenceSystem;
  readonly damageTracker: DamageHazardTracker;
  private buildingSpecs: BuildingSpec[] = [];

  constructor(arena: SimStateArena, scenario: ScenarioFileV1) {
    this.defenceSystem = createDefenceSystem(arena);
    this.damageTracker = createDamageHazardTracker(arena);
    if (scenario.v2Data?.buildings && scenario.v2Data.buildings.length > 0) {
      this.buildingSpecs = scenario.v2Data.buildings.map((b) => ({
        id: b.id,
        footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const),
        floorElevationM: b.floorElevationM,
        stories: b.stories,
        occupancy: b.occupancy,
      }));
    }
    for (const d of scenario.v2Data?.defences ?? []) {
      if (d.id.startsWith('editor-')) continue;
      if (d.kind !== 'floodwall' && d.kind !== 'levee' && d.kind !== 'mobile_barrier') continue;
      if (!d.faces || d.faces.length === 0) continue;
      applyDefence(
        arena,
        this.defenceSystem,
        {
          id: d.id,
          kind: d.kind,
          faces: d.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, crestM: f.crestM })),
        },
        scenario.season,
      );
    }
  }

  getBuildingSpecs(): readonly BuildingSpec[] {
    return this.buildingSpecs;
  }

  recordStep(arena: SimStateArena, engine: SimEngine, dtUsedSec: number): void {
    if (dtUsedSec <= 0) return;
    recordDamageHazardStep(arena, this.damageTracker, dtUsedSec, engine.getBuildings());
  }

  placeBuilding(
    engine: SimEngine,
    brush: Extract<EditorBrushCommand, { kind: 'place_building' }>,
  ): boolean {
    const nextSpec: BuildingSpec = {
      id: brush.buildingId,
      footprintCells: brush.cells.map(([x, y]) => [x, y] as const),
      occupancy: brush.occupancy ?? 'residential',
      stories: brush.stories ?? 2,
      ...(brush.floorElevationM !== undefined ? { floorElevationM: brush.floorElevationM } : {}),
    };
    const nextSpecs = [...this.buildingSpecs.filter((b) => b.id !== brush.buildingId), nextSpec];
    engine.setBuildings(nextSpecs);
    this.buildingSpecs = nextSpecs;
    for (const [x, y] of brush.cells) {
      if (x >= 0 && x < engine.arena.config.nx && y >= 0 && y < engine.arena.config.ny) {
        markCellActive(engine.arena, x, y, 'cardinal');
      }
    }
    return true;
  }

  removeBuilding(engine: SimEngine, buildingId: number): boolean {
    const nextSpecs = this.buildingSpecs.filter((b) => b.id !== buildingId);
    if (nextSpecs.length === this.buildingSpecs.length) return false;
    engine.setBuildings(nextSpecs);
    this.buildingSpecs = nextSpecs;
    return true;
  }

  setBudgetCap(budgetCapEur: number | null): void {
    setDefenceBudgetCap(this.defenceSystem, budgetCapEur);
  }

  setSnowInit(engine: SimEngine, snowInitMm: number): void {
    if (!Number.isFinite(snowInitMm) || snowInitMm < 0 || snowInitMm > 50_000) {
      throw new RangeError(`snowInitMm must be finite in [0, 50000], got ${snowInitMm}.`);
    }
    const sweM = Math.fround(snowInitMm / 1000);
    engine.arena.snowSwe.fill(sweM);
    if (sweM > 0) activateAllTiles(engine.arena.activeTiles);
    engine.resetMassLedger();
  }

  buildSnapshot(arena: SimStateArena, engine: SimEngine): V2TelemetrySnapshot {
    const { nx, dx } = arena.config;
    const cellArea = dx * dx;
    const liveBuildings = engine.getBuildings();

    const buildings: V2BuildingSnapshot[] = liveBuildings.map((b) => {
      const footprintCells: Array<readonly [number, number]> = new Array(b.footprintIndices.length);
      for (let i = 0; i < b.footprintIndices.length; i++) {
        const idx = b.footprintIndices[i]!;
        const x = idx % nx;
        const y = (idx - x) / nx;
        footprintCells[i] = [x, y] as const;
      }
      return {
        id: b.id,
        occupancy: b.occupancy,
        stories: b.stories,
        floorElevationM: b.floorElevationM,
        footprintCells,
        structuralState: b.structuralState,
        cellarVolumeM3: b.cellarVolumeM3,
        cellarCapacityM3: b.cellarCapacityM3,
        maxFloodLoad: b.maxFloodLoad,
      };
    });

    const defences: V2DefenceSnapshot[] = this.defenceSystem.defences.map((d) => {
      const cells: Array<readonly [number, number]> = new Array(d.cellIndices.length);
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        const x = idx % nx;
        const y = (idx - x) / nx;
        cells[i] = [x, y] as const;
      }
      return {
        id: d.id,
        kind: d.kind,
        deployed: d.deployed,
        deploymentCount: d.deploymentCount,
        lengthM: d.cost.lengthM,
        areaM2: d.cost.areaM2,
        storageVolumeM3: d.cost.storageVolumeM3,
        excavationDepthM: d.excavationDepthM,
        capexEur: d.cost.capexEur,
        annualOpexEur: d.cost.annualOpexEur,
        npvTotalCostEur: d.cost.npvCostEur,
        faces: d.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, crestM: f.crestM })),
        cells,
      };
    });

    const defenceLedger = computeDefenceBudgetLedger(this.defenceSystem);
    const damage = assessFloodDamage(arena, liveBuildings, this.damageTracker);

    let totalSnowSweM3 = 0;
    let snowCoveredCells = 0;
    let maxSnowSweM = 0;
    const { snowSwe, cellCount } = arena;
    for (let i = 0; i < cellCount; i++) {
      const s = snowSwe[i] ?? 0;
      if (s > SNOW_ACTIVE_EPS_M) {
        snowCoveredCells++;
        totalSnowSweM3 += s * cellArea;
        if (s > maxSnowSweM) maxSnowSweM = s;
      }
    }
    const snowCoveredAreaM2 = snowCoveredCells * cellArea;
    const meanSnowSweMm = snowCoveredCells > 0 ? (totalSnowSweM3 / snowCoveredAreaM2) * 1000 : 0;

    return {
      buildings,
      defences,
      defenceLedger,
      damage,
      totalSnowSweM3,
      snowCoveredAreaM2,
      meanSnowSweMm,
      maxSnowSweMm: maxSnowSweM * 1000,
    };
  }
}
