import { useEffect, useState } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type V2TelemetrySnapshot } from '../../worker/protocol';
import { DisabledReason, gatedButtonProps } from '../DisabledReason';
import { MAX_UI_SNOW_INIT_MM, formatAreaM2, formatSnowMm } from '../formatters';
import { StepTitle } from './TabParts';

export interface V2SnowSectionProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  readonly snowInitMm: number;
  readonly disabled: boolean;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
}

/** Calm Swiss-cartography snowpack & Rain-on-Snow classroom control section. */
export function V2SnowSection(props: V2SnowSectionProps) {
  const { locale, t, v2, snowInitMm, disabled, onChangeSnowInitMm } = props;
  const [snowDraftMm, setSnowDraftMm] = useState<number>(snowInitMm);

  // Resync slider draft whenever preset/import updates snowInitMm (P2-5).
  useEffect(() => {
    setSnowDraftMm(snowInitMm);
  }, [snowInitMm]);

  const noMap = disabled ? t('why.impactNeedsMap') : null;
  const noSnow = snowDraftMm === 0 && (v2?.maxSnowSweMm ?? 0) === 0 ? t('why.noSnow') : null;

  return (
    <section className="hs-section" data-find="snow" aria-label={t('v2.snow.title')}>
      <StepTitle n={3} title={t('step.impact.snow')} hint={t('v2.snow.hint')} />
      <label className="hs-slider-field">
        <div className="hs-field-row">
          <span>{t('v2.snow.initLabel')}</span>
          <span className="hs-field-value">{formatSnowMm(snowDraftMm, locale)}</span>
        </div>
        <input
          type="range"
          min={0}
          max={MAX_UI_SNOW_INIT_MM}
          step={10}
          disabled={disabled}
          value={Math.min(MAX_UI_SNOW_INIT_MM, snowDraftMm)}
          onChange={(ev) => setSnowDraftMm(Number(ev.target.value))}
        />
      </label>
      <DisabledReason id="hs-snow-why" reason={noMap ?? noSnow} />
      <div className="hs-grid-2">
        <button
          type="button"
          className="hs-btn hs-btn-compact"
          {...gatedButtonProps('hs-snow-why', noMap)}
          onClick={() => onChangeSnowInitMm(snowDraftMm)}
        >
          {t('v2.snow.apply')}
        </button>
        <button
          type="button"
          data-tutorial-id="snow-clear"
          className="hs-btn hs-btn-compact hs-btn-ghost"
          {...gatedButtonProps('hs-snow-why', noMap ?? noSnow)}
          onClick={() => {
            setSnowDraftMm(0);
            onChangeSnowInitMm(0);
          }}
        >
          {t('v2.snow.clear')}
        </button>
      </div>
      {v2 && v2.maxSnowSweMm > 0 ? (
        <div className="hs-v2-kv-stack">
          <div className="hs-kv-row">
            <span>{t('v2.snow.area')}</span>
            <span>{formatAreaM2(v2.snowCoveredAreaM2, locale)}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('v2.snow.mean')}</span>
            <span>{formatSnowMm(v2.meanSnowSweMm, locale)}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('v2.snow.peak')}</span>
            <strong>{formatSnowMm(v2.maxSnowSweMm, locale)}</strong>
          </div>
        </div>
      ) : null}
    </section>
  );
}
