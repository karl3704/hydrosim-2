import { type MapLayerMode } from '../../core/inspect/columnTypes';
import { type Locale, type Translator } from '../../i18n/i18n';
import { classifyWaterwayStage } from '../../renderer/mapLayers';
import { type SurfaceProbeSample } from '../../renderer/rendererContracts';
import { formatFixedLocale } from '../formatters';

export type MoistureStateKey = 'dry' | 'moist' | 'wet' | 'saturated';
export type CompassDirKey = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

export interface HoverProbeLines {
  readonly primary: string;
  readonly secondary: string | null;
}

const COMPASS_KEYS: readonly CompassDirKey[] = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'];

export function classifyMoistureState(sat01: number): MoistureStateKey {
  if (!Number.isFinite(sat01) || sat01 < 0.25) return 'dry';
  if (sat01 < 0.65) return 'moist';
  if (sat01 < 0.95) return 'wet';
  return 'saturated';
}

/** Maps grid velocity (+x = East, +y = South) to an 8-point compass direction key. */
export function classifyCompassDirection(vx: number, vy: number): CompassDirKey {
  const angle = Math.atan2(vy, vx);
  const octant = ((Math.round((angle * 4) / Math.PI) % 8) + 8) % 8;
  return COMPASS_KEYS[octant]!;
}

/** Formats water depth into plain human-readable units (mm / cm / m). */
export function formatWaterDepthPlain(depthM: number, locale: Locale): string {
  if (!Number.isFinite(depthM) || depthM <= 1e-4) return '0 cm';
  if (depthM < 0.01) {
    const mm = depthM * 1000;
    return mm < 1 ? '< 1 mm' : `${Math.round(mm)} mm`;
  }
  if (depthM < 1.0) {
    const cm = depthM * 100;
    return cm < 10 ? `${formatFixedLocale(cm, 1, locale)} cm` : `${Math.round(cm)} cm`;
  }
  return `${formatFixedLocale(depthM, 2, locale)} m`;
}

export function formatDepthMShort(depthM: number, locale: Locale): string {
  return `${formatFixedLocale(depthM, 1, locale)} m`;
}

export function formatSpeedPlain(speedMs: number, locale: Locale): string {
  return `${formatFixedLocale(speedMs, speedMs >= 10 ? 1 : 2, locale)} m/s`;
}

function formatSurfaceWaterSegment(
  sample: SurfaceProbeSample,
  locale: Locale,
  t: Translator,
): string {
  const stage = classifyWaterwayStage(sample.waterDepthM, sample.speedMs, sample.channelMask);
  if (!stage) return t('probe.dry');
  if (stage === 'pondedRain') {
    return t('probe.pondedRain', { depth: formatWaterDepthPlain(sample.waterDepthM, locale) });
  }
  const parts = [t('probe.waterDepth', { depth: formatWaterDepthPlain(sample.waterDepthM, locale) })];
  if (sample.speedMs >= 0.05) {
    const dirKey = classifyCompassDirection(sample.velXMs, sample.velYMs);
    parts.push(
      t('probe.flowing', {
        speed: formatSpeedPlain(sample.speedMs, locale),
        dir: t(`inspect.dir.${dirKey}`),
      }),
    );
  }
  return parts.join(' · ');
}

/**
 * Formats a two-line HoverProbe summary with the active layer's primary value ALWAYS on line 1 (P1-1):
 * - soilMoisture (Layer 3): Line 1 = Root zone saturation, Line 2 = Surface water / flow
 * - subsurface (Layer 4):   Line 1 = Groundwater depth (+ shallow rock), Line 2 = Surface water / flow
 * - realistic / waterways:  Line 1 = Surface water / flow, Line 2 = Topsoil moisture
 */
export function formatHoverProbeLines(
  sample: SurfaceProbeSample,
  mapLayer: MapLayerMode,
  locale: Locale,
  t: Translator,
): HoverProbeLines {
  const waterLine = formatSurfaceWaterSegment(sample, locale, t);

  if (mapLayer === 'soilMoisture') {
    const sat = sample.overlayScalar !== null && sample.overlayScalar >= 0 ? sample.overlayScalar : sample.surfaceMoisture;
    const pct = Math.round(Math.max(0, Math.min(1, sat)) * 100);
    const state = t(`inspect.state.${classifyMoistureState(sat)}`);
    return {
      primary: t('probe.rootZoneMoisture', { pct, state }),
      secondary: waterLine,
    };
  }

  if (mapLayer === 'subsurface') {
    const primaryParts: string[] = [
      sample.overlayScalar !== null && sample.overlayScalar >= 0
        ? t('probe.gwDepth', { depth: formatDepthMShort(sample.overlayScalar, locale) })
        : t('probe.gwNone'),
    ];
    if (sample.bedrockDepthM !== null && sample.bedrockDepthM >= 0 && sample.bedrockDepthM < 1.0) {
      primaryParts.push(t('probe.bedrockShallow', { depth: formatDepthMShort(sample.bedrockDepthM, locale) }));
    }
    return {
      primary: primaryParts.join(' · '),
      secondary: waterLine,
    };
  }

  const pct = Math.round(Math.max(0, Math.min(1, sample.surfaceMoisture)) * 100);
  const state = t(`inspect.state.${classifyMoistureState(sample.surfaceMoisture)}`);
  return {
    primary: waterLine,
    secondary: t('probe.soilMoisture', { pct, state }),
  };
}

/** Single-string join of formatHoverProbeLines for concise tests & screen-reader summaries. */
export function formatHoverProbeText(
  sample: SurfaceProbeSample,
  mapLayer: MapLayerMode,
  locale: Locale,
  t: Translator,
): string {
  const { primary, secondary } = formatHoverProbeLines(sample, mapLayer, locale, t);
  return secondary ? `${primary} · ${secondary}` : primary;
}
