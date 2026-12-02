import { evaluateDefenceDamageRoi } from '../../core/v2/damage';
import { type UncertaintyBandEur } from '../../core/v2/defences';
import { type TranslationKey } from '../../i18n/en';
import { type Translator } from '../../i18n/i18n';
import { type V2TelemetrySnapshot } from '../../worker/protocol';
import { formatBcrBand, formatEurBand, formatEurCompact } from '../formatters';
import { V2DamageSection } from './V2DamageSection';
import { V2SnowSection } from './V2SnowSection';

export interface V2ImpactPanelProps {
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  readonly baselineDamageEur: UncertaintyBandEur | null;
  readonly budgetCapEur: number | null;
  readonly snowInitMm: number;
  readonly disabled: boolean;
  readonly onChangeBudgetCap: (capEur: number | null) => void;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
  readonly onToggleMobileBarrier: (defenceId: string, deployed: boolean) => void;
  readonly onRemoveDefence: (defenceId: string) => void;
  readonly onRemoveBuilding: (buildingId: number) => void;
  readonly onCaptureBaseline: () => void;
  readonly onClearBaseline: () => void;
}

function viabilityTagClass(v: 'yes' | 'uncertain' | 'no'): string {
  if (v === 'yes') return 'hs-tag hs-tag-ok';
  if (v === 'no') return 'hs-tag hs-tag-err';
  return 'hs-tag hs-tag-warn';
}

/**
 * Calm Swiss-cartography v2 Impact, Budget/ROI & Snowpack studio panel.
 * Always presents honest EU-JRC [low – high] uncertainty ranges and progressive disclosure.
 */
