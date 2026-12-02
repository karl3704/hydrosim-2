import { type SimStateArena } from '../state/arena';
import { type Season, type VegTypeId, getVegetationSpec } from '../state/vegetationSpecs';
import {
  ALL_DEFENCE_KINDS,
  DEFAULT_AFFORESTATION_AGE_YEARS,
  DEFAULT_AFFORESTATION_VEG,
  DEFAULT_BARRIER_HEIGHT_M,
  DEFAULT_DISCOUNT_RATE,
  DEFAULT_HORIZON_YEARS,
  DEFENCE_COST_CATALOG,
  aggregateDefenceBudgetLedger,
  computeAnnuityFactor,
  computeDefenceCostBreakdown,
  evaluateDefenceBenefitCost,
  type AfforestationSpec,
  type BarrierDefenceSpec,
  type DefenceBenefitCostSummary,
  type DefenceBudgetLedger,
  type DefenceCostBreakdown,
  type DefenceFaceInput,
  type DefenceKind,
  type DefenceKindBudgetSummary,
  type DefenceSpec,
  type DefenceUnitCostModel,
  type RetentionBasinSpec,
  type UncertaintyBandEur,
} from './defenceCatalog';
import {
  attachDefenceComposerSources,
  recomputeArenaFromDefences,
  resolveDefenceCells,
  updateDefenceBaseVegetationCell,
  validateAndResolveDefenceFaces,
  type AppliedDefenceState,
  type CellVegetationSnapshot,
  type DefenceCarryOptions,
  type DefenceSystem,
  type ResolvedDefenceFace,
} from './defenceGeometry';

export {
  ALL_DEFENCE_KINDS, DEFAULT_AFFORESTATION_AGE_YEARS, DEFAULT_AFFORESTATION_VEG, DEFAULT_BARRIER_HEIGHT_M,
  DEFAULT_DISCOUNT_RATE, DEFAULT_HORIZON_YEARS, DEFENCE_COST_CATALOG, computeAnnuityFactor,
  computeDefenceCostBreakdown, evaluateDefenceBenefitCost, updateDefenceBaseVegetationCell,
  type AfforestationSpec, type AppliedDefenceState, type BarrierDefenceSpec, type CellVegetationSnapshot,
  type DefenceBenefitCostSummary, type DefenceBudgetLedger, type DefenceCarryOptions, type DefenceCostBreakdown,
  type DefenceFaceInput, type DefenceKind, type DefenceKindBudgetSummary, type DefenceSpec, type DefenceSystem,
  type DefenceUnitCostModel, type ResolvedDefenceFace, type RetentionBasinSpec, type UncertaintyBandEur,
};

export interface DefenceSystemOptions {
  readonly budgetCapEur?: number | null;
  readonly horizonYears?: number;
  readonly discountRate?: number;
}

function assertArenaMatch(arena: SimStateArena, system: DefenceSystem): void {
  if (arena.config.nx !== system.nx || arena.config.ny !== system.ny) {
    throw new RangeError('DefenceSystem dimensions do not match SimStateArena.');
  }
}

function assertNonNegativeOpt(val: number | undefined, label: string): void {
  if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
    throw new RangeError(`${label} must be finite and >= 0, got ${val}.`);
  }
}

/** Creates an empty DefenceSystem tracking arena baselines and CapEx/OpEx budgets. */
export function createDefenceSystem(arena: SimStateArena, options: DefenceSystemOptions = {}): DefenceSystem {
  const budgetCapEur = options.budgetCapEur ?? null;
  const horizonYears = options.horizonYears ?? DEFAULT_HORIZON_YEARS;
  const discountRate = options.discountRate ?? DEFAULT_DISCOUNT_RATE;
  if (budgetCapEur !== null && (!Number.isFinite(budgetCapEur) || budgetCapEur < 0)) {
    throw new RangeError(`budgetCapEur must be null or finite >= 0, got ${budgetCapEur}.`);
  }
  if (!Number.isFinite(horizonYears) || horizonYears <= 0) {
    throw new RangeError(`horizonYears must be finite > 0, got ${horizonYears}.`);
  }
  if (!Number.isFinite(discountRate) || discountRate < 0) {
    throw new RangeError(`discountRate must be finite >= 0, got ${discountRate}.`);
  }
  const system: DefenceSystem = {
    nx: arena.config.nx, ny: arena.config.ny, budgetCapEur, horizonYears, discountRate,
    defences: [], byId: new Map(), faceRefsX: new Map(), faceRefsY: new Map(),
    basinDepthByCell: new Map(), baseVegetation: new Map(),
  };
  attachDefenceComposerSources(arena, system);
  return system;
}

