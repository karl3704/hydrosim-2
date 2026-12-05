import { type VegTypeId } from '../../core/state/vegetationSpecs';
import { type TranslationKey } from '../../i18n/en';
import { type PresetId } from '../../presets/presetRegistry';
import { type HydrographLimbPhase } from '../charts/hydrographMetrics';
import { type EditorToolId } from '../editor/editorTypes';

export type TutorialModuleId = 'basics' | 'landscape' | 'defences' | 'snow' | 'ownmap' | 'catchment';

export const TUTORIAL_MODULE_IDS: readonly TutorialModuleId[] = [
  'basics',
  'landscape',
  'defences',
  'snow',
  'ownmap',
  'catchment',
] as const;

export type TutorialSidebarTabId = 'scenarios' | 'editor' | 'storm' | 'impact';

export const TUTORIAL_ANCHOR_IDS = [
  'scene',
  'camera',
  'play',
  'hud-rain',
  'hydrograph',
  'speed',
  'reset',
  'tab-editor',
  'tool-landuse',
  'tool-landuse-type',
  'preset-floodplain-town',
  'preset-alpine',
  'budget-mobile-retract',
  'budget-mobile-deploy',
  'damage-range',
  'roi-save-baseline',
  'roi-bcr',
  'roi-period',
  'snow-clear',
  'map-new',
  'map-online',
  'map-catchment',
  'map-file',
  'tab-storm',
  'underground',
  'help',
  'opendata-fetch',
  'catchment-pad',
  'catchment-options',
  'river-inflow',
  'opendata-load',
] as const;

export type TutorialAnchorId = (typeof TUTORIAL_ANCHOR_IDS)[number];

/** Declares where each data-tutorial-id anchor lives so tests and UI auto-reveal stay in sync. */
export interface TutorialAnchorLocation {
  /** 'dialog' = inside the open online-map dialog (the tutorial card is then shown inside that dialog). */
  readonly region: 'topbar' | 'viewport' | 'sidebar' | 'dialog';
  readonly requiredTab?: TutorialSidebarTabId;
  readonly requiresRoiDetails?: boolean;
  readonly requiresLanduseTool?: boolean;
  readonly noBackdropDim?: boolean;
}

export const TUTORIAL_ANCHOR_LOCATIONS: Readonly<Record<TutorialAnchorId, TutorialAnchorLocation>> = {
  scene: { region: 'viewport', noBackdropDim: true },
  camera: { region: 'viewport', noBackdropDim: true },
  play: { region: 'topbar' },
  'hud-rain': { region: 'viewport' },
  hydrograph: { region: 'viewport' },
  speed: { region: 'topbar' },
  reset: { region: 'topbar' },
  'tab-editor': { region: 'sidebar' },
  'tool-landuse': { region: 'sidebar', requiredTab: 'editor', noBackdropDim: true },
  'tool-landuse-type': { region: 'sidebar', requiredTab: 'editor', requiresLanduseTool: true, noBackdropDim: true },
  'preset-floodplain-town': { region: 'sidebar', requiredTab: 'scenarios' },
  'preset-alpine': { region: 'sidebar', requiredTab: 'scenarios' },
  'budget-mobile-retract': { region: 'sidebar', requiredTab: 'impact' },
  'budget-mobile-deploy': { region: 'sidebar', requiredTab: 'impact' },
  'damage-range': { region: 'sidebar', requiredTab: 'impact' },
  'roi-save-baseline': { region: 'sidebar', requiredTab: 'impact', requiresRoiDetails: true },
  'roi-bcr': { region: 'sidebar', requiredTab: 'impact', requiresRoiDetails: true },
  'roi-period': { region: 'sidebar', requiredTab: 'impact', requiresRoiDetails: true },
  'snow-clear': { region: 'sidebar', requiredTab: 'impact' },
  'map-new': { region: 'sidebar', requiredTab: 'scenarios' },
  'map-online': { region: 'sidebar', requiredTab: 'scenarios' },
  'map-catchment': { region: 'sidebar', requiredTab: 'scenarios' },
  'map-file': { region: 'sidebar', requiredTab: 'scenarios' },
  'tab-storm': { region: 'sidebar' },
  underground: { region: 'viewport' },
  help: { region: 'topbar' },
  'opendata-fetch': { region: 'dialog' },
  'catchment-pad': { region: 'dialog', noBackdropDim: true },
  'catchment-options': { region: 'dialog' },
  'river-inflow': { region: 'dialog' },
  'opendata-load': { region: 'dialog' },
};

