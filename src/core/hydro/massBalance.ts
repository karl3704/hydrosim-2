import { type SimStateArena } from '../state/arena';

/** Maximum allowable relative mass conservation error per project specification. */
export const MASS_BALANCE_TOLERANCE = 1e-6;

export interface MassBalanceLedger {
  initialStorageM3: number;
  currentStorageM3: number;
  cumRainM3: number;
  cumInflowM3: number;
  cumOutflowM3: number;
  cumEtM3: number;
  /** Session 28.1: water taken by the urban sewer (leaves the map, own outflow term). */
  cumDrainageM3: number;
  relativeError: number;
}

export interface StorageBreakdown {
  readonly surfaceM3: number;
  readonly subsurfaceM3: number;
  readonly canopyM3: number;
  readonly snowM3: number;
  readonly totalM3: number;
}

export interface MassFluxDelta {
  readonly rainM3?: number;
  readonly inflowM3?: number;
  readonly outflowM3?: number;
  readonly etM3?: number;
  readonly drainageM3?: number;
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and >= 0, got ${value}.`);
  }
}

/** Row-wise Float64 summation reduces rounding drift on large grids (up to 1024^2). */
function sumCellField(field: Float32Array, nx: number, ny: number): number {
  let total = 0;
  for (let y = 0; y < ny; y++) {
    const rowStart = y * nx;
    let rowSum = 0;
    for (let x = 0; x < nx; x++) {
      rowSum += field[rowStart + x] ?? 0;
    }
    total += rowSum;
  }
  return total;
}

/** Computes Float64 total water volume [m^3] across surface, subsurface, canopy, and snow. */
export function computeArenaStorage(arena: SimStateArena): StorageBreakdown {
  const { nx, ny, dx, nLayers } = arena.config;
  const cellCount = arena.cellCount;
  const cellArea = dx * dx;

  const surfaceM3 = sumCellField(arena.h, nx, ny) * cellArea;
  const canopyM3 = sumCellField(arena.canopyStorage, nx, ny) * cellArea;
  const snowM3 = sumCellField(arena.snowSwe, nx, ny) * cellArea;

  let subsurfaceDepthSum = 0;
  for (let layer = 0; layer < nLayers; layer++) {
    const layerOffset = layer * cellCount;
    let layerSum = 0;
    for (let y = 0; y < ny; y++) {
      const rowOffset = layerOffset + y * nx;
      let rowSum = 0;
      for (let x = 0; x < nx; x++) {
        const idx = rowOffset + x;
        rowSum += (arena.layerTheta[idx] ?? 0) * (arena.layerDz[idx] ?? 0);
      }
      layerSum += rowSum;
    }
    subsurfaceDepthSum += layerSum;
  }
  const subsurfaceM3 = subsurfaceDepthSum * cellArea;

  return {
    surfaceM3,
    subsurfaceM3,
    canopyM3,
    snowM3,
    totalM3: surfaceM3 + subsurfaceM3 + canopyM3 + snowM3,
  };
}

export function createMassBalanceLedger(initialStorageM3: number): MassBalanceLedger {
  assertNonNegativeFinite(initialStorageM3, 'initialStorageM3');
  return {
    initialStorageM3,
    currentStorageM3: initialStorageM3,
    cumRainM3: 0,
    cumInflowM3: 0,
    cumOutflowM3: 0,
    cumEtM3: 0,
    cumDrainageM3: 0,
    relativeError: 0,
  };
}

export function createMassBalanceLedgerFromArena(arena: SimStateArena): MassBalanceLedger {
  return createMassBalanceLedger(computeArenaStorage(arena).totalM3);
}

export function getExpectedStorageM3(ledger: MassBalanceLedger): number {
  return (
    ledger.initialStorageM3 +
    ledger.cumRainM3 +
    ledger.cumInflowM3 -
    ledger.cumOutflowM3 -
    ledger.cumEtM3 -
    ledger.cumDrainageM3
  );
}

export function getMassBalanceErrorM3(ledger: MassBalanceLedger): number {
  return ledger.currentStorageM3 - getExpectedStorageM3(ledger);
}

export function computeRelativeMassError(ledger: MassBalanceLedger): number {
  const absResidual = Math.abs(getMassBalanceErrorM3(ledger));
  const totalInputs = ledger.initialStorageM3 + ledger.cumRainM3 + ledger.cumInflowM3;
  if (totalInputs === 0) {
    return absResidual === 0 ? 0 : 1;
  }
  return absResidual / Math.max(totalInputs, 1e-3);
}

/** Stricter throughput-normalized mass error: |Error| / max(V_rain + V_in + V_out + V_ET + V_sewer, 1e-3). */
export function computeThroughputMassError(ledger: MassBalanceLedger): number {
  const absResidual = Math.abs(getMassBalanceErrorM3(ledger));
  const throughput = ledger.cumRainM3 + ledger.cumInflowM3 + ledger.cumOutflowM3 + ledger.cumEtM3 + ledger.cumDrainageM3;
  if (throughput === 0) {
    return computeRelativeMassError(ledger);
  }
  return absResidual / Math.max(throughput, 1e-3);
}

export function recordMassFluxes(ledger: MassBalanceLedger, delta: MassFluxDelta): void {
  if (delta.rainM3 !== undefined) {
    assertNonNegativeFinite(delta.rainM3, 'rainM3');
    ledger.cumRainM3 += delta.rainM3;
  }
  if (delta.inflowM3 !== undefined) {
    assertNonNegativeFinite(delta.inflowM3, 'inflowM3');
    ledger.cumInflowM3 += delta.inflowM3;
  }
  if (delta.outflowM3 !== undefined) {
    assertNonNegativeFinite(delta.outflowM3, 'outflowM3');
    ledger.cumOutflowM3 += delta.outflowM3;
  }
  if (delta.etM3 !== undefined) {
    assertNonNegativeFinite(delta.etM3, 'etM3');
    ledger.cumEtM3 += delta.etM3;
  }
  if (delta.drainageM3 !== undefined) {
    assertNonNegativeFinite(delta.drainageM3, 'drainageM3');
    ledger.cumDrainageM3 += delta.drainageM3;
  }
  ledger.relativeError = computeRelativeMassError(ledger);
}

export function updateMassBalance(ledger: MassBalanceLedger, currentStorageM3: number): number {
  assertNonNegativeFinite(currentStorageM3, 'currentStorageM3');
  ledger.currentStorageM3 = currentStorageM3;
  ledger.relativeError = computeRelativeMassError(ledger);
  return ledger.relativeError;
}

export function reconcileArenaMassBalance(
  ledger: MassBalanceLedger,
  arena: SimStateArena,
): StorageBreakdown {
  const breakdown = computeArenaStorage(arena);
  updateMassBalance(ledger, breakdown.totalM3);
  return breakdown;
}

export function isMassConserved(
  ledger: MassBalanceLedger,
  tolerance: number = MASS_BALANCE_TOLERANCE,
): boolean {
  return Number.isFinite(ledger.relativeError) && ledger.relativeError < tolerance;
}

export function cloneMassBalanceLedger(ledger: MassBalanceLedger): MassBalanceLedger {
  return {
    initialStorageM3: ledger.initialStorageM3,
    currentStorageM3: ledger.currentStorageM3,
    cumRainM3: ledger.cumRainM3,
    cumInflowM3: ledger.cumInflowM3,
    cumOutflowM3: ledger.cumOutflowM3,
    cumEtM3: ledger.cumEtM3,
    cumDrainageM3: ledger.cumDrainageM3,
    relativeError: ledger.relativeError,
  };
}
