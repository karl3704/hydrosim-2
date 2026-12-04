import { type GridConfig, type SimStateArena } from '../core/state/arena';
import { countMaskInside, installDomainMask, type DomainMaskState } from '../core/state/domainMask';
import { decodeUint8Rle, encodeUint8Rle } from './rasterEncoding';
import { type ScenarioDomainV1, type ScenarioFileV1 } from './scenarioTypes';

/** Smallest allowed map shape [cells] — one 16×16 block, so a map never degenerates into a few stray cells. */
export const MIN_DOMAIN_CELLS = 256;

const EDGE_MODES = new Set<string>(['wall', 'outfall']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Decodes `domain.maskRle` (values 0/1, exact length) into a fresh mask. */
export function decodeScenarioDomainMask(domain: ScenarioDomainV1, cellCount: number): Uint8Array {
  return decodeUint8Rle(domain.maskRle, cellCount, 'domain.maskRle', 1);
}

/** Trust-boundary validation of the optional `domain` block. */
export function validateScenarioDomain(raw: unknown, grid: GridConfig): void {
  if (raw === undefined) return;
  if (!isRecord(raw)) throw new TypeError('domain must be an object.');
  if (typeof raw.edge !== 'string' || !EDGE_MODES.has(raw.edge)) {
    throw new RangeError(`domain.edge must be "wall" or "outfall", got "${String(raw.edge)}".`);
  }
  if (!Array.isArray(raw.maskRle)) throw new TypeError('domain.maskRle must be an array.');
  const cellCount = grid.nx * grid.ny;
  const mask = decodeUint8Rle(raw.maskRle as readonly number[], cellCount, 'domain.maskRle', 1);
  const inside = countMaskInside(mask, cellCount);
  if (inside < Math.min(MIN_DOMAIN_CELLS, cellCount)) {
    throw new RangeError(`domain covers only ${inside} cells; at least ${MIN_DOMAIN_CELLS} are required.`);
  }
}

/** Builds the scenario `domain` block, or undefined when every cell is inside (plain rectangle). */
export function encodeScenarioDomain(mask: Uint8Array, edge: ScenarioDomainV1['edge']): ScenarioDomainV1 | undefined {
  let allInside = true;
  for (let i = 0; i < mask.length; i++) if (mask[i] !== 1) { allInside = false; break; }
  return allInside ? undefined : { maskRle: encodeUint8Rle(mask), edge };
}

/** Domain block of a live arena (for Save File / editor export). */
export function extractScenarioDomain(arena: SimStateArena): ScenarioDomainV1 | undefined {
  const st = arena.domain.state;
  return st ? { maskRle: encodeUint8Rle(st.mask), edge: st.edge } : undefined;
}

/** Installs the scenario's map shape on a hydrated arena (no-op without a `domain` block). */
export function applyScenarioDomain(arena: SimStateArena, scenario: ScenarioFileV1): DomainMaskState | null {
  if (!scenario.domain) return null;
  return installDomainMask(arena, decodeScenarioDomainMask(scenario.domain, arena.cellCount), scenario.domain.edge);
}