/** Updates the optional municipal budget cap [EUR] on an existing DefenceSystem. */
export function setDefenceBudgetCap(system: DefenceSystem, budgetCapEur: number | null): void {
  if (budgetCapEur !== null && (!Number.isFinite(budgetCapEur) || budgetCapEur < 0)) {
    throw new RangeError(`budgetCapEur must be null or finite >= 0, got ${budgetCapEur}.`);
  }
  system.budgetCapEur = budgetCapEur;
}

/** Transactionally validates & applies a flood defence measure onto SimStateArena & DefenceSystem. */
export function applyDefence(
  arena: SimStateArena,
  system: DefenceSystem,
  spec: DefenceSpec,
  season: Season = 'summer',
  carry?: DefenceCarryOptions,
): AppliedDefenceState {
  assertArenaMatch(arena, system);
  const id = spec.id.trim();
  if (id.length === 0) throw new RangeError('Defence id cannot be empty.');
  if (system.byId.has(id)) throw new RangeError(`Duplicate defence id "${id}".`);
  assertNonNegativeOpt(spec.capexOverrideEur, 'capexOverrideEur');
  assertNonNegativeOpt(spec.annualOpexOverrideEur, 'annualOpexOverrideEur');

  const dx = arena.config.dx;
  const cellArea = dx * dx;
  let faces: ResolvedDefenceFace[] = [];
  let cellIndices: Uint32Array = new Uint32Array(0);
  let excavationDepthM = 0;
  let vegType: VegTypeId | null = null;
  let vegAgeYears = 0;
  let deployed = true;
  let deploymentCount = 0;

  // Phase 1: Pure validation before mutating any baseline or system state (P2-10).
  if (spec.kind === 'floodwall' || spec.kind === 'levee' || spec.kind === 'mobile_barrier') {
    if (spec.faces.length === 0) throw new RangeError(`Defence "${id}" requires at least one face.`);
    const defaultHeight = spec.heightAboveBedM ?? DEFAULT_BARRIER_HEIGHT_M;
    if (!Number.isFinite(defaultHeight) || defaultHeight <= 0) {
      throw new RangeError(`heightAboveBedM must be finite > 0, got ${defaultHeight}.`);
    }
    faces = validateAndResolveDefenceFaces(arena, spec.faces, defaultHeight);
    deployed = spec.kind === 'mobile_barrier' ? (spec.deployed ?? true) : true;
    const rawCount = spec.kind === 'mobile_barrier' ? spec.deploymentCount : undefined;
    if (rawCount !== undefined && (!Number.isInteger(rawCount) || rawCount < 0)) {
      throw new RangeError(`deploymentCount must be integer >= 0, got ${rawCount}.`);
    }
    deploymentCount = spec.kind === 'mobile_barrier' ? (rawCount ?? (deployed ? 1 : 0)) : 0;
  } else if (spec.kind === 'retention_basin') {
    if (spec.cells.length === 0) throw new RangeError(`Retention basin "${id}" requires at least one cell.`);
    if (!Number.isFinite(spec.excavationDepthM) || spec.excavationDepthM <= 0) {
      throw new RangeError(`excavationDepthM must be finite > 0, got ${spec.excavationDepthM}.`);
    }
    cellIndices = resolveDefenceCells(arena, spec.cells);
    excavationDepthM = spec.excavationDepthM;
    if (spec.weirFaces && spec.weirFaces.length > 0) {
      faces = validateAndResolveDefenceFaces(arena, spec.weirFaces, DEFAULT_BARRIER_HEIGHT_M);
    }
  } else if (spec.kind === 'afforestation') {
    if (spec.cells.length === 0) throw new RangeError(`Afforestation "${id}" requires at least one cell.`);
    const targetVeg = spec.vegType ?? DEFAULT_AFFORESTATION_VEG;
    getVegetationSpec(targetVeg);
    vegType = targetVeg;
    vegAgeYears = spec.vegAgeYears ?? DEFAULT_AFFORESTATION_AGE_YEARS;
    if (!Number.isFinite(vegAgeYears) || vegAgeYears < 0) {
      throw new RangeError(`vegAgeYears must be finite >= 0, got ${vegAgeYears}.`);
    }
    cellIndices = resolveDefenceCells(arena, spec.cells);
  }

  // Phase 2: All inputs validated — record vegetation baselines & commit state cleanly.
  if (spec.kind === 'afforestation') {
    for (let i = 0; i < cellIndices.length; i++) {
      const idx = cellIndices[i]!;
      if (!system.baseVegetation.has(idx)) {
        system.baseVegetation.set(idx, {
          landuseId: arena.landuseId[idx] ?? 0,
          vegType: (arena.vegType[idx] ?? 0) as VegTypeId,
          vegAge: arena.vegAge[idx] ?? 0,
          lai: arena.lai[idx] ?? 0,
          manningN: arena.manningN[idx] ?? 0.03,
        });
      }
    }
  }

  const lengthM = faces.length * dx;
  const areaM2 = cellIndices.length * cellArea;
  const storageVolumeM3 = spec.kind === 'retention_basin' ? areaM2 * excavationDepthM : 0;
  const meanHeightM = faces.length > 0 ? faces.reduce((s, f) => s + f.heightAboveBedM, 0) / faces.length : 0;
  const cost = computeDefenceCostBreakdown({
    kind: spec.kind, lengthM, areaM2, storageVolumeM3, meanHeightM, deploymentCount,
    horizonYears: system.horizonYears, discountRate: system.discountRate,
    capexOverrideEur: spec.capexOverrideEur, annualOpexOverrideEur: spec.annualOpexOverrideEur,
  });

  const state: AppliedDefenceState = {
    id, kind: spec.kind, faces, cellIndices, excavationDepthM, vegType, vegAgeYears,
    capexOverrideEur: spec.capexOverrideEur, annualOpexOverrideEur: spec.annualOpexOverrideEur,
    deployed, deploymentCount, cost,
  };
  system.defences.push(state);
  system.byId.set(id, state);
  recomputeArenaFromDefences(arena, system, season, { carry });
  return state;
}

