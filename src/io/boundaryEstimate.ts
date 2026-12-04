/** Trust-boundary check of the optional `BoundarySpec.estimate` (Session 25.3). Dependency-free on purpose. */

function isFiniteNumber(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v); }

/** Trust-boundary check of `boundaries[i].estimate`. */
export function validateBoundaryEstimate(raw: unknown, path: string): void {
  if (raw === undefined) return;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TypeError(`${path} must be an object.`);
  const e = raw as Record<string, unknown>;
  const keys = e.kind === 'inflow' ? ['areaKm2', 'reliefM', 'cn'] : e.kind === 'rating' ? ['bedZ', 'slope', 'mapAreaKm2', 'mapReliefM', 'cn'] : null;
  if (!keys) throw new RangeError(`${path}.kind must be "inflow" or "rating".`);
  for (const k of keys) if (!isFiniteNumber(e[k])) throw new RangeError(`${path}.${k} must be a finite number.`);
  if (!(Number(e.cn) >= 1 && Number(e.cn) <= 100) || (e.areaKm2 !== undefined && Number(e.areaKm2) < 0)) throw new RangeError(`${path} is out of range.`);
  if (e.manualPeakM3s !== undefined && (!isFiniteNumber(e.manualPeakM3s) || e.manualPeakM3s < 0)) throw new RangeError(`${path}.manualPeakM3s must be ≥ 0.`);
}
