import { type VegTypeId, VEG_TYPES } from '../state/vegetationSpecs';

export type DefenceKind = 'floodwall' | 'levee' | 'mobile_barrier' | 'retention_basin' | 'afforestation';

export interface DefenceFaceInput {
  readonly axis: 'x' | 'y';
  readonly x: number;
  readonly y: number;
  readonly crestM?: number;
}

export interface BarrierDefenceSpec {
  readonly id: string;
  readonly kind: 'floodwall' | 'levee' | 'mobile_barrier';
  readonly faces: readonly DefenceFaceInput[];
  readonly heightAboveBedM?: number;
  readonly deployed?: boolean;
  readonly deploymentCount?: number;
  readonly capexOverrideEur?: number;
  readonly annualOpexOverrideEur?: number;
}

export interface RetentionBasinSpec {
  readonly id: string;
  readonly kind: 'retention_basin';
  readonly cells: readonly (readonly [number, number])[];
  readonly excavationDepthM: number;
  readonly weirFaces?: readonly DefenceFaceInput[];
  readonly capexOverrideEur?: number;
  readonly annualOpexOverrideEur?: number;
}

export interface AfforestationSpec {
  readonly id: string;
  readonly kind: 'afforestation';
  readonly cells: readonly (readonly [number, number])[];
  readonly vegType?: VegTypeId;
  readonly vegAgeYears?: number;
  readonly capexOverrideEur?: number;
  readonly annualOpexOverrideEur?: number;
}

export type DefenceSpec = BarrierDefenceSpec | RetentionBasinSpec | AfforestationSpec;

export interface DefenceUnitCostModel {
  readonly kind: DefenceKind;
  readonly baseCapexPerUnitEur: number;
  readonly volumeOrHeightCapexEur: number;
  readonly annualOpexRate: number;
  readonly fixedOpexPerM2Eur: number;
  readonly deploymentCostPerMEur: number;
  readonly designLifeYears: number;
}

/** Realistic European flood-defence reference unit costs (2025 EUR, deterministic). */
export const DEFENCE_COST_CATALOG: Readonly<Record<DefenceKind, DefenceUnitCostModel>> = Object.freeze({
  floodwall: {
    kind: 'floodwall', baseCapexPerUnitEur: 1600, volumeOrHeightCapexEur: 1400,
    annualOpexRate: 0.015, fixedOpexPerM2Eur: 0, deploymentCostPerMEur: 0, designLifeYears: 50,
  },
  levee: {
    kind: 'levee', baseCapexPerUnitEur: 650, volumeOrHeightCapexEur: 600,
    annualOpexRate: 0.025, fixedOpexPerM2Eur: 0, deploymentCostPerMEur: 0, designLifeYears: 60,
  },
  mobile_barrier: {
    kind: 'mobile_barrier', baseCapexPerUnitEur: 1100, volumeOrHeightCapexEur: 950,
    annualOpexRate: 0.03, fixedOpexPerM2Eur: 0, deploymentCostPerMEur: 120, designLifeYears: 30,
  },
  retention_basin: {
    kind: 'retention_basin', baseCapexPerUnitEur: 25, volumeOrHeightCapexEur: 35,
    annualOpexRate: 0.018, fixedOpexPerM2Eur: 0, deploymentCostPerMEur: 0, designLifeYears: 75,
  },
  afforestation: {
    kind: 'afforestation', baseCapexPerUnitEur: 2.5, volumeOrHeightCapexEur: 0,
    annualOpexRate: 0, fixedOpexPerM2Eur: 0.15, deploymentCostPerMEur: 0, designLifeYears: 80,
  },
});

export interface DefenceCostBreakdown {
  readonly capexEur: number;
  readonly annualOpexEur: number;
  readonly deploymentCostEur: number;
  readonly lifecycleCostEur: number;
  readonly npvCostEur: number;
  readonly lengthM: number;
  readonly areaM2: number;
  readonly storageVolumeM3: number;
  readonly meanHeightM: number;
}

export interface DefenceKindBudgetSummary {
  readonly count: number;
  readonly capexEur: number;
  readonly annualOpexEur: number;
  readonly deploymentCostEur: number;
  readonly lifecycleCostEur: number;
  readonly npvCostEur: number;
  readonly lengthM: number;
  readonly areaM2: number;
  readonly storageVolumeM3: number;
}

