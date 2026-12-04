import { createGridConfig, DEFAULT_SUBSURFACE_LAYERS, estimateArenaByteLength } from '../core/state/arena';

/**
 * Device budget (Session 25.1) — replaces fixed map-size caps with an honest estimate for THIS device:
 * memory from the grid (+ render/transfer buffers) against a share of `navigator.deviceMemory`, and an
 * approximate real-time factor from the number of map cells, the cell size and the CPU class.
 * The numbers are rough (calibrated on Session 25 measurements) and the user may always override them.
 */
export interface DeviceProfile {
  /** Approximate RAM [GB] (`navigator.deviceMemory`, Chrome caps it at 8; 4 when unknown). */
  readonly memoryGb: number;
  readonly memoryKnown: boolean;
  /** Logical CPU cores (`navigator.hardwareConcurrency`, 4 when unknown). */
  readonly cores: number;
}

export interface BudgetGrid {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  /** Cells inside the map shape (default: all). Only these cost compute time. */
  readonly mapCells?: number;
  readonly nLayers?: number;
}

export type BudgetWarning = 'memory_over' | 'memory_tight' | 'slow' | 'coarse_streams' | 'too_large';
export type BudgetSpeedTier = 'smooth' | 'ok' | 'slow';

export interface BudgetEstimate {
  readonly cells: number;
  readonly mapCells: number;
  readonly memoryMb: number;
  readonly budgetMb: number;
  /** Approximate achievable speed [× real time] during a storm on this device. */
  readonly approxSpeed: number;
  readonly speedTier: BudgetSpeedTier;
  /** Width [m] below which streams/ditches are not resolved (two cells). */
  readonly smallestStreamM: number;
  readonly warnings: readonly BudgetWarning[];
}

/** Technical ceiling of one map side [cells] (typed arrays, WebAssembly memory, JSON size) — not a comfort limit. */
export const BUDGET_MAX_CELLS_PER_SIDE = 2048;
/** Share of the device memory one simulation tab may plan to use. */
const MEMORY_SHARE = 0.25;
/** Render textures, double-buffered frames, Kahan carries and UI copies [bytes per cell] + fixed app overhead [MB]. */
const RENDER_BYTES_PER_CELL = 140;
const BASE_APP_MB = 60;
/**
 * Calibration (Chrome, WebAssembly, Snapdragon X on battery, Sessions 25/25.1): 256² × 72 % at 8.9 m ≈ 39×,
 * 1024² at 1 m ≈ 4.6× → ~45× for 256² map cells on mains power. Coarser cells help only a little because
 * rain/soil loops run every step and the SWE step is capped at 1 s.
 */
const REF_SPEED = 45;
const REF_CELLS = 256 * 256;
const REF_DX_M = 2;

export function readDeviceProfile(nav?: { readonly deviceMemory?: number; readonly hardwareConcurrency?: number }): DeviceProfile {
  const mem = nav?.deviceMemory;
  const cores = nav?.hardwareConcurrency;
  const memoryKnown = typeof mem === 'number' && Number.isFinite(mem) && mem > 0;
  return {
    memoryGb: memoryKnown ? mem : 4,
    memoryKnown,
    cores: typeof cores === 'number' && Number.isFinite(cores) && cores > 0 ? cores : 4,
  };
}

/** Single-thread speed proxy: few cores usually means a small/low-power CPU (e.g. Raspberry Pi 5, Chromebook). */
function cpuFactor(cores: number): number {
  if (cores >= 8) return 1;
  if (cores >= 6) return 0.8;
  return 0.45;
}

export function estimateMemoryMb(grid: BudgetGrid): number {
  const config = createGridConfig({ nx: grid.nx, ny: grid.ny, dx: grid.dx, nLayers: grid.nLayers ?? DEFAULT_SUBSURFACE_LAYERS });
  const cells = grid.nx * grid.ny;
  return (estimateArenaByteLength(config) + cells * RENDER_BYTES_PER_CELL) / (1024 * 1024) + BASE_APP_MB;
}

export function estimateDeviceBudget(grid: BudgetGrid, device: DeviceProfile): BudgetEstimate {
  const cells = grid.nx * grid.ny;
  const mapCells = Math.max(1, Math.min(cells, grid.mapCells ?? cells));
  const memoryMb = estimateMemoryMb(grid);
  const budgetMb = device.memoryGb * 1024 * MEMORY_SHARE;
  // Only the SWE step skips cells outside the shape; rain/soil loops still visit the whole rectangle (measured 25.1).
  const effectiveCells = 0.6 * cells + 0.4 * mapCells;
  const approxSpeed = REF_SPEED * Math.pow(REF_CELLS / effectiveCells, 0.8) * Math.pow(Math.min(grid.dx, 4) / REF_DX_M, 0.3) * cpuFactor(device.cores);
  const speedTier: BudgetSpeedTier = approxSpeed >= 30 ? 'smooth' : approxSpeed >= 8 ? 'ok' : 'slow';
  const warnings: BudgetWarning[] = [];
  if (grid.nx > BUDGET_MAX_CELLS_PER_SIDE || grid.ny > BUDGET_MAX_CELLS_PER_SIDE) warnings.push('too_large');
  if (memoryMb > budgetMb) warnings.push('memory_over');
  else if (memoryMb > 0.6 * budgetMb) warnings.push('memory_tight');
  if (speedTier === 'slow') warnings.push('slow');
  if (grid.dx >= 8) warnings.push('coarse_streams');
  return { cells, mapCells, memoryMb, budgetMb, approxSpeed, speedTier, smallestStreamM: 2 * grid.dx, warnings };
}

/**
 * Suggests the finest cell size from `sizes` (ascending) whose grid fits the technical ceiling, stays under
 * 60 % of the memory budget and still runs at ≥ 20× real time. Falls back to the coarsest size.
 */
export function suggestCellSize(
  widthM: number, lengthM: number, sizes: readonly number[], device: DeviceProfile, mapFraction = 1,
): number {
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const dx of sorted) {
    const nx = Math.max(16, Math.round(widthM / dx / 16) * 16);
    const ny = Math.max(16, Math.round(lengthM / dx / 16) * 16);
    if (nx > BUDGET_MAX_CELLS_PER_SIDE || ny > BUDGET_MAX_CELLS_PER_SIDE) continue;
    const est = estimateDeviceBudget({ nx, ny, dx, mapCells: Math.round(nx * ny * mapFraction) }, device);
    if (est.memoryMb <= 0.6 * est.budgetMb && est.approxSpeed >= 20) return dx;
  }
  return sorted[sorted.length - 1]!;
}
