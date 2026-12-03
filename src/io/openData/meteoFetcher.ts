import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { validateScenarioFileV1 } from '../scenarioCodec';
import { type ScenarioFileV1 } from '../scenarioTypes';
import { SCENARIO_LIMITS } from '../scenarioValidators';
import { OpenDataDemError } from './geoBbox';
import { type FetchLike } from './terrariumFetcher';

export type OpenMeteoMode = 'forecast' | 'historical';

export interface OpenMeteoFetchOptions {
  readonly latitude: number;
  readonly longitude: number;
  readonly mode: OpenMeteoMode;
  /** Number of forecast days in [1, 7] (used when mode === 'forecast', default 2). */
  readonly forecastDays?: number;
  /** Inclusive ISO date YYYY-MM-DD (required when mode === 'historical'). */
  readonly startDate?: string;
  /** Inclusive ISO date YYYY-MM-DD (required when mode === 'historical'). */
  readonly endDate?: string;
  readonly baseUrl?: string;
  readonly fetchFn?: FetchLike;
  readonly signal?: AbortSignal;
}

export interface OpenMeteoResult {
  readonly mode: OpenMeteoMode;
  readonly latitude: number;
  readonly longitude: number;
  /** Model grid-cell elevation [m ASL] returned by Open-Meteo, wired to v2Data.snowRefElevationM. */
  readonly referenceElevationM: number;
  readonly hyetograph: StormHyetograph;
  readonly totalPrecipitationMm: number;
  readonly peakIntensityMmPerHr: number;
  readonly minTempC: number;
  readonly maxTempC: number;
  readonly durationHours: number;
  readonly startTimeIso: string;
  readonly endTimeIso: string;
}

export interface HistoricalStormHint {
  readonly startDate: string;
  readonly endDate: string;
}

export const OPEN_METEO_FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
export const OPEN_METEO_ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
export const MAX_HISTORICAL_WINDOW_DAYS = 14;

/** Curated historical flood-event date ranges matching OPEN_DATA_REGION_PRESETS IDs. */
export const OPEN_DATA_HISTORICAL_STORM_HINTS: Readonly<Record<string, HistoricalStormHint>> = Object.freeze({
  'ahr-valley': { startDate: '2021-07-14', endDate: '2021-07-15' },
  boscastle: { startDate: '2004-08-16', endDate: '2004-08-16' },
  lauterbrunnen: { startDate: '2024-06-21', endDate: '2024-06-22' },
  elztal: { startDate: '2024-05-31', endDate: '2024-06-01' },
  passau: { startDate: '2013-06-01', endDate: '2013-06-03' },
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDateUtcMs(dateStr: string): number {
  if (!ISO_DATE_RE.test(dateStr)) return Number.NaN;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) return Number.NaN;
  const normalized = new Date(ms).toISOString().slice(0, 10);
  return normalized === dateStr ? ms : Number.NaN;
}

/** Validates Open-Meteo query options and builds the direct CORS GET URL. */
export function buildOpenMeteoUrl(options: OpenMeteoFetchOptions): string {
  const { latitude, longitude, mode } = options;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new OpenDataDemError('open_data_invalid_bbox', 'Open-Meteo coordinates must lie within valid WGS84 bounds.');
  }
  const base = (options.baseUrl ?? (mode === 'historical' ? OPEN_METEO_ARCHIVE_URL : OPEN_METEO_FORECAST_URL))
    .replace(/\?+$/, '');
  const params = new URLSearchParams({
    latitude: latitude.toFixed(4),
    longitude: longitude.toFixed(4),
    hourly: 'precipitation,temperature_2m',
    timezone: 'UTC',
  });

  if (mode === 'historical') {
    const startDate = options.startDate?.trim() ?? '';
    const endDate = options.endDate?.trim() ?? startDate;
    const startMs = parseIsoDateUtcMs(startDate);
    const endMs = parseIsoDateUtcMs(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new OpenDataDemError('open_data_invalid_bbox', 'Historical weather dates must be valid YYYY-MM-DD with end >= start.');
    }
    const spanDays = Math.round((endMs - startMs) / 86_400_000) + 1;
    if (spanDays > MAX_HISTORICAL_WINDOW_DAYS) {
      throw new OpenDataDemError(
        'open_data_bbox_too_large',
        `Historical weather range (${spanDays} days) exceeds maximum of ${MAX_HISTORICAL_WINDOW_DAYS} days.`,
      );
    }
    params.set('start_date', startDate);
    params.set('end_date', endDate);
  } else {
    const days = Math.max(1, Math.min(7, Math.round(options.forecastDays ?? 2)));
    params.set('forecast_days', String(days));
  }
  return `${base}?${params.toString()}`;
}

interface RawOpenMeteoPayload {
  readonly latitude?: number;
  readonly longitude?: number;
  readonly elevation?: number;
  readonly error?: boolean;
  readonly reason?: string;
  readonly hourly?: {
    readonly time?: readonly unknown[];
    readonly precipitation?: readonly unknown[];
    readonly temperature_2m?: readonly unknown[];
  };
}

function parseStepDurationSec(times: readonly unknown[], idx: number): number {
  if (idx + 1 < times.length && typeof times[idx] === 'string' && typeof times[idx + 1] === 'string') {
    const t0 = Date.parse(`${times[idx]}Z`);
    const t1 = Date.parse(`${times[idx + 1]}Z`);
    const diff = (t1 - t0) / 1000;
    if (Number.isFinite(diff) && diff >= 60 && diff <= 86_400) return Math.round(diff);
  }
  return 3600;
}

