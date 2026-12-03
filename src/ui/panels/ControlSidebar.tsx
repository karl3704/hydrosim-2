import { useRef, useState, type ChangeEvent } from 'react';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { type Season } from '../../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../../core/v2/damage';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type PresetId, type PresetMeta } from '../../presets/presetRegistry';
import { getQualityPreset, type QualityPresetId } from '../../renderer/rendererContracts';
import { type DamageBaselineRecord, type V2TelemetrySnapshot } from '../../worker/protocol';
import { EditorToolbar } from '../editor/EditorToolbar';
import { HyetographDesigner } from '../editor/HyetographDesigner';
import { type EditorBrushConfig, type EditorToolId, type SoilPresetId } from '../editor/editorTypes';
import { QUALITY_PRESET_IDS, SEASON_IDS } from '../formatters';
import { V2ImpactPanel } from './V2ImpactPanel';

export type SidebarTabId = 'scenarios' | 'editor' | 'storm' | 'impact';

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
  readonly editorConfig: EditorBrushConfig;
  readonly hyetograph: StormHyetograph;
  readonly simTimeSec: number;
  readonly running: boolean;
  readonly boundaryCount: number;
  readonly barrierCount: number;
  readonly hasManualEdits: boolean;
  readonly v2: V2TelemetrySnapshot | null;
  readonly baselineRecord: DamageBaselineRecord | null;
  readonly roiReturnPeriodMode: RoiReturnPeriodMode;
  readonly budgetCapEur: number | null;
  readonly snowInitMm: number;
  readonly activeTab?: SidebarTabId;
  readonly roiDetailsOpen?: boolean;
  readonly onChangeTab?: (tab: SidebarTabId) => void;
  readonly onToggleRoiDetails?: (open: boolean) => void;
  readonly onSelectPreset: (id: PresetId) => void;
  readonly onSelectQuality: (quality: QualityPresetId) => void;
  readonly onSelectSeason: (season: Season) => void;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
  readonly onSelectEditorTool: (tool: EditorToolId) => void;
  readonly onUpdateEditorConfig: (patch: Partial<EditorBrushConfig>) => void;
  readonly onChangeSoilLayer: (layerIdx: number, patch: Partial<SoilLayerTemplate>) => void;
  readonly onApplySoilPreset: (presetId: SoilPresetId) => void;
  readonly onChangeHyetograph: (hyetograph: StormHyetograph) => void;
  readonly onChangeBudgetCap: (capEur: number | null) => void;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
  readonly onToggleMobileBarrier: (defenceId: string, deployed: boolean) => void;
  readonly onRemoveDefence: (defenceId: string) => void;
  readonly onRemoveBuilding: (buildingId: number) => void;
  readonly onHoverDefence: (defenceId: string | null) => void;
  readonly onFocusBuilding: (buildingId: number) => void;
  readonly onCaptureBaseline: () => void;
  readonly onClearBaseline: () => void;
  readonly onChangeRoiReturnPeriod: (mode: RoiReturnPeriodMode) => void;
}