export interface DefenceBudgetLedger {
  readonly horizonYears: number;
  readonly discountRate: number;
  readonly budgetCapEur: number | null;
  readonly measureCount: number;
  readonly totalCapexEur: number;
  readonly totalAnnualOpexEur: number;
  readonly totalDeploymentCostEur: number;
  readonly totalLifecycleCostEur: number;
  readonly totalNpvCostEur: number;
  readonly remainingBudgetEur: number | null;
  readonly overBudget: boolean;
  readonly byKind: Readonly<Record<DefenceKind, DefenceKindBudgetSummary>>;
}

export interface UncertaintyBandEur {
  readonly low: number;
  readonly median: number;
  readonly high: number;
}

export interface DefenceBenefitCostSummary {
  readonly costBasisEur: number;
  readonly avoidedDamageEur: UncertaintyBandEur;
  readonly netBenefitEur: UncertaintyBandEur;
  readonly benefitCostRatio: UncertaintyBandEur;
}

export const ALL_DEFENCE_KINDS: readonly DefenceKind[] = [
  'floodwall', 'levee', 'mobile_barrier', 'retention_basin', 'afforestation',
];
export const DEFAULT_AFFORESTATION_VEG: VegTypeId = VEG_TYPES.DECIDUOUS_FOREST;
export const DEFAULT_AFFORESTATION_AGE_YEARS = 15;
export const DEFAULT_BARRIER_HEIGHT_M = 1.5;
export const DEFAULT_HORIZON_YEARS = 30;
export const DEFAULT_DISCOUNT_RATE = 0.03;

/** Present-value annuity factor sum_{t=1..N} 1 / (1 + r)^t. */
export function computeAnnuityFactor(horizonYears: number, discountRate: number): number {
  if (!Number.isFinite(horizonYears) || horizonYears <= 0) return 0;
  if (!Number.isFinite(discountRate) || discountRate <= 0) return horizonYears;
  return (1 - Math.pow(1 + discountRate, -horizonYears)) / discountRate;
}

/** Computes CapEx, OpEx, lifecycle cost and NPV for a single defence measure. */
export function computeDefenceCostBreakdown(params: {
  readonly kind: DefenceKind;
  readonly lengthM: number;
  readonly areaM2: number;
  readonly storageVolumeM3: number;
  readonly meanHeightM: number;
  readonly deploymentCount: number;
  readonly horizonYears: number;
  readonly discountRate: number;
  readonly capexOverrideEur?: number;
  readonly annualOpexOverrideEur?: number;
}): DefenceCostBreakdown {
  const model = DEFENCE_COST_CATALOG[params.kind];
  let capexEur: number;
  if (params.capexOverrideEur !== undefined) {
    capexEur = params.capexOverrideEur;
  } else if (params.kind === 'retention_basin') {
    capexEur = params.areaM2 * model.baseCapexPerUnitEur + params.storageVolumeM3 * model.volumeOrHeightCapexEur;
  } else if (params.kind === 'afforestation') {
    capexEur = params.areaM2 * model.baseCapexPerUnitEur;
  } else {
    capexEur = params.lengthM * (model.baseCapexPerUnitEur + model.volumeOrHeightCapexEur * Math.max(0, params.meanHeightM));
  }

  const annualOpexEur = params.annualOpexOverrideEur !== undefined
    ? params.annualOpexOverrideEur
    : model.fixedOpexPerM2Eur > 0
      ? params.areaM2 * model.fixedOpexPerM2Eur
      : capexEur * model.annualOpexRate;

  const deploymentCostEur = params.kind === 'mobile_barrier'
    ? params.lengthM * model.deploymentCostPerMEur * Math.max(0, params.deploymentCount)
    : 0;
  let replacementNpvEur = 0;
  let replacementNominalEur = 0;
  if (model.designLifeYears > 0 && params.horizonYears > model.designLifeYears) {
    for (let yr = model.designLifeYears; yr < params.horizonYears; yr += model.designLifeYears) {
      replacementNominalEur += capexEur;
      replacementNpvEur += capexEur / Math.pow(1 + Math.max(0, params.discountRate), yr);
    }
  }
  const lifecycleCostEur = capexEur + replacementNominalEur + annualOpexEur * params.horizonYears + deploymentCostEur;
  const npvCostEur = capexEur + replacementNpvEur + annualOpexEur * computeAnnuityFactor(params.horizonYears, params.discountRate) + deploymentCostEur;

  return {
    capexEur, annualOpexEur, deploymentCostEur, lifecycleCostEur, npvCostEur,
    lengthM: params.lengthM, areaM2: params.areaM2, storageVolumeM3: params.storageVolumeM3, meanHeightM: params.meanHeightM,
  };
}