/** Parses an Open-Meteo hourly JSON response into a StormHyetograph + elevation reference. */
export function parseOpenMeteoResponse(
  raw: unknown,
  mode: OpenMeteoMode,
  fallbackLat: number,
  fallbackLon: number,
): OpenMeteoResult {
  if (!raw || typeof raw !== 'object') {
    throw new OpenDataDemError('open_data_decode_error', 'Open-Meteo response is not a JSON object.');
  }
  const data = raw as RawOpenMeteoPayload;
  if (data.error === true) {
    throw new OpenDataDemError('open_data_network_error', `Open-Meteo error: ${data.reason ?? 'unknown'}`);
  }
  const hourly = data.hourly;
  if (!hourly || !Array.isArray(hourly.time) || !Array.isArray(hourly.precipitation)) {
    throw new OpenDataDemError('open_data_decode_error', 'Open-Meteo response is missing hourly precipitation series.');
  }
  const count = Math.min(hourly.time.length, hourly.precipitation.length, SCENARIO_LIMITS.maxHyetographSegments);
  if (count === 0) {
    throw new OpenDataDemError('open_data_empty', 'Open-Meteo returned zero hourly data points for this period.');
  }

  const temps = Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m : [];
  const segments: Array<StormHyetograph['segments'][number]> = [];
  let lastValidTemp = 12;
  for (let i = 0; i < count; i++) {
    const rawT = temps[i];
    if (typeof rawT === 'number' && Number.isFinite(rawT)) {
      lastValidTemp = rawT;
      break;
    }
  }

  let totalPrecipMm = 0;
  let peakIntensity = 0;
  let minTemp = Number.POSITIVE_INFINITY;
  let maxTemp = Number.NEGATIVE_INFINITY;
  let totalSec = 0;

  for (let i = 0; i < count; i++) {
    const durationSec = parseStepDurationSec(hourly.time, i);
    if (totalSec + durationSec > SCENARIO_LIMITS.maxHyetographDurationSec) break;
    const rawP = hourly.precipitation[i];
    const precipMm = typeof rawP === 'number' && Number.isFinite(rawP) && rawP > 0 ? rawP : 0;
    const intensityMmPerHr = Math.round(((precipMm * 3600) / durationSec) * 100) / 100;
    const rawT = temps[i];
    const tempC = typeof rawT === 'number' && Number.isFinite(rawT)
      ? Math.max(-60, Math.min(60, Math.round(rawT * 10) / 10))
      : lastValidTemp;
    lastValidTemp = tempC;

    segments.push({ durationSec, intensityMmPerHr, tempC });
    totalPrecipMm += precipMm;
    if (intensityMmPerHr > peakIntensity) peakIntensity = intensityMmPerHr;
    if (tempC < minTemp) minTemp = tempC;
    if (tempC > maxTemp) maxTemp = tempC;
    totalSec += durationSec;
  }

  if (segments.length === 0) {
    throw new OpenDataDemError('open_data_empty', 'Open-Meteo returned no usable storm segments.');
  }
  const rawElev = typeof data.elevation === 'number' && Number.isFinite(data.elevation) ? data.elevation : 0;
  const referenceElevationM = Math.max(-500, Math.min(10_000, Math.round(rawElev * 10) / 10));
  return {
    mode,
    latitude: typeof data.latitude === 'number' && Number.isFinite(data.latitude) ? data.latitude : fallbackLat,
    longitude: typeof data.longitude === 'number' && Number.isFinite(data.longitude) ? data.longitude : fallbackLon,
    referenceElevationM, hyetograph: { segments },
    totalPrecipitationMm: Math.round(totalPrecipMm * 10) / 10,
    peakIntensityMmPerHr: Math.round(peakIntensity * 10) / 10,
    minTempC: Math.round(minTemp * 10) / 10, maxTempC: Math.round(maxTemp * 10) / 10,
    durationHours: Math.round((totalSec / 3600) * 10) / 10,
    startTimeIso: String(hourly.time[0] ?? ''), endTimeIso: String(hourly.time[segments.length - 1] ?? ''),
  };
}

/** Fetches hourly precipitation & 2 m air temperature directly via CORS from Open-Meteo (no API key). */
export async function fetchOpenMeteoHyetograph(options: OpenMeteoFetchOptions): Promise<OpenMeteoResult> {
  const url = buildOpenMeteoUrl(options);
  const fetchFn: FetchLike = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new OpenDataDemError('open_data_network_error', 'Fetch API is unavailable in this runtime.');
  }
  let res: Response;
  try { res = await fetchFn(url, { signal: options.signal, headers: { Accept: 'application/json' } }); }
  catch (err) {
    throw new OpenDataDemError('open_data_network_error', `Open-Meteo request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new OpenDataDemError('open_data_network_error', `Open-Meteo returned HTTP ${res.status}.`, res.status);
  let payload: unknown;
  try { payload = await res.json(); }
  catch { throw new OpenDataDemError('open_data_decode_error', 'Open-Meteo returned invalid JSON.'); }
  return parseOpenMeteoResponse(payload, options.mode, options.latitude, options.longitude);
}

/** Applies an Open-Meteo hyetograph and snowline reference elevation onto a ScenarioFileV1. */
export function applyMeteoToScenario(scenario: ScenarioFileV1, meteo: OpenMeteoResult): ScenarioFileV1 {
  const enriched: ScenarioFileV1 = {
    ...scenario,
    hyetograph: meteo.hyetograph,
    v2Data: {
      buildings: scenario.v2Data?.buildings ?? [],
      defences: scenario.v2Data?.defences ?? [],
      ...(scenario.v2Data?.snowInitMm !== undefined ? { snowInitMm: scenario.v2Data.snowInitMm } : {}),
      snowRefElevationM: meteo.referenceElevationM,
    },
  };
  validateScenarioFileV1(enriched);
  return enriched;
}
