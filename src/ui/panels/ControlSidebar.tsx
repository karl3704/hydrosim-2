import { useRef, type ChangeEvent } from 'react';
import { type Season } from '../../core/state/vegetationSpecs';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type PresetId, type PresetMeta } from '../../presets/presetRegistry';
import { getQualityPreset, type QualityPresetId } from '../../renderer/rendererContracts';
import { QUALITY_PRESET_IDS, SEASON_IDS } from '../formatters';

export interface ControlSidebarProps {
  readonly open: boolean;
  readonly locale: Locale;
  readonly t: Translator;
  readonly presets: readonly PresetMeta[];
  readonly activePresetId: PresetId | null;
  readonly activeScenario: ScenarioFileV1 | null;
  readonly quality: QualityPresetId;
  readonly season: Season;
  readonly ramWarning: boolean;
  readonly onSelectPreset: (id: PresetId) => void;
  readonly onSelectQuality: (quality: QualityPresetId) => void;
  readonly onSelectSeason: (season: Season) => void;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
}

export function ControlSidebar(props: ControlSidebarProps) {
  const {
    open,
    locale,
    t,
    presets,
    activePresetId,
    activeScenario,
    quality,
    season,
    ramWarning,
    onSelectPreset,
    onSelectQuality,
    onSelectSeason,
    onExportJson,
    onImportJsonFile,
  } = props;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const qualityConfig = getQualityPreset(quality);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) {
      onImportJsonFile(file);
    }
    event.target.value = '';
  };

  return (
    <aside
      id="hs-control-sidebar"
      className={`hs-sidebar ${open ? '' : 'hs-sidebar-closed'}`}
      aria-label={t('panel.toggleOpen')}
    >
      <section className="hs-section">
        <h2 className="hs-section-title">{t('panel.presets.title')}</h2>
        {activePresetId === null && activeScenario ? (
          <div className="hs-banner">
            <span>
              <strong>{t('panel.presets.customLoaded')}:</strong> {activeScenario.name[locale]}
            </span>
          </div>
        ) : null}

        <div className="hs-preset-list">
          {presets.map((preset) => {
            const isActive = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`hs-preset-card ${isActive ? 'is-active' : ''}`}
                aria-pressed={isActive}
                onClick={() => onSelectPreset(preset.id)}
              >
                <div className="hs-preset-head">
                  <span>{preset.name[locale]}</span>
                  {preset.recommendedHardware === 'pi5' ? (
                    <span className="hs-badge">{t('panel.presets.pi5Badge')}</span>
                  ) : null}
                </div>
                <span className="hs-preset-desc">{preset.description[locale]}</span>
                <span className="hs-preset-meta">
                  {t('panel.presets.gridMeta', {
                    nx: preset.defaultGrid.nx,
                    ny: preset.defaultGrid.ny,
                    dx: preset.defaultGrid.dx,
                    layers: preset.defaultGrid.nLayers,
                  })}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="hs-section">
        <h2 className="hs-section-title">{t('panel.quality.title')}</h2>
        <div className="hs-grid-3" role="group" aria-label={t('panel.quality.title')}>
          {QUALITY_PRESET_IDS.map((tier) => (
            <button
              key={tier}
              type="button"
              className={`hs-btn ${quality === tier ? 'hs-btn-active' : ''}`}
              aria-pressed={quality === tier}
              onClick={() => onSelectQuality(tier)}
            >
              {t(`panel.quality.${tier}`)}
            </button>
          ))}
        </div>
        <span className="hs-preset-desc">
          {t('panel.quality.treeBudget', { count: qualityConfig.maxInstancedTrees })}
        </span>
      </section>

      <section className="hs-section">
        <h2 className="hs-section-title">{t('panel.season.title')}</h2>
        <div className="hs-grid-2" role="group" aria-label={t('panel.season.title')}>
          {SEASON_IDS.map((s) => (
            <button
              key={s}
              type="button"
              className={`hs-btn ${season === s ? 'hs-btn-active' : ''}`}
              aria-pressed={season === s}
              onClick={() => onSelectSeason(s)}
            >
              {t(`panel.season.${s}`)}
            </button>
          ))}
        </div>
      </section>

      <section className="hs-section">
        <h2 className="hs-section-title">{t('panel.io.title')}</h2>
        <div className="hs-grid-2">
          <button
            type="button"
            className="hs-btn"
            disabled={!activeScenario}
            onClick={onExportJson}
          >
            {t('panel.io.export')}
          </button>
          <button
            type="button"
            className="hs-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            {t('panel.io.import')}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hs-sr-only"
          aria-label={t('panel.io.import')}
          onChange={handleFileChange}
        />
        {ramWarning && activeScenario ? (
          <div className="hs-banner hs-banner-warn" role="alert">
            <span>
              {t('warning.ramHigh', {
                nx: activeScenario.grid.nx,
                ny: activeScenario.grid.ny,
                layers: activeScenario.grid.nLayers,
              })}
            </span>
          </div>
        ) : null}
      </section>
    </aside>
  );
}
