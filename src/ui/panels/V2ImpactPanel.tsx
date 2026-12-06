import { type RoiReturnPeriodMode } from '../../core/v2/damage';
import { type TranslationKey } from '../../i18n/en';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type DamageBaselineRecord, type V2TelemetrySnapshot } from '../../worker/protocol';
import { formatBcrBand, formatEurBand, formatEurCompact, formatSimTime } from '../formatters';
import { DisabledReason, gatedButtonProps } from '../DisabledReason';
import { StepTitle } from './TabParts';
import { V2DamageSection } from './V2DamageSection';
import { V2DrainageSection } from './V2DrainageSection';
import { V2SnowSection } from './V2SnowSection';

export interface V2ImpactPanelProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  readonly baselineRecord: DamageBaselineRecord | null;
  readonly roiReturnPeriodMode: RoiReturnPeriodMode;
  readonly budgetCapEur: number | null;
  readonly snowInitMm: number;
  readonly running: boolean;
  readonly disabled: boolean;
  /** Buildings come from OpenStreetMap (whole real towns) → show the no-drainage caveat at the damage figure. */
  readonly importedTown?: boolean;
  readonly roiDetailsOpen?: boolean; readonly onToggleRoiDetails?: (open: boolean) => void;
  readonly onChangeBudgetCap: (capEur: number | null) => void;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
  readonly drainageMmPerHr: number; readonly onChangeDrainageMmPerHr: (mmPerHr: number) => void; // Session 28.1 sewer
  readonly onToggleMobileBarrier: (defenceId: string, deployed: boolean) => void;
  readonly onRemoveDefence: (defenceId: string) => void;
  readonly onRemoveBuilding: (buildingId: number) => void;
  readonly onHoverDefence: (defenceId: string | null) => void;
  readonly onFocusBuilding: (buildingId: number) => void;
  readonly onCaptureBaseline: () => void;
  readonly onClearBaseline: () => void;
  readonly onChangeRoiReturnPeriod: (mode: RoiReturnPeriodMode) => void;
}

const ROI_RETURN_PERIOD_OPTIONS: readonly RoiReturnPeriodMode[] = [10, 30, 100, 'single_event'];

function viabilityTagClass(v: 'yes' | 'uncertain' | 'no' | 'single_event'): string {
  if (v === 'yes') return 'hs-tag hs-tag-ok';
  if (v === 'no') return 'hs-tag hs-tag-err';
  if (v === 'single_event') return 'hs-tag';
  return 'hs-tag hs-tag-warn';
}

/**
 * Calm Swiss-cartography v2 Impact, Budget/ROI & Snowpack studio panel.
 * Consumes Worker-computed honest EU-JRC [low – high] bands & time-matched ROI (zero core runtime imports).
 */