/** Deploys or retracts a mobile flood barrier and updates event deployment costs. */
export function setMobileBarrierDeployed(
  arena: SimStateArena, system: DefenceSystem, id: string, deployed: boolean,
  season: Season = 'summer', carry?: DefenceCarryOptions,
): AppliedDefenceState {
  assertArenaMatch(arena, system);
  const state = system.byId.get(id);
  if (!state) throw new RangeError(`Unknown defence id "${id}".`);
  if (state.kind !== 'mobile_barrier') throw new RangeError(`Defence "${id}" is "${state.kind}", not "mobile_barrier".`);
  if (state.deployed === deployed) return state;

  state.deployed = deployed;
  if (deployed) state.deploymentCount += 1;
  state.cost = computeDefenceCostBreakdown({
    kind: state.kind, lengthM: state.cost.lengthM, areaM2: state.cost.areaM2,
    storageVolumeM3: state.cost.storageVolumeM3, meanHeightM: state.cost.meanHeightM,
    deploymentCount: state.deploymentCount, horizonYears: system.horizonYears, discountRate: system.discountRate,
    capexOverrideEur: state.capexOverrideEur, annualOpexOverrideEur: state.annualOpexOverrideEur,
  });
  recomputeArenaFromDefences(arena, system, season, { carry });
  return state;
}

/** Removes a single defence measure by ID and deterministically recomposes affected cells/faces. */
export function removeDefence(
  arena: SimStateArena, system: DefenceSystem, id: string,
  season: Season = 'summer', carry?: DefenceCarryOptions,
): boolean {
  assertArenaMatch(arena, system);
  const idx = system.defences.findIndex((d) => d.id === id);
  if (idx < 0) return false;
  const removed = system.defences[idx]!;
  system.defences.splice(idx, 1);
  system.byId.delete(id);
  const facesX = removed.faces.filter((f) => f.axis === 'x').map((f) => f.faceIndex);
  const facesY = removed.faces.filter((f) => f.axis === 'y').map((f) => f.faceIndex);
  const cellsZ = removed.kind === 'retention_basin' ? Array.from(removed.cellIndices) : [];
  recomputeArenaFromDefences(arena, system, season, { facesX, facesY, cellsZ, carry });
  return true;
}

/** Removes all defences, recomposing affected faces, elevations, and vegetation conservatively. */
export function clearDefenceSystem(
  arena: SimStateArena, system: DefenceSystem, season: Season = 'summer', carry?: DefenceCarryOptions,
): void {
  assertArenaMatch(arena, system);
  const facesX = Array.from(system.faceRefsX.keys());
  const facesY = Array.from(system.faceRefsY.keys());
  const cellsZ = Array.from(system.basinDepthByCell.keys());
  system.defences.length = 0;
  system.byId.clear();
  recomputeArenaFromDefences(arena, system, season, { facesX, facesY, cellsZ, carry });
  system.baseVegetation.clear();
}

/** Aggregates CapEx, OpEx, deployment, lifecycle & NPV costs across all active defences. */
export function computeDefenceBudgetLedger(system: DefenceSystem): DefenceBudgetLedger {
  return aggregateDefenceBudgetLedger({
    defences: system.defences,
    budgetCapEur: system.budgetCapEur,
    horizonYears: system.horizonYears,
    discountRate: system.discountRate,
  });
}
