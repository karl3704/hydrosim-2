import { NO_BUILDING, type SimStateArena } from '../state/arena';
import { VEG_TYPES } from '../state/vegetationSpecs';
import { recordMassFluxes, type MassBalanceLedger } from './massBalance';

/**
 * Urban drainage (Session 28.1): a classroom-grade sewer / street-inlet sink.
 *
 * Every sealed town cell (land cover `URBAN`) and every building roof is connected to the
 * sewer. Each step the sewer takes up to `capacityMmPerHr` of surface water from such a cell
 * (inlet + pipe capacity expressed as a rain rate over the connected area, typical German
 * design: 20–30 mm/h). The water leaves the map (the sewer is assumed to discharge to a
 * treatment plant or a receiving water outside the map) and is booked in the mass ledger as
 * its own outflow term `cumDrainageM3`. Water above the capacity stays on the surface, so
 * ponding resumes as soon as the rain is heavier than the sewer can take.
 *
 * Roofs drain first: the sink runs before the building step, so roof water goes into the
 * sewer and only the part above the capacity overflows to the gutter cells next to the house.
 */

/** Typical design capacity of a German combined sewer, expressed as mm/h over sealed area. */
export const DEFAULT_DRAINAGE_CAPACITY_MM_PER_HR = 25;
/** Upper bound accepted by validators and the editor. */
export const MAX_DRAINAGE_CAPACITY_MM_PER_HR = 200;

export interface UrbanDrainageSpec {
  /** Sewer capacity [mm/h] over every connected cell; 0 switches the sewer off. */
  readonly capacityMmPerHr: number;
}

export interface UrbanDrainageCarry {
  readonly hCarry: Float32Array;
  readonly hPrev: Float32Array;
}

export function assertDrainageCapacity(capacityMmPerHr: number): void {
  if (!Number.isFinite(capacityMmPerHr) || capacityMmPerHr < 0 || capacityMmPerHr > MAX_DRAINAGE_CAPACITY_MM_PER_HR) {
    throw new RangeError(
      `drainage capacity must be finite in [0, ${MAX_DRAINAGE_CAPACITY_MM_PER_HR}] mm/h, got ${capacityMmPerHr}.`,
    );
  }
}

/** Collects the cells connected to the sewer: sealed town cells and building roofs inside the map. */
export function collectDrainageCells(arena: SimStateArena): Int32Array {
  const { cellCount, landuseId, vegType, buildingId } = arena;
  const mask = arena.domain.state?.mask ?? null;
  const out: number[] = [];
  for (let i = 0; i < cellCount; i++) {
    if (mask !== null && mask[i] === 0) continue;
    if (landuseId[i] === VEG_TYPES.URBAN || vegType[i] === VEG_TYPES.URBAN || buildingId[i] !== NO_BUILDING) out.push(i);
  }
  return Int32Array.from(out);
}

/**
 * Removes up to `capacityDepthM` of surface water from every listed cell (Kahan-exact with the
 * engine's depth carry) and returns the drained volume [m^3]. Momentum is scaled with the depth.
 */
export function drainCells(
  arena: SimStateArena, cells: Int32Array, capacityDepthM: number, carry: UrbanDrainageCarry,
): number {
  if (!(capacityDepthM > 0) || cells.length === 0) return 0;
  const { h, qx, qy } = arena;
  const { hCarry, hPrev } = carry;
  let drainedDepthSum = 0;
  for (let k = 0; k < cells.length; k++) {
    const i = cells[k]!;
    const hCur = h[i] ?? 0;
    const hExact = hCur === (hPrev[i] ?? 0) ? hCur + (hCarry[i] ?? 0) : hCur;
    if (!(hExact > 0)) continue;
    const take = hExact < capacityDepthM ? hExact : capacityDepthM;
    const hNewExact = hExact - take;
    const hNext = hNewExact > 0 ? Math.fround(hNewExact) : 0;
    h[i] = hNext; hPrev[i] = hNext; hCarry[i] = hNewExact > 0 ? hNewExact - hNext : 0;
    if (hNext <= 0) { qx[i] = 0; qy[i] = 0; } else if (hCur > 0) {
      const ratio = hNext / hCur;
      qx[i] = (qx[i] ?? 0) * ratio; qy[i] = (qy[i] ?? 0) * ratio;
    }
    drainedDepthSum += take;
  }
  return drainedDepthSum * arena.config.dx * arena.config.dx;
}

/** Stateful sewer of one engine: capacity, the connected-cell list (rebuilt lazily) and the drained total. */
export class UrbanDrainage {
  private capacityMmPerHr: number;
  private cells: Int32Array | null = null;
  private cumDrainedM3 = 0;

  constructor(spec: UrbanDrainageSpec) {
    assertDrainageCapacity(spec.capacityMmPerHr);
    this.capacityMmPerHr = spec.capacityMmPerHr;
  }

  getCapacityMmPerHr(): number { return this.capacityMmPerHr; }
  getCumDrainedM3(): number { return this.cumDrainedM3; }
  getConnectedCellCount(arena: SimStateArena): number { return this.ensureCells(arena).length; }

  setCapacityMmPerHr(capacityMmPerHr: number): void {
    assertDrainageCapacity(capacityMmPerHr);
    this.capacityMmPerHr = capacityMmPerHr;
  }

  /** Call after buildings or land cover changed so the connected cells are collected again. */
  markCellsDirty(): void { this.cells = null; }

  /** Drains one step and books the volume as `cumDrainageM3` in the ledger. */
  step(arena: SimStateArena, dtSec: number, carry: UrbanDrainageCarry, ledger: MassBalanceLedger): number {
    if (this.capacityMmPerHr <= 0 || !(dtSec > 0)) return 0;
    const capacityDepthM = (this.capacityMmPerHr / 1000 / 3600) * dtSec;
    const drainedM3 = drainCells(arena, this.ensureCells(arena), capacityDepthM, carry);
    if (drainedM3 > 0) {
      recordMassFluxes(ledger, { drainageM3: drainedM3 });
      this.cumDrainedM3 += drainedM3;
    }
    return drainedM3;
  }

  private ensureCells(arena: SimStateArena): Int32Array {
    if (this.cells === null) this.cells = collectDrainageCells(arena);
    return this.cells;
  }
}
