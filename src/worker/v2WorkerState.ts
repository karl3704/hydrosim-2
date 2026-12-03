import { type SimEngine } from '../core/engine/simEngine';
import { type SimStateArena } from '../core/state/arena';
import { activateAllTiles } from '../core/state/tileMask';
import { type VegTypeId } from '../core/state/vegetationSpecs';
import { type BuildingSpec } from '../core/v2/buildingRegistry';
import {
  assessFloodDamage,
  createDamageHazardTracker,
  evaluateDefenceDamageRoi,
  recordDamageHazardStep,
  type DamageHazardTracker,
  type FloodDamageAssessment,
  type RoiReturnPeriodMode,
} from '../core/v2/damage';
import {
  applyDefence,
  computeDefenceBudgetLedger,
  createDefenceSystem,
  setDefenceBudgetCap,
  type DefenceSpec,
  type DefenceSystem,
} from '../core/v2/defences';
import { type DefenceRecordV1, type ScenarioFileV1 } from '../io/scenarioTypes';
import {
  type DamageBaselineRecord,
  type EditorBrushCommand,
  type V2BuildingSnapshot,
  type V2DefenceSnapshot,
  type V2RoiTelemetrySnapshot,
  type V2TelemetrySnapshot,
} from './protocol';

const SNOW_ACTIVE_EPS_M = 1e-4;
const DAMAGE_RECOMPUTE_INTERVAL_MS = 250; // 4 Hz throttle during continuous stepping (P2-13)
const isLegacyEditorBarrierId = (id: string): boolean => id === 'editor-levees' || id === 'editor-floodwalls';

function recordToDefenceSpec(d: DefenceRecordV1): DefenceSpec | null {
  if (isLegacyEditorBarrierId(d.id) || d.kind === 'pump') return null;
  if (d.kind === 'floodwall' || d.kind === 'levee' || d.kind === 'mobile_barrier') {
    if (!d.faces || d.faces.length === 0) return null;
    return {
      id: d.id, kind: d.kind,
      faces: d.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, ...(f.crestM !== undefined ? { crestM: f.crestM } : {}) })),
      ...(d.heightAboveBedM !== undefined ? { heightAboveBedM: d.heightAboveBedM } : {}),
      ...(d.kind === 'mobile_barrier' ? { deployed: d.deployed ?? true } : {}),
      ...(d.kind === 'mobile_barrier' && d.deploymentCount !== undefined ? { deploymentCount: d.deploymentCount } : {}),
      ...(d.capexOverrideEur !== undefined ? { capexOverrideEur: d.capexOverrideEur } : {}),
      ...(d.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: d.annualOpexOverrideEur } : {}),
    };
  }
  if (d.kind === 'retention_basin') {
    if (!d.cells || d.cells.length === 0 || !d.excavationDepthM || d.excavationDepthM <= 0) return null;
    return {
      id: d.id, kind: 'retention_basin',
      cells: d.cells.map(([x, y]) => [x, y] as const),
      excavationDepthM: d.excavationDepthM,
      ...(d.weirFaces && d.weirFaces.length > 0 ? { weirFaces: d.weirFaces.map((f) => ({ ...f })) } : {}),
      ...(d.capexOverrideEur !== undefined ? { capexOverrideEur: d.capexOverrideEur } : {}),
      ...(d.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: d.annualOpexOverrideEur } : {}),
    };
  }
  if (d.kind === 'afforestation') {
    if (!d.cells || d.cells.length === 0) return null;
    return {
      id: d.id, kind: 'afforestation',
      cells: d.cells.map(([x, y]) => [x, y] as const),
      ...(d.vegType !== undefined ? { vegType: d.vegType as VegTypeId } : {}),
      ...(d.vegAgeYears !== undefined ? { vegAgeYears: d.vegAgeYears } : {}),
      ...(d.capexOverrideEur !== undefined ? { capexOverrideEur: d.capexOverrideEur } : {}),
      ...(d.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: d.annualOpexOverrideEur } : {}),
    };
  }
  return null;
}

