import { type TranslationKey } from '../../i18n/en';
import { type Translator } from '../../i18n/i18n';
import { type V2BuildingSnapshot, type V2TelemetrySnapshot } from '../../worker/protocol';
import { formatEurBand, formatEurCompact } from '../formatters';

export interface V2DamageSectionProps {
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  readonly onRemoveBuilding: (buildingId: number) => void;
}

function formatAreaM2(areaM2: number): string {
  if (!Number.isFinite(areaM2) || areaM2 <= 0) return '0 m²';
  if (areaM2 >= 10_000) return `${(areaM2 / 10_000).toFixed(2)} ha`;
  return `${Math.round(areaM2)} m²`;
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
  const { t, v2, onRemoveBuilding } = props;
  const damage = v2?.damage ?? null;
  const buildings = v2?.buildings ?? [];
  const totalBand = damage?.totalDamageEur ?? { low: 0, median: 0, high: 0 };
  const hasDamage = totalBand.high > 0;

  const intactCount = buildings.filter((b) => b.structuralState === 'intact').length;
  const damagedCount = buildings.filter((b) => b.structuralState === 'damaged').length;
  const collapsedCount = buildings.filter((b) => b.structuralState === 'collapsed').length;

  const lowPct = hasDamage ? Math.max(4, Math.min(92, (totalBand.low / totalBand.high) * 100)) : 0;
  const medPct = hasDamage ? Math.max(lowPct, Math.min(98, (totalBand.median / totalBand.high) * 100)) : 0;

  return (
    <section className="hs-section" aria-label={t('v2.damage.title')}>
      <h2 className="hs-section-title">{t('v2.damage.title')}</h2>

      {hasDamage ? (
        <div className="hs-band-card">
          <div className="hs-field-row">
            <span className="hs-group-label">{t('v2.damage.rangeLabel')}</span>
          </div>
          <div className="hs-band-headline">{formatEurBand(totalBand)}</div>
          <div className="hs-band-track" aria-hidden="true">
            <div className="hs-band-span" style={{ left: `${lowPct}%`, width: `${Math.max(4, 100 - lowPct)}%` }} />
            <div className="hs-band-median-tick" style={{ left: `${medPct}%` }} />
          </div>
          <div className="hs-band-sub">
            <span>{t('v2.damage.medianLabel', { value: formatEurCompact(totalBand.median) })}</span>
            <span>{formatAreaM2(damage?.floodedAreaM2 ?? 0)}</span>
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
                <strong>{formatEurBand(damage.buildingDamageEur)}</strong>
              </div>
              <div className="hs-kv-row">
                <span>{t('v2.damage.landuseRow')}</span>
                <strong>{formatEurBand(damage.landuseDamageEur)}</strong>
              </div>
              <div className="hs-kv-row">
                <span>{t('v2.damage.floodedArea')}</span>
                <span>{formatAreaM2(damage.floodedAreaM2)}</span>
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
                {buildings.map((b) => (
                  <div key={b.id} className="hs-v2-row">
                    <div className="hs-v2-row-main">
                      <span className="hs-v2-row-title">
                        {t('v2.buildings.itemLabel', {
                          id: b.id,
                          occupancy: t(`v2.occupancy.${b.occupancy}` as TranslationKey),
                          stories: b.stories,
                        })}
                      </span>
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
            </>
          )}
        </div>
      </details>
    </section>
  );
}
