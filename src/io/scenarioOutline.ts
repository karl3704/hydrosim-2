import { type DomainEdgeMode } from '../core/state/domainTypes';
import { normalizedToCellPolygon, rasterizePolygonMask, type PolygonPoint } from './polygonMask';
import { encodeScenarioDomain } from './scenarioDomain';
import { type ScenarioFileV1 } from './scenarioTypes';

function gaugeTouchesMask(mask: Uint8Array, nx: number, a: readonly [number, number], b: readonly [number, number]): boolean {
  const n = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), 1);
  for (let k = 0; k <= n; k++) {
    const x = Math.round(a[0] + ((b[0] - a[0]) * k) / n);
    const y = Math.round(a[1] + ((b[1] - a[1]) * k) / n);
    if (mask[y * nx + x] === 1) return true;
  }
  return false;
}

/**
 * Cuts a scenario to a drawn map shape (Session 25.1): `outline` in normalized coordinates ([0..1]², y = north→south)
 * becomes the `domain` mask; gauges whose line lies completely outside the shape are dropped.
 * A shape covering every cell returns the scenario unchanged (plain rectangle).
 */
export function applyScenarioOutline(
  s: ScenarioFileV1, outline: readonly PolygonPoint[], edge: DomainEdgeMode,
): ScenarioFileV1 {
  const { nx, ny } = s.grid;
  const mask = rasterizePolygonMask(nx, ny, normalizedToCellPolygon(outline, nx, ny));
  const domain = encodeScenarioDomain(mask, edge);
  if (!domain) return s;
  const gauges = s.gauges.filter((g) => gaugeTouchesMask(mask, nx, g.cellsA, g.cellsB));
  return { ...s, gauges, domain };
}