/**
 * Worker-owned v2 simulation state coordinator:
 * - Hydrates all 5 flood defence kinds + buildings cleanly (P0-3)
 * - Uses transactional incremental building add/remove preserving cellars & states (P0-1, P0-2)
 * - Evaluates time-/scenario-matched annualized/single-event ROI in Worker (P1-3, P2-12)
 * - Throttles grid-wide EU-JRC damage assessment to 4 Hz during continuous playback (P2-13)
 */
export class V2WorkerState {
  readonly scenarioId: string;
  readonly defenceSystem: DefenceSystem;
  readonly damageTracker: DamageHazardTracker;
  private buildingSpecs: BuildingSpec[] = [];
  private roiBaseline: DamageBaselineRecord | null = null;
  private roiReturnPeriodMode: RoiReturnPeriodMode = 100;
  private cachedDamage: FloodDamageAssessment | null = null;
  private lastDamageEvalMs = -Infinity;

  constructor(arena: SimStateArena, scenario: ScenarioFileV1) {
    this.scenarioId = scenario.id;
    this.defenceSystem = createDefenceSystem(arena);
    this.damageTracker = createDamageHazardTracker(arena);
    if (scenario.v2Data?.buildings && scenario.v2Data.buildings.length > 0) {
      this.buildingSpecs = scenario.v2Data.buildings.map((b) => ({
        id: b.id, footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const),
        floorElevationM: b.floorElevationM, stories: b.stories, occupancy: b.occupancy,
      }));
    }
    for (const d of scenario.v2Data?.defences ?? []) {
      const spec = recordToDefenceSpec(d);
      if (spec) applyDefence(arena, this.defenceSystem, spec, scenario.season);
    }
  }

  getBuildingSpecs(): readonly BuildingSpec[] { return this.buildingSpecs; }
  invalidateDamageCache(): void { this.cachedDamage = null; this.lastDamageEvalMs = -Infinity; }

  recordStep(arena: SimStateArena, engine: SimEngine, dtUsedSec: number): void {
    if (dtUsedSec <= 0) return;
    recordDamageHazardStep(arena, this.damageTracker, dtUsedSec, engine.getBuildings(), true);
  }

  placeBuilding(engine: SimEngine, brush: Extract<EditorBrushCommand, { kind: 'place_building' }>): boolean {
    const nextSpec: BuildingSpec = {
      id: brush.buildingId,
      footprintCells: brush.cells.map(([x, y]) => [x, y] as const),
      occupancy: brush.occupancy ?? 'residential',
      stories: brush.stories ?? 2,
      ...(brush.floorElevationM !== undefined ? { floorElevationM: brush.floorElevationM } : {}),
    };
    engine.addBuilding(nextSpec);
    this.buildingSpecs = [...this.buildingSpecs, nextSpec];
    this.invalidateDamageCache();
    return true;
  }

  removeBuilding(engine: SimEngine, buildingId: number): boolean {
    const removed = engine.removeBuilding(buildingId);
    if (!removed) return false;
    this.buildingSpecs = this.buildingSpecs.filter((b) => b.id !== buildingId);
    this.invalidateDamageCache();
    return true;
  }

  setBudgetCap(budgetCapEur: number | null): void { setDefenceBudgetCap(this.defenceSystem, budgetCapEur); }

  setRoiConfig(baseline: DamageBaselineRecord | null, returnPeriodMode: RoiReturnPeriodMode): void {
    this.roiBaseline = baseline && baseline.scenarioId === this.scenarioId ? baseline : null;
    this.roiReturnPeriodMode = returnPeriodMode;
    this.invalidateDamageCache();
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

  private buildRoiComparison(simTimeSec: number, damage: FloodDamageAssessment): V2RoiTelemetrySnapshot | null {
    const base = this.roiBaseline;
    if (!base || base.scenarioId !== this.scenarioId) return null;

    const baseIds = new Set(base.defenceIds);
    let incrementalCostEur = 0;
    for (const d of this.defenceSystem.defences) {
      if (!baseIds.has(d.id)) incrementalCostEur += d.cost.npvCostEur;
    }
    const ledger = computeDefenceBudgetLedger(this.defenceSystem);
    if (incrementalCostEur <= 0 && ledger.totalNpvCostEur > base.defenceNpvCostEur) {
      incrementalCostEur = ledger.totalNpvCostEur - base.defenceNpvCostEur;
    }

    if (simTimeSec + 1e-6 < base.simTimeSec) {
      return {
        status: 'pending_time', targetSimTimeSec: base.simTimeSec, currentSimTimeSec: simTimeSec,
        returnPeriodMode: this.roiReturnPeriodMode, incrementalCostEur, summary: null,
      };
    }
    if (incrementalCostEur <= 0) {
      return {
        status: 'no_incremental_cost', targetSimTimeSec: base.simTimeSec, currentSimTimeSec: simTimeSec,
        returnPeriodMode: this.roiReturnPeriodMode, incrementalCostEur: 0, summary: null,
      };
    }

    const summary = evaluateDefenceDamageRoi({
      ledger,
      baselineDamage: base.damageEur,
      defendedDamage: damage.totalDamageEur,
      returnPeriodYears: this.roiReturnPeriodMode === 'single_event' ? null : this.roiReturnPeriodMode,
      costBasisOverrideEur: incrementalCostEur,
    });
    return {
      status: 'ready', targetSimTimeSec: base.simTimeSec, currentSimTimeSec: simTimeSec,
      returnPeriodMode: this.roiReturnPeriodMode, incrementalCostEur, summary,
    };
  }

  buildSnapshot(
    arena: SimStateArena, engine: SimEngine, options: { readonly forceDamage?: boolean; readonly nowMs?: number } = {},
  ): V2TelemetrySnapshot {
    const { nx, dx } = arena.config;
    const cellArea = dx * dx;
    const liveBuildings = engine.getBuildings();

    const buildings: V2BuildingSnapshot[] = liveBuildings.map((b) => {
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
    });

    const defences: V2DefenceSnapshot[] = this.defenceSystem.defences.map((d) => {
      const cells: Array<readonly [number, number]> = new Array(d.cellIndices.length);
      for (let i = 0; i < d.cellIndices.length; i++) {
        const idx = d.cellIndices[i]!;
        const x = idx % nx;
        cells[i] = [x, (idx - x) / nx] as const;
      }
      return {
        id: d.id, kind: d.kind, deployed: d.deployed, deploymentCount: d.deploymentCount,
        lengthM: d.cost.lengthM, areaM2: d.cost.areaM2, storageVolumeM3: d.cost.storageVolumeM3,
        excavationDepthM: d.excavationDepthM, capexEur: d.cost.capexEur, annualOpexEur: d.cost.annualOpexEur,
        npvTotalCostEur: d.cost.npvCostEur,
        faces: d.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, crestM: f.crestM })),
        cells,
      };
    });

    const defenceLedger = computeDefenceBudgetLedger(this.defenceSystem);
    const nowMs = options.nowMs ?? Date.now();
    if (options.forceDamage || !this.cachedDamage || nowMs - this.lastDamageEvalMs >= DAMAGE_RECOMPUTE_INTERVAL_MS) {
      this.cachedDamage = assessFloodDamage(arena, liveBuildings, this.damageTracker);
      this.lastDamageEvalMs = nowMs;
    }
    const damage = this.cachedDamage;
    const roiComparison = this.buildRoiComparison(engine.getSimTimeSec(), damage);

    let totalSnowSweM3 = 0; let snowCoveredCells = 0; let maxSnowSweM = 0;
    const { snowSwe, cellCount } = arena;
    for (let i = 0; i < cellCount; i++) {
      const s = snowSwe[i] ?? 0;
      if (s > SNOW_ACTIVE_EPS_M) {
        snowCoveredCells++; totalSnowSweM3 += s * cellArea;
        if (s > maxSnowSweM) maxSnowSweM = s;
      }
    }
    const snowCoveredAreaM2 = snowCoveredCells * cellArea;
    const meanSnowSweMm = snowCoveredCells > 0 ? (totalSnowSweM3 / snowCoveredAreaM2) * 1000 : 0;

    return {
      buildings, defences, defenceLedger, damage, roiComparison,
      totalSnowSweM3, snowCoveredAreaM2, meanSnowSweMm, maxSnowSweMm: maxSnowSweM * 1000,
    };
  }
}
