import { type ColumnProfileSnapshot } from '../../core/inspect/columnTypes';
import { SOIL_MATERIAL_IDS } from '../../core/state/soilProfiles';
import { type Locale, type Translator } from '../../i18n/i18n';
import { formatFixedLocale } from '../formatters';
import {
  classifyCompassDirection,
  formatSpeedPlain,
  formatWaterDepthPlain,
} from './hoverProbeFormat';

/** Everyday sentence for the water standing/flowing on top of the selected cell or area. */
export function formatSurfaceWaterRow(snapshot: ColumnProfileSnapshot, locale: Locale, t: Translator): string {
  const { surface, cellCount } = snapshot;
  const isArea = cellCount > 1;
  if (isArea && surface.wetFraction <= 0) return t('inspect.surfaceWaterDry');
  if (isArea && surface.wetFraction < 0.995 && surface.wetWaterDepthM) {
    const pct = Math.max(1, Math.round(surface.wetFraction * 100));
    const depth = formatWaterDepthPlain(surface.wetWaterDepthM.max, locale);
    const maxSpeed = surface.wetSpeedMs?.max ?? 0;
    if (maxSpeed >= 0.05) {
      return t('inspect.surfaceWaterAreaFlow', { pct, depth, speed: formatSpeedPlain(maxSpeed, locale) });
    }
    return t('inspect.surfaceWaterAreaStill', { pct, depth });
  }
  const hMean = representativeWaterDepthM(snapshot);
  const spdMean = isArea && surface.wetSpeedMs ? surface.wetSpeedMs.mean : surface.speedMs.mean;
  if (hMean <= 1e-4) return t('inspect.surfaceWaterDry');
  const depthStr = formatWaterDepthPlain(hMean, locale);
  if (spdMean >= 0.05) {
    const dirKey = classifyCompassDirection(surface.velocityXMs, surface.velocityYMs);
    return t('inspect.surfaceWaterFlow', {
      depth: depthStr,
      speed: formatSpeedPlain(spdMean, locale),
      dir: t(`inspect.dir.${dirKey}`),
    });
  }
  return t('inspect.surfaceWaterStill', { depth: depthStr });
}

/** Water depth drawn on top of the block: wet-cell mean for areas (so a flooded strip stays visible). */
export function representativeWaterDepthM(snapshot: ColumnProfileSnapshot): number {
  const { surface, cellCount } = snapshot;
  if (cellCount > 1 && surface.wetWaterDepthM) return surface.wetWaterDepthM.mean;
  return surface.waterDepthM.mean;
}

/** True when the top layer is sealed (asphalt/concrete) for the majority of the selection. */
export function isTopSealed(snapshot: ColumnProfileSnapshot): boolean {
  const top = snapshot.layers[0];
  return top !== undefined && top.dominantMaterialId === SOIL_MATERIAL_IDS.URBAN_SEALED;
}

export type InfiltrationSpeedKey = 'slow' | 'steady' | 'fast';

export function classifyInfiltrationSpeed(mmPerHr: number): InfiltrationSpeedKey {
  if (mmPerHr < 2) return 'slow';
  if (mmPerHr < 20) return 'steady';
  return 'fast';
}

/**
 * Plain-language "how fast does standing water soak into the ground right now" sentence.
 * The snapshot carries the Green-Ampt rate for *ponded* cells (0 where nothing stands on the ground),
 * so a dry surface reads "no standing water" rather than "soil is full".
 */
export function formatInfiltrationRow(snapshot: ColumnProfileSnapshot, locale: Locale, t: Translator): string {
  if (isTopSealed(snapshot)) return t('inspect.infil.sealed');
  if (snapshot.surface.waterDepthM.max <= 1e-4) return t('inspect.infil.dry');
  // Areas: average over the wet cells only (dry cells report 0 and would dilute the rate).
  const { wetFraction } = snapshot.surface;
  const mean = snapshot.infiltrationRateMmPerHr.mean;
  const rate = snapshot.cellCount > 1 && wetFraction > 0 ? mean / wetFraction : mean;
  if (!Number.isFinite(rate) || rate < 0.05) return t('inspect.infil.none');
  const digits = rate >= 10 ? 0 : 1;
  return t('inspect.infil.value', {
    rate: formatFixedLocale(rate, digits, locale),
    speed: t(`inspect.infil.speed.${classifyInfiltrationSpeed(rate)}`),
  });
}