/** Steps of the online-map dialog, reported by the dialog itself (Session 26, module 6). */
export type OpenDataTutorialStage = 'dialog_open' | 'terrain_ready' | 'outlet_picked' | 'imported';

export type TutorialEvent =
  | { readonly type: 'camera_moved' }
  | { readonly type: 'run_state'; readonly running: boolean }
  | { readonly type: 'sim_time'; readonly simTimeSec: number }
  | { readonly type: 'phase'; readonly phase: HydrographLimbPhase }
  | { readonly type: 'reset' }
  | { readonly type: 'tab'; readonly tab: TutorialSidebarTabId }
  | { readonly type: 'preset_loaded'; readonly presetId: PresetId | null }
  | { readonly type: 'tool_selected'; readonly tool: EditorToolId }
  | { readonly type: 'brush_applied'; readonly tool: EditorToolId; readonly vegType?: VegTypeId }
  | { readonly type: 'defence_added'; readonly defenceId: string }
  | { readonly type: 'defence_retracted'; readonly defenceId: string }
  | { readonly type: 'defence_deployed'; readonly defenceId: string }
  | { readonly type: 'baseline_saved' }
  | { readonly type: 'roi_ready' }
  | { readonly type: 'snow_cleared' }
  | { readonly type: 'opendata'; readonly stage: OpenDataTutorialStage };

export type TutorialEventType = TutorialEvent['type'];

export type TutorialAdvanceRule =
  | 'next'
  | { readonly type: 'camera_moved' }
  | { readonly type: 'run_state'; readonly running: boolean }
  | { readonly type: 'sim_time_gte'; readonly sec: number }
  | { readonly type: 'phase'; readonly phase: HydrographLimbPhase }
  | { readonly type: 'reset' }
  | { readonly type: 'tab'; readonly tab: TutorialSidebarTabId }
  | { readonly type: 'preset_loaded'; readonly presetId?: PresetId }
  | { readonly type: 'tool_selected'; readonly tool: EditorToolId }
  | { readonly type: 'brush_applied'; readonly kind: 'landuse' | 'urban' }
  | { readonly type: 'defence_added' }
  | { readonly type: 'defence_retracted' }
  | { readonly type: 'defence_deployed' }
  | { readonly type: 'baseline_saved' }
  | { readonly type: 'roi_ready' }
  | { readonly type: 'snow_cleared' }
  | { readonly type: 'opendata'; readonly stage: OpenDataTutorialStage };

export interface TutorialPrerequisite {
  readonly preset?: PresetId;
  readonly tab?: TutorialSidebarTabId;
  readonly speed?: number;
  readonly paused?: boolean;
  readonly openSidebar?: boolean;
  readonly openRoiDetails?: boolean;
  readonly expandHydrograph?: boolean;
  readonly editorTool?: EditorToolId;
}

export interface TutorialEvalContext {
  readonly activePresetId: PresetId | null;
  readonly activeTab: TutorialSidebarTabId;
  readonly running: boolean;
  readonly mobileBarrierDeployed: boolean;
}

export interface TutorialStep {
  readonly id: string;
  readonly module: TutorialModuleId;
  readonly anchor: TutorialAnchorId;
  readonly textKey: TranslationKey;
  readonly advanceOn: TutorialAdvanceRule;
  readonly prerequisite?: TutorialPrerequisite;
  readonly skipIf?: (ctx: TutorialEvalContext) => boolean;
}

export interface TutorialModuleSpec {
  readonly id: TutorialModuleId;
  readonly order: number;
  readonly titleKey: TranslationKey;
  readonly subtitleKey: TranslationKey;
  readonly durationKey: TranslationKey;
  readonly presetId: PresetId;
  readonly defaultSpeed?: number;
  readonly startPaused?: boolean;
}

export interface TutorialPersistedState {
  readonly version: 1;
  readonly completedModules: readonly TutorialModuleId[];
  readonly activeModule: TutorialModuleId | null;
  readonly stepIndex: number;
  readonly lastCompletedModule: TutorialModuleId | null;
}
