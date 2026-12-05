import { useState } from 'react';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { type Locale, type Translator } from '../../i18n/i18n';
import { formatFixedLocale } from '../formatters';
import { DisabledReason, gatedButtonProps } from '../DisabledReason';
import { StepTitle, TabActionBar } from '../panels/TabParts';
import { HyetographChart } from './HyetographChart';
import {
  HYETOGRAPH_PRESET_IDS,
  addHyetographSegment,
  buildHyetographPreset,
  formatHyetographDuration,
  removeHyetographSegment,
  summarizeHyetograph,
  updateHyetographSegment,
  type HyetographPresetId,
} from './hyetographPresets';

export interface HyetographDesignerProps {
  readonly locale?: Locale;
  readonly t: Translator;
  readonly hyetograph: StormHyetograph;
  readonly simTimeSec: number;
  readonly disabled: boolean;
  readonly onChangeHyetograph: (next: StormHyetograph) => void;
}

type DurationUnit = 'min' | 'hr';

export function HyetographDesigner(props: HyetographDesignerProps) {
  const { locale = 'en', t, hyetograph, simTimeSec, disabled, onChangeHyetograph } = props;
  const [unit, setUnit] = useState<DurationUnit>('min');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const summary = summarizeHyetograph(hyetograph);
  const unitFactorSec = unit === 'hr' ? 3600 : 60;

  const handleApplyPreset = (presetId: HyetographPresetId): void => {
    const preset = buildHyetographPreset(presetId);
    setUnit(presetId === 'three_day_double' || presetId === 'steady_frontal' || presetId === 'dry_recession' ? 'hr' : 'min');
    setSelectedIndex(null);
    onChangeHyetograph(preset);
  };

  const handleAddSegment = (): void => {
    const next = addHyetographSegment(hyetograph, {
      durationSec: unit === 'hr' ? 3600 : 1800,
      intensityMmPerHr: 20,
      tempC: 18,
    });
    setSelectedIndex(next.segments.length - 1);
    onChangeHyetograph(next);
  };

  return (
    <div className="hs-editor-panel">
      <section className="hs-section" data-find="rain">
        <StepTitle n={1} title={t('step.storm.pick')} hint={t('step.storm.pickHint')} />
        <DisabledReason id="hs-storm-why" reason={disabled ? t('why.stormNeedsMap') : null} />
        <div className="hs-grid-2">
          {HYETOGRAPH_PRESET_IDS.map((presetId) => (
            <button
              key={presetId}
              type="button"
              disabled={disabled}
              title={disabled ? t('why.stormNeedsMap') : undefined}
              aria-describedby={disabled ? 'hs-storm-why' : undefined}
              className="hs-btn hs-btn-compact hs-btn-wrap"
              onClick={() => handleApplyPreset(presetId)}
            >
              {t(`storm.preset.${presetId}`)}
            </button>
          ))}
        </div>
      </section>

      <section className="hs-section">
        <StepTitle n={2} title={t('step.storm.check')} />
        <HyetographChart
          t={t}
          hyetograph={hyetograph}
          simTimeSec={simTimeSec}
          selectedIndex={selectedIndex}
          onSelectSegment={setSelectedIndex}
        />
        <p className="hs-helper-text">{t('storm.timeline.hint')}</p>

        <div className="hs-kv-grid hs-kv-grid-stack">
          <div className="hs-kv-row">
            <span>{t('storm.summary.total')}</span>
            <strong>{formatFixedLocale(summary.totalDepthMm, 1, locale)} mm</strong>
          </div>
          <div className="hs-kv-row">
            <span>{t('storm.summary.duration')}</span>
            <span>{locale === 'de' ? formatHyetographDuration(summary.totalDurationSec).replace('.', ',') : formatHyetographDuration(summary.totalDurationSec)}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('storm.summary.peak')}</span>
            <strong>{formatFixedLocale(summary.peakIntensityMmPerHr, 1, locale)} mm/h</strong>
          </div>
          <div className="hs-kv-row">
            <span>{t('storm.summary.meanTemp')}</span>
            <span>{formatFixedLocale(summary.meanTempC, 1, locale)} °C</span>
          </div>
        </div>
      </section>

      <section className="hs-section">
        <div className="hs-field-row">
          <StepTitle n={3} title={t('step.storm.tune')} />
          <div className="hs-segmented" role="group" aria-label={t('storm.segments.unit')}>
            <button
              type="button"
              className={`hs-btn ${unit === 'min' ? 'hs-btn-active' : ''}`}
              aria-pressed={unit === 'min'}
              onClick={() => setUnit('min')}
            >
              min
            </button>
            <button
              type="button"
              className={`hs-btn ${unit === 'hr' ? 'hs-btn-active' : ''}`}
              aria-pressed={unit === 'hr'}
              onClick={() => setUnit('hr')}
            >
              h
            </button>
          </div>
        </div>

        <div className="hs-seg-header">
          <span>#</span>
          <span>{unit === 'hr' ? t('storm.col.durHr') : t('storm.col.durMin')}</span>
          <span>{t('storm.col.rain')}</span>
          <span>{t('storm.col.temp')}</span>
          <span />
        </div>

        {hyetograph.segments.length === 0 ? (
          <p className="hs-helper-text">{t('storm.segments.empty')}</p>
        ) : (
          <div className="hs-seg-list">
            {hyetograph.segments.map((seg, idx) => {
              const durVal = Math.round((seg.durationSec / unitFactorSec) * 10) / 10;
              const rainVal = Math.round(seg.intensityMmPerHr * 10) / 10;
              const tempVal = Math.round(seg.tempC * 10) / 10;
              return (
                <div
                  key={idx}
                  className={`hs-seg-row ${selectedIndex === idx ? 'is-selected' : ''}`}
                  onClick={() => setSelectedIndex(idx)}
                >
                  <span className="hs-soil-idx">{idx + 1}</span>
                  <input
                    type="number"
                    className="hs-input-num"
                    disabled={disabled}
                    aria-label={t('storm.seg.durationAria', { index: idx + 1 })}
                    min={unit === 'hr' ? 0.05 : 1}
                    max={unit === 'hr' ? 168 : 10080}
                    step={unit === 'hr' ? 0.25 : 5}
                    value={durVal}
                    onChange={(ev) => {
                      const v = Number(ev.target.value);
                      if (Number.isFinite(v) && v > 0) {
                        onChangeHyetograph(updateHyetographSegment(hyetograph, idx, { durationSec: v * unitFactorSec }));
                      }
                    }}
                  />
                  <input
                    type="number"
                    className="hs-input-num"
                    disabled={disabled}
                    aria-label={t('storm.seg.intensityAria', { index: idx + 1 })}
                    min={0}
                    max={300}
                    step={1}
                    value={rainVal}
                    onChange={(ev) => {
                      const v = Number(ev.target.value);
                      if (Number.isFinite(v) && v >= 0) {
                        onChangeHyetograph(updateHyetographSegment(hyetograph, idx, { intensityMmPerHr: v }));
                      }
                    }}
                  />
                  <input
                    type="number"
                    className="hs-input-num"
                    disabled={disabled}
                    aria-label={t('storm.seg.tempAria', { index: idx + 1 })}
                    min={-40}
                    max={50}
                    step={0.5}
                    value={tempVal}
                    onChange={(ev) => {
                      const v = Number(ev.target.value);
                      if (Number.isFinite(v)) {
                        onChangeHyetograph(updateHyetographSegment(hyetograph, idx, { tempC: v }));
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="hs-btn hs-btn-icon hs-btn-ghost"
                    disabled={disabled}
                    aria-label={t('storm.seg.removeAria', { index: idx + 1 })}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSelectedIndex(null);
                      onChangeHyetograph(removeHyetographSegment(hyetograph, idx));
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <p className="hs-helper-text">{t('storm.tempHint')}</p>
      </section>

      <TabActionBar reasonId="hs-storm-bar-why" reason={disabled ? t('why.stormNeedsMap') : null}>
        <button
          type="button"
          className="hs-btn hs-btn-primary"
          {...gatedButtonProps('hs-storm-bar-why', disabled ? t('why.stormNeedsMap') : null)}
          onClick={handleAddSegment}
        >
          {t('storm.segments.add')}
        </button>
      </TabActionBar>
    </div>
  );
}
