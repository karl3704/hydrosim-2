import { type Season } from '../core/state/vegetationSpecs';
import { type UncertaintyBandEur } from '../core/v2/defences';
import { type Locale } from '../i18n/i18n';
import { type QualityPresetId } from '../renderer/rendererContracts';

export const MASS_ERROR_LIMIT = 1e-6;
export const MIN_UI_SPEED_MULTIPLIER = 1;
export const MAX_UI_SPEED_MULTIPLIER = 3600;
/** Shared upper limit [mm] for the UI snowpack slider and SimController clamp (P2-5). */
export const MAX_UI_SNOW_INIT_MM = 500;
/** Session 28.1: editor range of the town sewer capacity [mm/h]. */
export const MAX_UI_DRAINAGE_MM_PER_HR = 60;

export const SPEED_PRESETS: readonly number[] = [1, 5, 10, 60, 300, 900, 3600] as const;
export const QUALITY_PRESET_IDS: readonly QualityPresetId[] = ['pi5', 'balanced', 'high'] as const;
export const SEASON_IDS: readonly Season[] = ['spring', 'summer', 'autumn', 'winter'] as const;

export function formatFixedLocale(value: number, digits: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(value)) return '—';
  let s = value.toFixed(digits);
  // Tiny negative values (e.g. -1e-9 m³/s gauge noise) must never display as "-0.000".
  if (/^-0(?:\.0+)?$/.test(s)) s = s.slice(1);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Auto-selects initial display quality tier from device DPR & CPU core count (P2-7). */
export function detectInitialQualityPreset(): QualityPresetId {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'pi5';
  const dpr = Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
  const cores = typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 4;
  if (dpr >= 1.25 && cores >= 4) return 'balanced';
  return 'pi5';
}

function fmtFixed(value: number, digits: number, locale: Locale = 'en'): string {
  return formatFixedLocale(value, digits, locale);
}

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
export function formatVolumeM3(volumeM3: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(volumeM3)) return '—';
  const abs = Math.abs(volumeM3);
  if (abs >= 1_000_000) return `${fmtFixed(volumeM3 / 1_000_000, 2, locale)}M m³`;
  if (abs >= 10_000) return `${fmtFixed(volumeM3 / 1_000, 1, locale)}k m³`;
  if (abs >= 100) return `${fmtFixed(volumeM3, 0, locale)} m³`;
  return `${fmtFixed(volumeM3, 1, locale)} m³`;
}

/** Formats discharge Q [m³/s] cleanly for virtual gauging stations and total outflow. */
export function formatDischarge(m3s: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(m3s)) return '—';
  const abs = Math.abs(m3s);
  if (abs >= 100) return `${fmtFixed(m3s, 1, locale)} m³/s`;
  if (abs >= 1) return `${fmtFixed(m3s, 2, locale)} m³/s`;
  return `${fmtFixed(m3s, 3, locale)} m³/s`;
}

/** Formats water depth [m] cleanly. */
export function formatDepthM(depthM: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(depthM)) return '—';
  return `${fmtFixed(depthM, 2, locale)} m`;
}

/** Formats rainfall rate [mm/h]. */
export function formatRainRate(mmPerHr: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(mmPerHr)) return '—';
  return `${fmtFixed(mmPerHr, 1, locale)} mm/h`;
}

/** Formats timestep dt [s] with adaptive ms/s units. */
export function formatDtSec(dtSec: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return '—';
  if (dtSec < 0.1) return `${fmtFixed(dtSec * 1000, 1, locale)} ms`;
  if (dtSec < 10) return `${fmtFixed(dtSec, 2, locale)} s`;
  return `${fmtFixed(dtSec, 1, locale)} s`;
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

/** Formats Euro amounts cleanly with locale-appropriate suffixes (EN: €1.25M / €42k; DE: 1,25 Mio. € / 42 Tsd. €). */
export function formatEurCompact(eur: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(eur)) return '—';
  const sign = eur < 0 ? '−' : '';
  const abs = Math.abs(eur);
  if (locale === 'de') {
    if (abs >= 1_000_000) return `${sign}${fmtFixed(abs / 1_000_000, 2, 'de')} Mio. €`;
    if (abs >= 10_000) return `${sign}${fmtFixed(abs / 1_000, 0, 'de')} Tsd. €`;
    if (abs >= 1_000) return `${sign}${fmtFixed(abs / 1_000, 1, 'de')} Tsd. €`;
    return `${sign}${Math.round(abs)} €`;
  }
  if (abs >= 1_000_000) return `${sign}€${fmtFixed(abs / 1_000_000, 2, 'en')}M`;
  if (abs >= 10_000) return `${sign}€${fmtFixed(abs / 1_000, 0, 'en')}k`;
  if (abs >= 1_000) return `${sign}€${fmtFixed(abs / 1_000, 1, 'en')}k`;
  return `${sign}€${Math.round(abs)}`;
}

/**
 * Formats an EU-JRC damage uncertainty band strictly as a [low – high] range.
 * Never returns a bare point scalar without bounds when median > 0.
 */
export function formatEurBand(band: UncertaintyBandEur, locale: Locale = 'en'): string {
  if (!Number.isFinite(band.low) || !Number.isFinite(band.high)) return '—';
  if (band.high <= 0 && band.low >= 0) return locale === 'de' ? '0 €' : '€0';
  return `${formatEurCompact(band.low, locale)} – ${formatEurCompact(band.high, locale)}`;
}

/** Formats a Benefit-Cost Ratio (BCR) uncertainty band honestly to 1 decimal place (`low – high×`, P2-6). */
export function formatBcrBand(
  band: { readonly low: number; readonly median: number; readonly high: number },
  locale: Locale = 'en',
): string {
  if (!Number.isFinite(band.low) || !Number.isFinite(band.high)) return '—';
  return `${fmtFixed(band.low, 1, locale)} – ${fmtFixed(band.high, 1, locale)}×`;
}

/** Formats snow water equivalent [mm]. */
export function formatSnowMm(mm: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(mm) || mm <= 0) return '0 mm';
  return mm >= 10 ? `${fmtFixed(mm, 0, locale)} mm` : `${fmtFixed(mm, 1, locale)} mm`;
}

/** Formats area [m² or ha] cleanly with locale-aware decimal separator. */
export function formatAreaM2(areaM2: number, locale: Locale = 'en'): string {
  if (!Number.isFinite(areaM2) || areaM2 <= 0) return '0 m²';
  if (areaM2 >= 10_000) return `${fmtFixed(areaM2 / 10_000, 2, locale)} ha`;
  return `${Math.round(areaM2)} m²`;
}
