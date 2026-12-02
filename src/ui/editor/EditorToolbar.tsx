import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEGETATION_SPECS, type VegTypeId } from '../../core/state/vegetationSpecs';
import { type TranslationKey } from '../../i18n/en';
import { type Translator } from '../../i18n/i18n';
import { EditorPlacementParams } from './EditorPlacementParams';
import {
  EDITOR_TOOL_IDS,
  MAX_BRUSH_RADIUS_CELLS,
  MIN_BRUSH_RADIUS_CELLS,
  type EditorBrushConfig,
  type EditorToolId,
  type SoilPresetId,
} from './editorTypes';
import { SoilProfileEditor } from './SoilProfileEditor';

export interface EditorToolbarProps {
  readonly t: Translator;
  readonly config: EditorBrushConfig;
  readonly dx: number;
  readonly gaugeCount: number;
  readonly boundaryCount: number;
  readonly barrierCount: number;
  readonly disabled: boolean;
  readonly onSelectTool: (tool: EditorToolId) => void;
  readonly onUpdateConfig: (patch: Partial<EditorBrushConfig>) => void;
  readonly onChangeSoilLayer: (layerIdx: number, patch: Partial<SoilLayerTemplate>) => void;
  readonly onApplySoilPreset: (presetId: SoilPresetId) => void;
}

const DISK_TOOLS = new Set<EditorToolId>([
  'raise_lower', 'smooth', 'carve_river', 'paint_soil', 'paint_landuse',
]);

export function EditorToolbar(props: EditorToolbarProps) {
  const {
    t, config, dx, gaugeCount, boundaryCount, barrierCount, disabled,
    onSelectTool, onUpdateConfig, onChangeSoilLayer, onApplySoilPreset,
  } = props;

  const tool = config.activeTool;
  const showRadius = DISK_TOOLS.has(tool);
  const radiusM = (config.radiusCells * dx).toFixed(0);

  return (
    <div className="hs-editor-panel">
      <section className="hs-section">
        <h2 className="hs-section-title">{t('editor.tools.title')}</h2>
        <div className="hs-grid-2" role="group" aria-label={t('editor.tools.title')}>
          {EDITOR_TOOL_IDS.map((toolId) => (
            <button
              key={toolId}
              type="button"
              disabled={disabled}
              className={`hs-btn hs-btn-compact ${tool === toolId ? 'hs-btn-active' : ''}`}
              aria-pressed={tool === toolId}
              onClick={() => onSelectTool(toolId)}
            >
              {t(`editor.tool.${toolId}`)}
            </button>
          ))}
        </div>
        <span className="hs-preset-desc">
          {tool === 'navigate' ? t('editor.hint.navigate') : t('editor.hint.paint')}
        </span>
      </section>

      {tool !== 'navigate' ? (
        <section className="hs-section">
          <h2 className="hs-section-title">{t('editor.params.title')}</h2>

          {showRadius ? (
            <label className="hs-slider-field">
              <div className="hs-field-row">
                <span>{t('editor.param.radius')}</span>
                <span className="hs-preset-meta">
                  {t('editor.param.radiusValue', { cells: config.radiusCells, meters: radiusM })}
                </span>
              </div>
              <input
                type="range"
                min={MIN_BRUSH_RADIUS_CELLS}
                max={MAX_BRUSH_RADIUS_CELLS}
                step={1}
                value={config.radiusCells}
                onChange={(ev) => onUpdateConfig({ radiusCells: Number(ev.target.value) })}
              />
            </label>
          ) : null}

          {tool === 'raise_lower' ? (
            <>
              <div className="hs-grid-2" role="group" aria-label={t('editor.param.direction')}>
                <button
                  type="button"
                  className={`hs-btn hs-btn-compact ${config.raiseLowerMode === 'raise' ? 'hs-btn-active' : ''}`}
                  aria-pressed={config.raiseLowerMode === 'raise'}
                  onClick={() => onUpdateConfig({ raiseLowerMode: 'raise' })}
                >
                  {t('editor.param.raise')}
                </button>
                <button
                  type="button"
                  className={`hs-btn hs-btn-compact ${config.raiseLowerMode === 'lower' ? 'hs-btn-active' : ''}`}
                  aria-pressed={config.raiseLowerMode === 'lower'}
                  onClick={() => onUpdateConfig({ raiseLowerMode: 'lower' })}
                >
                  {t('editor.param.lower')}
                </button>
              </div>
              <label className="hs-slider-field">
                <div className="hs-field-row">
                  <span>{t('editor.param.deltaM')}</span>
                  <span className="hs-preset-meta">{config.deltaM.toFixed(1)} m</span>
                </div>
                <input
                  type="range" min={0.1} max={5} step={0.1} value={config.deltaM}
                  onChange={(ev) => onUpdateConfig({ deltaM: Number(ev.target.value) })}
                />
              </label>
            </>
          ) : null}

          {tool === 'smooth' ? (
            <label className="hs-slider-field">
              <div className="hs-field-row">
                <span>{t('editor.param.strength')}</span>
                <span className="hs-preset-meta">{Math.round(config.smoothStrength * 100)}%</span>
              </div>
              <input
                type="range" min={0.05} max={1} step={0.05} value={config.smoothStrength}
                onChange={(ev) => onUpdateConfig({ smoothStrength: Number(ev.target.value) })}
              />
            </label>
          ) : null}

          {tool === 'carve_river' ? (
            <label className="hs-slider-field">
              <div className="hs-field-row">
                <span>{t('editor.param.carveDepth')}</span>
                <span className="hs-preset-meta">{config.carveDepthM.toFixed(1)} m</span>
              </div>
              <input
                type="range" min={0.1} max={5} step={0.1} value={config.carveDepthM}
                onChange={(ev) => onUpdateConfig({ carveDepthM: Number(ev.target.value) })}
              />
            </label>
          ) : null}

          {tool === 'paint_soil' ? (
            <SoilProfileEditor
              t={t}
              layers={config.soilLayers}
              onChangeLayer={onChangeSoilLayer}
              onApplyPreset={onApplySoilPreset}
            />
          ) : null}

          {tool === 'paint_landuse' ? (
            <>
              <label className="hs-slider-field">
                <span>{t('editor.param.landuse')}</span>
                <select
                  className="hs-select"
                  value={String(config.vegType)}
                  onChange={(ev) => onUpdateConfig({ vegType: Number(ev.target.value) as VegTypeId })}
                >
                  {VEGETATION_SPECS.map((v) => (
                    <option key={v.id} value={String(v.id)}>
                      {t(v.nameKey as TranslationKey)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="hs-slider-field">
                <div className="hs-field-row">
                  <span>{t('editor.param.vegAge')}</span>
                  <span className="hs-preset-meta">{t('editor.param.vegAgeValue', { years: config.vegAgeYears })}</span>
                </div>
                <input
                  type="range" min={0} max={60} step={1} value={config.vegAgeYears}
                  onChange={(ev) => onUpdateConfig({ vegAgeYears: Number(ev.target.value) })}
                />
              </label>
            </>
          ) : null}

          <EditorPlacementParams
            t={t}
            config={config}
            gaugeCount={gaugeCount}
            boundaryCount={boundaryCount}
            barrierCount={barrierCount}
            onUpdateConfig={onUpdateConfig}
          />
        </section>
      ) : null}
    </div>
  );
}