/** Aggregates CapEx, annual OpEx, deployment, lifecycle & NPV costs across active defences. */
export function aggregateDefenceBudgetLedger(params: {
  readonly defences: readonly { readonly kind: DefenceKind; readonly cost: DefenceCostBreakdown }[];
  readonly budgetCapEur: number | null;
  readonly horizonYears: number;
  readonly discountRate: number;
}): DefenceBudgetLedger {
  const byKind = {} as Record<DefenceKind, {
    count: number; capexEur: number; annualOpexEur: number; deploymentCostEur: number;
    lifecycleCostEur: number; npvCostEur: number; lengthM: number; areaM2: number; storageVolumeM3: number;
  }>;
  for (const k of ALL_DEFENCE_KINDS) {
    byKind[k] = {
      count: 0, capexEur: 0, annualOpexEur: 0, deploymentCostEur: 0,
      lifecycleCostEur: 0, npvCostEur: 0, lengthM: 0, areaM2: 0, storageVolumeM3: 0,
    };
  }
  let totalCapexEur = 0; let totalAnnualOpexEur = 0; let totalDeploymentCostEur = 0;
  let totalLifecycleCostEur = 0; let totalNpvCostEur = 0;
  for (const d of params.defences) {
    const c = d.cost; const b = byKind[d.kind];
    b.count += 1; b.capexEur += c.capexEur; b.annualOpexEur += c.annualOpexEur;
    b.deploymentCostEur += c.deploymentCostEur; b.lifecycleCostEur += c.lifecycleCostEur;
    b.npvCostEur += c.npvCostEur; b.lengthM += c.lengthM; b.areaM2 += c.areaM2; b.storageVolumeM3 += c.storageVolumeM3;
    totalCapexEur += c.capexEur; totalAnnualOpexEur += c.annualOpexEur; totalDeploymentCostEur += c.deploymentCostEur;
    totalLifecycleCostEur += c.lifecycleCostEur; totalNpvCostEur += c.npvCostEur;
  }
  const remainingBudgetEur = params.budgetCapEur !== null ? params.budgetCapEur - totalCapexEur : null;
  return {
    horizonYears: params.horizonYears, discountRate: params.discountRate, budgetCapEur: params.budgetCapEur,
    measureCount: params.defences.length, totalCapexEur, totalAnnualOpexEur, totalDeploymentCostEur,
    totalLifecycleCostEur, totalNpvCostEur, remainingBudgetEur,
    overBudget: remainingBudgetEur !== null && remainingBudgetEur < 0, byKind,
  };
}

/** Propagates avoided-damage uncertainty bands honestly into Net Benefit and Benefit-Cost Ratio (BCR). */
export function evaluateDefenceBenefitCost(
  ledger: DefenceBudgetLedger, avoidedDamageEur: UncertaintyBandEur, useNpvCost = true,
): DefenceBenefitCostSummary {
  const costBasisEur = Math.max(0, useNpvCost ? ledger.totalNpvCostEur : ledger.totalLifecycleCostEur);
  const ratio = (benefit: number): number => (costBasisEur > 0 ? benefit / costBasisEur : benefit > 0 ? Infinity : 0);
  return {
    costBasisEur,
    avoidedDamageEur: { low: avoidedDamageEur.low, median: avoidedDamageEur.median, high: avoidedDamageEur.high },
    netBenefitEur: {
      low: avoidedDamageEur.low - costBasisEur, median: avoidedDamageEur.median - costBasisEur, high: avoidedDamageEur.high - costBasisEur,
    },
    benefitCostRatio: {
      low: ratio(avoidedDamageEur.low), median: ratio(avoidedDamageEur.median), high: ratio(avoidedDamageEur.high),
    },
  };
}