export function ControlSidebar(props: ControlSidebarProps) {
  const {
    open, locale, t, presets, activePresetId, activeScenario, quality, season, ramWarning,
    editorConfig, hyetograph, simTimeSec, running, boundaryCount, barrierCount, hasManualEdits,
    v2, baselineRecord, roiReturnPeriodMode, budgetCapEur, snowInitMm,
    activeTab: controlledTab, roiDetailsOpen, onChangeTab, onToggleRoiDetails,
    onSelectPreset, onSelectQuality, onSelectSeason, onExportJson, onImportJsonFile,
    onSelectEditorTool, onUpdateEditorConfig, onChangeSoilLayer, onApplySoilPreset, onChangeHyetograph,
    onChangeBudgetCap, onChangeSnowInitMm, onToggleMobileBarrier, onRemoveDefence,
    onRemoveBuilding, onHoverDefence, onFocusBuilding, onCaptureBaseline, onClearBaseline, onChangeRoiReturnPeriod,
  } = props;

  const [uncontrolledTab, setUncontrolledTab] = useState<SidebarTabId>('scenarios');
  const activeTab = controlledTab ?? uncontrolledTab;
  const selectTab = (tab: SidebarTabId): void => {
    setUncontrolledTab(tab);
    onChangeTab?.(tab);
  };
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const qualityConfig = getQualityPreset(quality);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) onImportJsonFile(file);
    event.target.value = '';
  };

  return (
    <aside
      id="hs-control-sidebar"
      className={`hs-sidebar ${open ? '' : 'hs-sidebar-closed'}`}
      aria-label={t('panel.toggleOpen')}
    >
      <div className="hs-tabs hs-tabs-4" role="tablist" aria-label={t('panel.tabs.aria')}>
        {(['scenarios', 'editor', 'storm', 'impact'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            data-tutorial-id={tab === 'editor' ? 'tab-editor' : undefined}
            aria-selected={activeTab === tab}
            className={`hs-tab ${activeTab === tab ? 'is-active' : ''}`}
            onClick={() => selectTab(tab)}
          >
            {t(`panel.tab.${tab}`)}
            {tab === 'editor' && editorConfig.activeTool !== 'navigate' ? (
              <span className="hs-tab-dot" aria-hidden="true" />
            ) : null}
          </button>
        ))}
      </div>

      {activeTab === 'scenarios' ? (
        <>
          <section className="hs-section">
            <h2 className="hs-section-title">{t('panel.presets.title')}</h2>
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
                const widthM = preset.defaultGrid.nx * preset.defaultGrid.dx;
                const heightM = preset.defaultGrid.ny * preset.defaultGrid.dx;
                return (
                  <button
                    key={preset.id} type="button"
                    data-tutorial-id={
                      preset.id === 'floodplain-town'
                        ? 'preset-floodplain-town'
                        : preset.id === 'alpine-rain-on-snow'
                          ? 'preset-alpine'
                          : undefined
                    }
                    className={`hs-preset-card ${isActive ? 'is-active' : ''}`}
                    aria-pressed={isActive} onClick={() => onSelectPreset(preset.id)}
                  >
                    <div className="hs-preset-head"><span>{preset.name[locale]}</span></div>
                    <span className="hs-preset-desc">{preset.description[locale]}</span>
                    <span className="hs-preset-meta">
                      {t('panel.presets.mapMeta', { widthM, heightM, layers: preset.defaultGrid.nLayers })}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="hs-section">
            <h2 className="hs-section-title">{t('panel.season.title')}</h2>
            <p className="hs-helper-text">{t('panel.season.hint')}</p>
            <div className="hs-grid-2" role="group" aria-label={t('panel.season.title')}>
              {SEASON_IDS.map((s) => (
                <button
                  key={s} type="button"
                  className={`hs-btn hs-btn-compact ${season === s ? 'hs-btn-active' : ''}`}
                  aria-pressed={season === s} onClick={() => onSelectSeason(s)}
                >
                  {t(`panel.season.${s}`)}
                </button>
              ))}
            </div>
          </section>

          <section className="hs-section">
            <h2 className="hs-section-title">{t('panel.io.title')}</h2>
            <div className="hs-grid-2">
              <button type="button" className="hs-btn hs-btn-compact" disabled={!activeScenario} onClick={onExportJson}>
                {t('panel.io.export')}
              </button>
              <button type="button" className="hs-btn hs-btn-compact" onClick={() => fileInputRef.current?.click()}>
                {t('panel.io.import')}
              </button>
            </div>
            <input ref={fileInputRef} type="file" accept=".json,application/json" className="hs-sr-only" aria-label={t('panel.io.import')} onChange={handleFileChange} />
            {ramWarning && activeScenario ? (
              <div className="hs-banner hs-banner-warn" role="alert">
                <span>{t('warning.ramHigh', { nx: activeScenario.grid.nx, ny: activeScenario.grid.ny, layers: activeScenario.grid.nLayers })}</span>
              </div>
            ) : null}
          </section>

          <details className="hs-details">
            <summary className="hs-details-summary">
              <span>{t('panel.quality.title')}</span>
              <span className="hs-preset-meta">{t(`panel.quality.${quality}`)}</span>
            </summary>
            <div className="hs-details-body">
              <div className="hs-grid-3" role="group" aria-label={t('panel.quality.title')}>
                {QUALITY_PRESET_IDS.map((tier) => (
                  <button
                    key={tier} type="button"
                    className={`hs-btn hs-btn-compact ${quality === tier ? 'hs-btn-active' : ''}`}
                    aria-pressed={quality === tier} onClick={() => onSelectQuality(tier)}
                  >
                    {t(`panel.quality.${tier}`)}
                  </button>
                ))}
              </div>
              <p className="hs-helper-text">{t('panel.quality.treeBudget', { count: qualityConfig.maxInstancedTrees })}</p>
            </div>
          </details>
        </>
      ) : null}

      {activeTab === 'editor' ? (
        <EditorToolbar
          t={t} config={editorConfig} dx={activeScenario?.grid.dx ?? 2}
          gaugeCount={activeScenario?.gauges.length ?? 0} boundaryCount={boundaryCount}
          barrierCount={barrierCount} buildingCount={v2?.buildings.length ?? 0}
          defenceCount={v2?.defences.length ?? 0} disabled={!activeScenario}
          onSelectTool={onSelectEditorTool} onUpdateConfig={onUpdateEditorConfig}
          onChangeSoilLayer={onChangeSoilLayer} onApplySoilPreset={onApplySoilPreset}
        />
      ) : null}

      {activeTab === 'storm' ? (
        <HyetographDesigner locale={locale} t={t} hyetograph={hyetograph} simTimeSec={simTimeSec} disabled={!activeScenario} onChangeHyetograph={onChangeHyetograph} />
      ) : null}

      {activeTab === 'impact' ? (
        <V2ImpactPanel
          locale={locale} t={t} v2={v2} baselineRecord={baselineRecord}
          roiReturnPeriodMode={roiReturnPeriodMode} budgetCapEur={budgetCapEur}
          snowInitMm={snowInitMm} running={running} disabled={!activeScenario}
          roiDetailsOpen={roiDetailsOpen} onToggleRoiDetails={onToggleRoiDetails}
          onChangeBudgetCap={onChangeBudgetCap} onChangeSnowInitMm={onChangeSnowInitMm}
          onToggleMobileBarrier={onToggleMobileBarrier} onRemoveDefence={onRemoveDefence}
          onRemoveBuilding={onRemoveBuilding} onHoverDefence={onHoverDefence} onFocusBuilding={onFocusBuilding}
          onCaptureBaseline={onCaptureBaseline} onClearBaseline={onClearBaseline}
          onChangeRoiReturnPeriod={onChangeRoiReturnPeriod}
        />
      ) : null}
    </aside>
  );
}
