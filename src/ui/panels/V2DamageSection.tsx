import { useMemo } from 'react';
import { type TranslationKey } from '../../i18n/en';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type V2BuildingSnapshot, type V2TelemetrySnapshot } from '../../worker/protocol';
import { formatAreaM2, formatEurBand, formatEurCompact } from '../formatters';
import { StepTitle } from './TabParts';

export interface V2DamageSectionProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  /** Real town from OpenStreetMap: the model has no sewer system, so pluvial damage is overestimated. */
  readonly importedTown?: boolean;
  /** Session 28.1: town sewer capacity [mm/h]; 0 = no sewer → the caveat points to the drainage slider. */
  readonly drainageMmPerHr?: number;
  readonly onRemoveBuilding: (buildingId: number) => void;
  readonly onFocusBuilding?: (buildingId: number) => void;
}

/** Long lists (thousands of imported buildings) show the most affected ones first, then a count. */
export const MAX_LISTED_BUILDINGS = 40;
const NO_BUILDINGS: readonly V2BuildingSnapshot[] = [];
const STATE_RANK: Readonly<Record<V2BuildingSnapshot['structuralState'], number>> = { collapsed: 0, damaged: 1, intact: 2 };

export function pickListedBuildings(buildings: readonly V2BuildingSnapshot[]): readonly V2BuildingSnapshot[] {
  if (buildings.length <= MAX_LISTED_BUILDINGS) return buildings;
  return [...buildings]
    .sort((a, b) => STATE_RANK[a.structuralState] - STATE_RANK[b.structuralState] || b.maxFloodLoad - a.maxFloodLoad || a.id - b.id)
    .slice(0, MAX_LISTED_BUILDINGS);
}

function buildingTagClass(state: V2BuildingSnapshot['structuralState']): string {
  if (state === 'collapsed') return 'hs-tag hs-tag-err';
  if (state === 'damaged') return 'hs-tag hs-tag-warn';
  return 'hs-tag hs-tag-ok';
}

/**
 * Displays honest EU-JRC flood damage estimates strictly as [low – high] uncertainty bands
 * with progressive disclosure for building/landuse breakdown and live structural states.
 */
export function V2DamageSection(props: V2DamageSectionProps) {
  const { locale, t, v2, onRemoveBuilding, onFocusBuilding } = props;
  const damage = v2?.damage ?? null;
  const buildings = v2?.buildings ?? NO_BUILDINGS;
  const totalBand = damage?.totalDamageEur ?? { low: 0, median: 0, high: 0 };
  const hasDamage = totalBand.high > 0;

  const intactCount = buildings.filter((b) => b.structuralState === 'intact').length;
  const damagedCount = buildings.filter((b) => b.structuralState === 'damaged').length;
  const collapsedCount = buildings.filter((b) => b.structuralState === 'collapsed').length;
  const listed = useMemo(() => pickListedBuildings(buildings), [buildings]);

  const lowPct = hasDamage ? Math.max(4, Math.min(92, (totalBand.low / totalBand.high) * 100)) : 0;
  const medPct = hasDamage ? Math.max(lowPct, Math.min(98, (totalBand.median / totalBand.high) * 100)) : 0;

  return (
    <section className="hs-section" data-tutorial-id="damage-range" data-find="damage" aria-label={t('v2.damage.title')}>
      <StepTitle n={1} title={t('step.impact.damage')} />

      {hasDamage ? (
        <div className="hs-band-card">
          <div className="hs-field-row">
            <span className="hs-group-label">{t('v2.damage.rangeLabel')}</span>
          </div>
          <div className="hs-band-headline">{formatEurBand(totalBand, locale)}</div>
          {props.importedTown && buildings.length > 0 ? (
            <p className="hs-helper-text" role="note">{t((props.drainageMmPerHr ?? 0) > 0 ? 'v2.damage.townEstimateNote' : 'v2.damage.noDrainageNote')}</p>
          ) : null}
          <div className="hs-band-track" aria-hidden="true">
            <div className="hs-band-span" style={{ left: `${lowPct}%`, width: `${Math.max(4, 100 - lowPct)}%` }} />
            <div className="hs-band-median-tick" style={{ left: `${medPct}%` }} />
          </div>
          <div className="hs-band-sub">
            <span>{t('v2.damage.medianLabel', { value: formatEurCompact(totalBand.median, locale) })}</span>
            <span>{formatAreaM2(damage?.floodedAreaM2 ?? 0, locale)}</span>
          </div>
        </div>
      ) : (
        <p className="hs-helper-text">{t('v2.damage.none')}</p>
      )}

      <p className="hs-v2-note">{t('v2.damage.disclaimer')}</p>

      <details className="hs-details">
        <summary className="hs-details-summary">
          <span>{t('v2.damage.breakdownTitle')}</span>
          <span className="hs-preset-meta">{buildings.length}</span>
        </summary>
        <div className="hs-details-body">
          {damage ? (
            <div className="hs-v2-kv-stack">
              <div className="hs-kv-row">
                <span>{t('v2.damage.buildingsRow')}</span>
                <strong>{formatEurBand(damage.buildingDamageEur, locale)}</strong>
              </div>
              <div className="hs-kv-row">
                <span>{t('v2.damage.landuseRow')}</span>
                <strong>{formatEurBand(damage.landuseDamageEur, locale)}</strong>
              </div>
              <div className="hs-kv-row">
                <span>{t('v2.damage.floodedArea')}</span>
                <span>{formatAreaM2(damage.floodedAreaM2, locale)}</span>
              </div>
            </div>
          ) : null}

          {buildings.length === 0 ? (
            <p className="hs-helper-text">{t('v2.buildings.empty')}</p>
          ) : (
            <>
              <div className="hs-preset-meta">
                {t('v2.buildings.tally', {
                  intact: intactCount,
                  damaged: damagedCount,
                  collapsed: collapsedCount,
                })}
              </div>
              <div className="hs-v2-list">
                {listed.map((b) => (
                  <div key={b.id} className="hs-v2-row">
                    <div className="hs-v2-row-main">
                      <button
                        type="button"
                        className="hs-v2-row-title hs-v2-link-btn"
                        aria-label={t('v2.buildings.focusAria', { id: b.id })}
                        onClick={() => onFocusBuilding?.(b.id)}
                      >
                        {t('v2.buildings.itemLabel', {
                          id: b.id,
                          occupancy: t(`v2.occupancy.${b.occupancy}` as TranslationKey),
                          stories: b.stories,
                        })}
                      </button>
                      <span className={buildingTagClass(b.structuralState)}>
                        {t(`v2.state.${b.structuralState}` as TranslationKey)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="hs-btn hs-btn-compact hs-btn-ghost"
                      onClick={() => onRemoveBuilding(b.id)}
                    >
                      {t('v2.buildings.remove')}
                    </button>
                  </div>
                ))}
              </div>
              {buildings.length > listed.length ? (
                <p className="hs-helper-text">{t('v2.buildings.more', { n: buildings.length - listed.length })}</p>
              ) : null}
            </>
          )}
        </div>
      </details>
    </section>
  );
}
