import { type Season } from '../core/state/vegetationSpecs';
import { type UncertaintyBandEur } from '../core/v2/defences';
import { type QualityPresetId } from '../renderer/rendererContracts';

export const MASS_ERROR_LIMIT = 1e-6;
export const MIN_UI_SPEED_MULTIPLIER = 1;
export const MAX_UI_SPEED_MULTIPLIER = 3600;

export const SPEED_PRESETS: readonly number[] = [1, 5, 10, 60, 300, 900, 3600] as const;
export const QUALITY_PRESET_IDS: readonly QualityPresetId[] = ['pi5', 'balanced', 'high'] as const;
export const SEASON_IDS: readonly Season[] = ['spring', 'summer', 'autumn', 'winter'] as const;

export function clampUiSpeedMultiplier(value: number): number {
  if (!Number.isFinite(value)) return MIN_UI_SPEED_MULTIPLIER;
  return Math.max(MIN_UI_SPEED_MULTIPLIER, Math.min(MAX_UI_SPEED_MULTIPLIER, value));
}

export function isMassErrorHealthy(relativeError: number): boolean {
  return Number.isFinite(relativeError) && Math.abs(relativeError) < MASS_ERROR_LIMIT;
}

/** Formats elapsed simulation seconds as `HH:MM:SS` or `Dd HH:MM:SS` for multi-day runs. */
export function formatSimTime(totalSec: number): string {
  const safe = Number.isFinite(totalSec) && totalSec > 0 ? Math.floor(totalSec) : 0;
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

/** Formats small scientific values (such as mass balance relative error) cleanly. */
export function formatScientific(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'NaN';
  if (value === 0) return '0.00e+0';
  return value.toExponential(digits);
}

/** Formats volumetric storage or cumulative fluxes in m³ with adaptive precision. */
export function formatVolumeM3(volumeM3: number): string {
  if (!Number.isFinite(volumeM3)) return '—';
  const abs = Math.abs(volumeM3);
  if (abs >= 1_000_000) return `${(volumeM3 / 1_000_000).toFixed(2)}M m³`;
  if (abs >= 10_000) return `${(volumeM3 / 1_000).toFixed(1)}k m³`;
  if (abs >= 100) return `${volumeM3.toFixed(0)} m³`;
  return `${volumeM3.toFixed(1)} m³`;
}

/** Formats discharge Q [m³/s] cleanly for virtual gauging stations and total outflow. */
export function formatDischarge(m3s: number): string {
  if (!Number.isFinite(m3s)) return '—';
  const abs = Math.abs(m3s);
  if (abs >= 100) return `${m3s.toFixed(1)} m³/s`;
  if (abs >= 1) return `${m3s.toFixed(2)} m³/s`;
  return `${m3s.toFixed(3)} m³/s`;
}

/** Formats water depth [m] cleanly. */
export function formatDepthM(depthM: number): string {
  if (!Number.isFinite(depthM)) return '—';
  return `${depthM.toFixed(2)} m`;
}

/** Formats rainfall rate [mm/h]. */
export function formatRainRate(mmPerHr: number): string {
  if (!Number.isFinite(mmPerHr)) return '—';
  return `${mmPerHr.toFixed(1)} mm/h`;
}

/** Formats timestep dt [s] with adaptive ms/s units. */
export function formatDtSec(dtSec: number): string {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return '—';
  if (dtSec < 0.1) return `${(dtSec * 1000).toFixed(1)} ms`;
  if (dtSec < 10) return `${dtSec.toFixed(2)} s`;
  return `${dtSec.toFixed(1)} s`;
}

/** Formats durations (lag time, limb durations, chart X-axis ticks) compactly. */
export function formatDurationCompact(totalSec: number | null): string {
  if (totalSec === null || !Number.isFinite(totalSec) || totalSec < 0) return '—';
  const rounded = Math.round(totalSec);
  if (rounded < 60) return `${rounded}s`;
  const days = Math.floor(rounded / 86_400);
  const hours = Math.floor((rounded % 86_400) / 3_600);
  const mins = Math.floor((rounded % 3_600) / 60);
  const secs = rounded % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Formats Euro amounts cleanly with adaptive k/M suffixes (used for defence budgets & uncertainty bounds). */
export function formatEurCompact(eur: number): string {
  if (!Number.isFinite(eur)) return '—';
  const sign = eur < 0 ? '−' : '';
  const abs = Math.abs(eur);
  if (abs >= 1_000_000) return `${sign}€${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}€${(abs / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${sign}€${(abs / 1_000).toFixed(1)}k`;
  return `${sign}€${Math.round(abs)}`;
}

/**
 * Formats an EU-JRC damage uncertainty band strictly as a [low – high] range.
 * Never returns a bare point scalar without bounds when median > 0.
 */
export function formatEurBand(band: UncertaintyBandEur): string {
  if (!Number.isFinite(band.low) || !Number.isFinite(band.high)) return '—';
  if (band.high <= 0 && band.low >= 0) return '€0';
  return `${formatEurCompact(band.low)} – ${formatEurCompact(band.high)}`;
}

/** Formats a Benefit-Cost Ratio (BCR) uncertainty band as `low – high×`. */
export function formatBcrBand(band: { readonly low: number; readonly median: number; readonly high: number }): string {
  if (!Number.isFinite(band.low) || !Number.isFinite(band.high)) return '—';
  return `${band.low.toFixed(2)} – ${band.high.toFixed(2)}×`;
}

/** Formats snow water equivalent [mm]. */
export function formatSnowMm(mm: number): string {
  if (!Number.isFinite(mm) || mm <= 0) return '0 mm';
  return mm >= 10 ? `${mm.toFixed(0)} mm` : `${mm.toFixed(1)} mm`;
}
