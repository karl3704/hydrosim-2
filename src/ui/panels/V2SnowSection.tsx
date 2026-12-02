import { useState } from 'react';
import { type Translator } from '../../i18n/i18n';
import { type V2TelemetrySnapshot } from '../../worker/protocol';
import { formatSnowMm } from '../formatters';

export interface V2SnowSectionProps {
  readonly t: Translator;
  readonly v2: V2TelemetrySnapshot | null;
  readonly snowInitMm: number;
  readonly disabled: boolean;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
}

/** Calm Swiss-cartography snowpack & Rain-on-Snow classroom control section. */
export function V2SnowSection(props: V2SnowSectionProps) {
  const { t, v2, snowInitMm, disabled, onChangeSnowInitMm } = props;
  const [snowDraftMm, setSnowDraftMm] = useState<number>(snowInitMm);

  return (
    <section className="hs-section" aria-label={t('v2.snow.title')}>
      <h2 className="hs-section-title">{t('v2.snow.title')}</h2>
      <p className="hs-helper-text">{t('v2.snow.hint')}</p>
      <label className="hs-slider-field">
        <div className="hs-field-row">
          <span>{t('v2.snow.initLabel')}</span>
          <span className="hs-field-value">{formatSnowMm(snowDraftMm)}</span>
        </div>
        <input
          type="range"
          min={0}
          max={300}
          step={10}
          disabled={disabled}
          value={snowDraftMm}
          onChange={(ev) => setSnowDraftMm(Number(ev.target.value))}
        />
      </label>
      <div className="hs-grid-2">
        <button
          type="button"
          className="hs-btn hs-btn-compact"
          disabled={disabled}
          onClick={() => onChangeSnowInitMm(snowDraftMm)}
        >
          {t('v2.snow.apply')}
        </button>
        <button
          type="button"
          className="hs-btn hs-btn-compact hs-btn-ghost"
          disabled={disabled || (snowDraftMm === 0 && (v2?.maxSnowSweMm ?? 0) === 0)}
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
            <span>{t('v2.snow.mean')}</span>
            <span>{formatSnowMm(v2.meanSnowSweMm)}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('v2.snow.peak')}</span>
            <strong>{formatSnowMm(v2.maxSnowSweMm)}</strong>
          </div>
        </div>
      ) : null}
    </section>
  );
}
