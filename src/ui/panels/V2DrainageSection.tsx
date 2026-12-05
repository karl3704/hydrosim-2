import { useEffect, useState } from 'react';
import { type Translator } from '../../i18n/i18n';
import { MAX_UI_DRAINAGE_MM_PER_HR } from '../formatters';
import { StepTitle } from './TabParts';

export interface V2DrainageSectionProps {
  readonly t: Translator;
  readonly drainageMmPerHr: number;
  readonly disabled: boolean;
  readonly onChangeDrainageMmPerHr: (mmPerHr: number) => void;
}

/** Session 28.1: town sewer capacity — rain on streets and roofs drains away up to this rate. */
export function V2DrainageSection(props: V2DrainageSectionProps) {
  const { t, drainageMmPerHr, disabled, onChangeDrainageMmPerHr } = props;
  const [draft, setDraft] = useState<number>(drainageMmPerHr);
  useEffect(() => { setDraft(drainageMmPerHr); }, [drainageMmPerHr]);
  const commit = (): void => { if (draft !== drainageMmPerHr) onChangeDrainageMmPerHr(draft); };
  const valueText = draft > 0 ? t('v2.drainage.value', { value: String(draft) }) : t('v2.drainage.off');

  return (
    <section className="hs-section" data-find="drainage" aria-label={t('step.impact.drainage')}>
      <StepTitle n={3} title={t('step.impact.drainage')} hint={t('v2.drainage.hint')} />
      <label className="hs-slider-field">
        <div className="hs-field-row">
          <span>{t('v2.drainage.label')}</span>
          <span className="hs-field-value">{valueText}</span>
        </div>
        <input
          type="range" min={0} max={MAX_UI_DRAINAGE_MM_PER_HR} step={5} disabled={disabled}
          value={Math.min(MAX_UI_DRAINAGE_MM_PER_HR, draft)} aria-valuetext={valueText}
          onChange={(ev) => setDraft(Number(ev.target.value))}
          onPointerUp={commit} onKeyUp={commit} onBlur={commit}
        />
      </label>
      <p className="hs-helper-text">{t('v2.drainage.typical')}</p>
    </section>
  );
}
