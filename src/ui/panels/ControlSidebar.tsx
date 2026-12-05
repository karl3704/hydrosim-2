import { useState } from 'react';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { type Season } from '../../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../../core/v2/damage';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type LidarImportOptions, type RawDemGrid } from '../../io/lidarImport';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type BlankMapSpec } from '../../presets/blankScenario';
import { type PresetId, type PresetMeta } from '../../presets/presetRegistry';
import { type QualityPresetId } from '../../renderer/rendererContracts';
import { type DamageBaselineRecord, type V2TelemetrySnapshot } from '../../worker/protocol';
import { EditorToolbar } from '../editor/EditorToolbar';
import { HyetographDesigner } from '../editor/HyetographDesigner';
import { type EditorBrushConfig, type EditorToolId, type SoilPresetId } from '../editor/editorTypes';
import { MapTab } from './MapTab';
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
  readonly drainageMmPerHr: number;
  readonly activeTab?: SidebarTabId;
  readonly roiDetailsOpen?: boolean;
  readonly onChangeTab?: (tab: SidebarTabId) => void;
  readonly onToggleRoiDetails?: (open: boolean) => void;
  readonly onSelectPreset: (id: PresetId) => void;
  readonly onSelectQuality: (quality: QualityPresetId) => void;
  readonly onSelectSeason: (season: Season) => void;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
  readonly onImportLidarDem: (dem: RawDemGrid, options: LidarImportOptions) => void;
  readonly onLidarImportError: (err: unknown) => void;
  readonly onCreateNewMap: (spec: BlankMapSpec) => void;
  readonly onSelectEditorTool: (tool: EditorToolId) => void;
  readonly onUpdateEditorConfig: (patch: Partial<EditorBrushConfig>) => void;
  readonly onChangeSoilLayer: (layerIdx: number, patch: Partial<SoilLayerTemplate>) => void;
  readonly onApplySoilPreset: (presetId: SoilPresetId) => void;
  readonly onChangeHyetograph: (hyetograph: StormHyetograph) => void;
  readonly onChangeBudgetCap: (capEur: number | null) => void;
  readonly onChangeSnowInitMm: (snowInitMm: number) => void;
  readonly onChangeDrainageMmPerHr: (mmPerHr: number) => void;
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
    onImportLidarDem, onLidarImportError, onCreateNewMap,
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
            data-tutorial-id={tab === 'editor' ? 'tab-editor' : tab === 'storm' ? 'tab-storm' : undefined}
            aria-selected={activeTab === tab}
            title={t(`nav.intro.${tab}`)}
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

      {activeTab !== 'scenarios' ? <p className="hs-tab-intro">{t(`nav.intro.${activeTab}`)}</p> : null}

      {activeTab === 'scenarios' ? (
        <MapTab
          locale={locale} t={t} presets={presets} activePresetId={activePresetId}
          activeScenario={activeScenario} quality={quality} season={season} ramWarning={ramWarning}
          hasManualEdits={hasManualEdits} onSelectPreset={onSelectPreset}
          onSelectQuality={onSelectQuality} onSelectSeason={onSelectSeason}
          onExportJson={onExportJson} onImportJsonFile={onImportJsonFile}
          onImportLidarDem={onImportLidarDem} onLidarImportError={onLidarImportError}
          onCreateNewMap={onCreateNewMap}
        />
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
          drainageMmPerHr={props.drainageMmPerHr} onChangeDrainageMmPerHr={props.onChangeDrainageMmPerHr}
          importedTown={activeScenario?.provenance?.layerSources?.landuse === 'osm'}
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