export function V2ImpactPanel(props: V2ImpactPanelProps) {
  const {
    locale, t, v2, baselineRecord, roiReturnPeriodMode, budgetCapEur, snowInitMm, running, disabled,
    roiDetailsOpen, onToggleRoiDetails,
    onChangeBudgetCap, onChangeSnowInitMm, onToggleMobileBarrier,
    onRemoveDefence, onRemoveBuilding, onHoverDefence, onFocusBuilding,
    onCaptureBaseline, onClearBaseline, onChangeRoiReturnPeriod,
  } = props;

  const ledger = v2?.defenceLedger ?? null;
  const defences = v2?.defences ?? [];
  const roiComp = v2?.roiComparison ?? null;
  const roiSummary = roiComp?.status === 'ready' ? roiComp.summary : null;

  const handleBudgetInput = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) { onChangeBudgetCap(null); return; }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) onChangeBudgetCap(parsed);
  };

  return (
    <div className="hs-editor-panel">
      <DisabledReason id="hs-impact-why" reason={disabled ? t('why.impactNeedsMap') : null} />
      <V2DamageSection locale={locale} t={t} v2={v2} importedTown={props.importedTown === true} drainageMmPerHr={props.drainageMmPerHr} onRemoveBuilding={onRemoveBuilding} onFocusBuilding={onFocusBuilding} />

      <section className="hs-section" data-find="budget" aria-label={t('v2.budget.title')}>
        <div className="hs-panel-head">
          <StepTitle n={2} title={t('step.impact.budget')} />
          {ledger && ledger.budgetCapEur !== null ? (
            <span className={`hs-tag ${!ledger.overBudget ? 'hs-tag-ok' : 'hs-tag-err'}`}>
              {!ledger.overBudget ? t('v2.budget.within') : t('v2.budget.over')}
            </span>
          ) : null}
        </div>

        <label className="hs-slider-field">
          <span>{t('v2.budget.capLabel')}</span>
          <input
            type="number" min={0} step={50000} className="hs-text-input" disabled={disabled}
            value={budgetCapEur === null ? '' : String(budgetCapEur)}
            placeholder={t('v2.budget.capPlaceholder')}
            onChange={(ev) => handleBudgetInput(ev.target.value)}
          />
        </label>

        {ledger && ledger.overBudget && ledger.remainingBudgetEur !== null ? (
          <div className="hs-banner hs-banner-warn" role="status">
            <span>{t('v2.budget.overBy', { amount: formatEurCompact(Math.abs(ledger.remainingBudgetEur), locale) })}</span>
          </div>
        ) : null}

        {ledger ? (
          <div className="hs-v2-kv-stack">
            <div className="hs-kv-row"><span>{t('v2.budget.capex')}</span><strong>{formatEurCompact(ledger.totalCapexEur, locale)}</strong></div>
            <div className="hs-kv-row"><span>{t('v2.budget.opex')}</span><span>{formatEurCompact(ledger.totalAnnualOpexEur, locale)}</span></div>
            <div className="hs-kv-row"><span>{t('v2.budget.npv')}</span><strong>{formatEurCompact(ledger.totalNpvCostEur, locale)}</strong></div>
          </div>
        ) : null}

        {defences.length === 0 ? (
          <p className="hs-helper-text">{t('v2.budget.empty')}</p>
        ) : (
          <div className="hs-v2-list" aria-label={t('v2.budget.activeTitle')}>
            {defences.map((d) => (
              <div
                key={d.id}
                className="hs-v2-row hs-v2-row-interactive"
                onMouseEnter={() => onHoverDefence(d.id)}
                onMouseLeave={() => onHoverDefence(null)}
                onFocus={() => onHoverDefence(d.id)}
                onBlur={() => onHoverDefence(null)}
              >
                <div className="hs-v2-row-main">
                  <span className="hs-v2-row-title">
                    {t(`v2.defence.${d.kind}` as TranslationKey)} · {formatEurCompact(d.capexEur, locale)}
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
                      data-tutorial-id={d.deployed ? 'budget-mobile-retract' : 'budget-mobile-deploy'}
                      className="hs-btn hs-btn-compact"
                      onClick={() => onToggleMobileBarrier(d.id, !d.deployed)}
                    >
                      {d.deployed ? t('v2.budget.retract') : t('v2.budget.deploy')}
                    </button>
                  ) : null}
                  <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={() => onRemoveDefence(d.id)}>
                    {t('v2.budget.remove')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <details
          className="hs-details"
          open={roiDetailsOpen}
          onToggle={(ev) => onToggleRoiDetails?.(ev.currentTarget.open)}
        >
          <summary className="hs-details-summary" data-tutorial-id={!roiSummary ? 'roi-bcr' : undefined}>
            <span>{t('v2.roi.title')}</span>
            {roiSummary ? (
              <span className={viabilityTagClass(roiSummary.economicallyViable)}>
                {formatBcrBand(roiSummary.benefitCost.benefitCostRatio, locale)}
              </span>
            ) : null}
          </summary>
          <div className="hs-details-body">
            <p className="hs-helper-text">{t('v2.roi.hint')}</p>
            <div className="hs-slider-field">
              <span>{t('v2.roi.returnPeriodLabel')}</span>
              <p className="hs-v2-note">{t('v2.roi.returnPeriodHint')}</p>
              <div className="hs-grid-2" role="group" data-tutorial-id="roi-period" aria-label={t('v2.roi.returnPeriodLabel')}>
                {ROI_RETURN_PERIOD_OPTIONS.map((opt) => (
                  <button
                    key={String(opt)} type="button"
                    className={`hs-btn hs-btn-compact ${roiReturnPeriodMode === opt ? 'hs-btn-active' : ''}`}
                    aria-pressed={roiReturnPeriodMode === opt}
                    onClick={() => onChangeRoiReturnPeriod(opt)}
                  >
                    {t(`v2.roi.period.${String(opt)}` as TranslationKey)}
                  </button>
                ))}
              </div>
            </div>
            <div className="hs-grid-2">
              <button type="button" data-tutorial-id="roi-save-baseline" className="hs-btn hs-btn-compact" {...gatedButtonProps('hs-baseline-why', disabled || !v2 ? t('why.noImpactData') : null)} onClick={onCaptureBaseline}>
                {t('v2.roi.captureBaseline')}
              </button>
              <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" {...gatedButtonProps('hs-baseline-why', baselineRecord ? null : t('why.noBaseline'))} onClick={onClearBaseline}>
                {t('v2.roi.clearBaseline')}
              </button>
            </div>
            <DisabledReason id="hs-baseline-why" reason={disabled || !v2 ? t('why.noImpactData') : baselineRecord ? null : t('why.noBaseline')} />
            {baselineRecord ? (
              <div className="hs-v2-kv-stack">
                <div className="hs-kv-row">
                  <span>{t('v2.roi.baselineLabel')} ({formatSimTime(baselineRecord.simTimeSec)})</span>
                  <strong>{formatEurBand(baselineRecord.damageEur, locale)}</strong>
                </div>
                {roiComp?.status === 'pending_time' ? (
                  <p className="hs-helper-text">
                    {t(running ? 'v2.roi.pendingTime' : 'v2.roi.pendingTimePaused', {
                      target: formatSimTime(roiComp.targetSimTimeSec),
                    })}
                  </p>
                ) : null}
                {roiComp?.status === 'no_incremental_cost' ? (
                  <p className="hs-helper-text">{t('v2.roi.noIncrementalCost')}</p>
                ) : null}
                {roiSummary ? (
                  <>
                    <div className="hs-kv-row">
                      <span>{t('v2.roi.incrementalCost')}</span>
                      <span>{formatEurCompact(roiSummary.benefitCost.costBasisEur, locale)}</span>
                    </div>
                    <p className="hs-v2-note">{t('v2.roi.incrementalHint')}</p>
                    <div className="hs-kv-row">
                      <span>{t('v2.roi.avoidedLabel')}</span>
                      <strong>{formatEurBand(roiSummary.avoidedDamageEur, locale)}</strong>
                    </div>
                    {roiSummary.annualized ? (
                      <div className="hs-kv-row">
                        <span>{t('v2.roi.pvBenefitLabel')}</span>
                        <strong>{formatEurBand(roiSummary.evaluatedBenefitEur, locale)}</strong>
                      </div>
                    ) : null}
                    <div className="hs-kv-row" data-tutorial-id="roi-bcr">
                      <span>{t('v2.roi.bcrLabel')}</span>
                      <strong>{formatBcrBand(roiSummary.benefitCost.benefitCostRatio, locale)}</strong>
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

      <V2DrainageSection t={t} drainageMmPerHr={props.drainageMmPerHr} disabled={disabled} onChangeDrainageMmPerHr={props.onChangeDrainageMmPerHr} />
      <V2SnowSection locale={locale} t={t} v2={v2} snowInitMm={snowInitMm} disabled={disabled} onChangeSnowInitMm={onChangeSnowInitMm} />
    </div>
  );
}