export function V2ImpactPanel(props: V2ImpactPanelProps) {
  const {
    t, v2, baselineDamageEur, budgetCapEur, snowInitMm, disabled,
    onChangeBudgetCap, onChangeSnowInitMm, onToggleMobileBarrier,
    onRemoveDefence, onRemoveBuilding, onCaptureBaseline, onClearBaseline,
  } = props;

  const ledger = v2?.defenceLedger ?? null;
  const defences = v2?.defences ?? [];

  const roiSummary =
    baselineDamageEur && v2 && ledger && ledger.totalNpvCostEur > 0
      ? evaluateDefenceDamageRoi({
          ledger,
          baselineDamage: baselineDamageEur,
          defendedDamage: v2.damage.totalDamageEur,
        })
      : null;

  const handleBudgetInput = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      onChangeBudgetCap(null);
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) onChangeBudgetCap(parsed);
  };

  return (
    <div className="hs-editor-panel">
      <V2DamageSection t={t} v2={v2} onRemoveBuilding={onRemoveBuilding} />

      <section className="hs-section" aria-label={t('v2.budget.title')}>
        <div className="hs-panel-head">
          <h2 className="hs-section-title">{t('v2.budget.title')}</h2>
          {ledger && ledger.budgetCapEur !== null ? (
            <span className={`hs-tag ${!ledger.overBudget ? 'hs-tag-ok' : 'hs-tag-err'}`}>
              {!ledger.overBudget ? t('v2.budget.within') : t('v2.budget.over')}
            </span>
          ) : null}
        </div>

        <label className="hs-slider-field">
          <span>{t('v2.budget.capLabel')}</span>
          <input
            type="number"
            min={0}
            step={50000}
            className="hs-text-input"
            disabled={disabled}
            value={budgetCapEur === null ? '' : String(budgetCapEur)}
            placeholder={t('v2.budget.capPlaceholder')}
            onChange={(ev) => handleBudgetInput(ev.target.value)}
          />
        </label>

        {ledger ? (
          <div className="hs-v2-kv-stack">
            <div className="hs-kv-row">
              <span>{t('v2.budget.capex')}</span>
              <strong>{formatEurCompact(ledger.totalCapexEur)}</strong>
            </div>
            <div className="hs-kv-row">
              <span>{t('v2.budget.opex')}</span>
              <span>{formatEurCompact(ledger.totalAnnualOpexEur)}</span>
            </div>
            <div className="hs-kv-row">
              <span>{t('v2.budget.npv')}</span>
              <strong>{formatEurCompact(ledger.totalNpvCostEur)}</strong>
            </div>
          </div>
        ) : null}

        {defences.length === 0 ? (
          <p className="hs-helper-text">{t('v2.budget.empty')}</p>
        ) : (
          <div className="hs-v2-list" aria-label={t('v2.budget.activeTitle')}>
            {defences.map((d) => (
              <div key={d.id} className="hs-v2-row">
                <div className="hs-v2-row-main">
                  <span className="hs-v2-row-title">
                    {t(`v2.defence.${d.kind}` as TranslationKey)} · {formatEurCompact(d.capexEur)}
                  </span>
                  {d.kind === 'mobile_barrier' ? (
                    <span className={`hs-tag ${d.deployed ? 'hs-tag-ok' : ''}`}>
                      {d.deployed ? t('v2.budget.deployedTag') : t('v2.budget.retractedTag')}
                    </span>
                  ) : null}
                </div>
                <div className="hs-v2-row-actions">
                  {d.kind === 'mobile_barrier' ? (
                    <button
                      type="button"
                      className="hs-btn hs-btn-compact"
                      onClick={() => onToggleMobileBarrier(d.id, !d.deployed)}
                    >
                      {d.deployed ? t('v2.budget.retract') : t('v2.budget.deploy')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="hs-btn hs-btn-compact hs-btn-ghost"
                    onClick={() => onRemoveDefence(d.id)}
                  >
                    {t('v2.budget.remove')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <details className="hs-details">
          <summary className="hs-details-summary">
            <span>{t('v2.roi.title')}</span>
            {roiSummary ? (
              <span className={viabilityTagClass(roiSummary.economicallyViable)}>
                {formatBcrBand(roiSummary.benefitCost.benefitCostRatio)}
              </span>
            ) : null}
          </summary>
          <div className="hs-details-body">
            <p className="hs-helper-text">{t('v2.roi.hint')}</p>
            <div className="hs-grid-2">
              <button
                type="button"
                className="hs-btn hs-btn-compact"
                disabled={disabled || !v2}
                onClick={onCaptureBaseline}
              >
                {t('v2.roi.captureBaseline')}
              </button>
              <button
                type="button"
                className="hs-btn hs-btn-compact hs-btn-ghost"
                disabled={!baselineDamageEur}
                onClick={onClearBaseline}
              >
                {t('v2.roi.clearBaseline')}
              </button>
            </div>
            {baselineDamageEur ? (
              <div className="hs-v2-kv-stack">
                <div className="hs-kv-row">
                  <span>{t('v2.roi.baselineLabel')}</span>
                  <strong>{formatEurBand(baselineDamageEur)}</strong>
                </div>
                {roiSummary ? (
                  <>
                    <div className="hs-kv-row">
                      <span>{t('v2.roi.avoidedLabel')}</span>
                      <strong>{formatEurBand(roiSummary.avoidedDamageEur)}</strong>
                    </div>
                    <div className="hs-kv-row">
                      <span>{t('v2.roi.bcrLabel')}</span>
                      <strong>{formatBcrBand(roiSummary.benefitCost.benefitCostRatio)}</strong>
                    </div>
                    <div className="hs-field-row">
                      <span className={viabilityTagClass(roiSummary.economicallyViable)}>
                        {t(`v2.roi.viability.${roiSummary.economicallyViable}` as TranslationKey)}
                      </span>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </details>
      </section>

      <V2SnowSection
        t={t}
        v2={v2}
        snowInitMm={snowInitMm}
        disabled={disabled}
        onChangeSnowInitMm={onChangeSnowInitMm}
      />
    </div>
  );
}
