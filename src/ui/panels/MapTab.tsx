import { type Season } from '../../core/state/vegetationSpecs';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type LidarImportOptions, type RawDemGrid } from '../../io/lidarImport';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type BlankMapSpec } from '../../presets/blankScenario';
import { type PresetId, type PresetMeta } from '../../presets/presetRegistry';
import { getQualityPreset, type QualityPresetId } from '../../renderer/rendererContracts';
import { QUALITY_PRESET_IDS, SEASON_IDS } from '../formatters';
import { ScenarioIoSection } from './ScenarioIoSection';
import { StepTitle } from './TabParts';

export interface MapTabProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly presets: readonly PresetMeta[];
  readonly activePresetId: PresetId | null;
  readonly activeScenario: ScenarioFileV1 | null;
  readonly quality: QualityPresetId;
  readonly season: Season;
  readonly ramWarning: boolean;
  readonly hasManualEdits: boolean;
  readonly onSelectPreset: (id: PresetId) => void;
  readonly onSelectQuality: (quality: QualityPresetId) => void;
  readonly onSelectSeason: (season: Season) => void;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
  readonly onImportLidarDem: (dem: RawDemGrid, options: LidarImportOptions) => void;
  readonly onLidarImportError: (err: unknown) => void;
  readonly onCreateNewMap: (spec: BlankMapSpec) => void;
}

/**
 * The single "Map" home: (1) your own map actions — new / real place / open / save,
 * (2) example landscapes, (3) season & display options folded away for experts.
 */
export function MapTab(props: MapTabProps) {
  const { locale, t, presets, activePresetId, activeScenario, quality, season, hasManualEdits } = props;
  const qualityConfig = getQualityPreset(quality);

  return (
    <>
      <p className="hs-tab-intro">{t('nav.intro.scenarios')}</p>

      <ScenarioIoSection
        locale={locale} t={t} activeScenario={activeScenario} ramWarning={props.ramWarning}
        onExportJson={props.onExportJson} onImportJsonFile={props.onImportJsonFile}
        onImportLidarDem={props.onImportLidarDem} onLidarImportError={props.onLidarImportError}
        onCreateNewMap={props.onCreateNewMap} hasUnsavedEdits={hasManualEdits}
      />

      <section className="hs-section" data-find="examples">
        <StepTitle n={2} title={t('step.map.example')} />
        {activePresetId === null && activeScenario ? (
          <div className="hs-banner hs-banner-info">
            <span><strong>{t('panel.presets.customLoaded')}:</strong> {activeScenario.name[locale]}</span>
          </div>
        ) : null}
        {hasManualEdits ? (
          <div className="hs-banner hs-banner-info"><span>{t('editor.modifiedBadge')}</span></div>
        ) : null}
        <div className="hs-preset-list">
          {presets.map((preset) => {
            const isActive = activePresetId === preset.id;
            return (
              <button
                key={preset.id} type="button" title={preset.description[locale]}
                data-tutorial-id={
                  preset.id === 'floodplain-town'
                    ? 'preset-floodplain-town'
                    : preset.id === 'alpine-rain-on-snow'
                      ? 'preset-alpine'
                      : undefined
                }
                className={`hs-preset-card ${isActive ? 'is-active' : ''}`}
                aria-pressed={isActive} onClick={() => props.onSelectPreset(preset.id)}
              >
                <div className="hs-preset-head"><span>{preset.name[locale]}</span></div>
                <span className="hs-preset-desc">{preset.description[locale]}</span>
                <span className="hs-preset-meta">
                  {t('panel.presets.mapMeta', {
                    widthM: preset.defaultGrid.nx * preset.defaultGrid.dx,
                    heightM: preset.defaultGrid.ny * preset.defaultGrid.dx,
                    layers: preset.defaultGrid.nLayers,
                  })}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <details className="hs-details" data-find="season">
        <summary className="hs-details-summary">
          <span>{t('nav.map.moreOptions')}</span>
          <span className="hs-preset-meta">{t(`panel.season.${season}`)} · {t(`panel.quality.${quality}`)}</span>
        </summary>
        <div className="hs-details-body">
          <h3 className="hs-subtitle">{t('panel.season.title')}</h3>
          <p className="hs-helper-text">{t('panel.season.hint')}</p>
          <div className="hs-grid-2" role="group" aria-label={t('panel.season.title')}>
            {SEASON_IDS.map((s) => (
              <button
                key={s} type="button" aria-pressed={season === s}
                className={`hs-btn hs-btn-compact ${season === s ? 'hs-btn-active' : ''}`}
                onClick={() => props.onSelectSeason(s)}
              >
                {t(`panel.season.${s}`)}
              </button>
            ))}
          </div>
          <h3 className="hs-subtitle">{t('panel.quality.title')}</h3>
          <div className="hs-grid-3" role="group" aria-label={t('panel.quality.title')}>
            {QUALITY_PRESET_IDS.map((tier) => (
              <button
                key={tier} type="button" aria-pressed={quality === tier}
                className={`hs-btn hs-btn-compact ${quality === tier ? 'hs-btn-active' : ''}`}
                onClick={() => props.onSelectQuality(tier)}
              >
                {t(`panel.quality.${tier}`)}
              </button>
            ))}
          </div>
          <p className="hs-helper-text">{t('panel.quality.treeBudget', { count: qualityConfig.maxInstancedTrees })}</p>
        </div>
      </details>
    </>
  );
}
