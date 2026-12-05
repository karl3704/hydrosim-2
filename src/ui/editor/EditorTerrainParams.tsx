import { type Translator } from '../../i18n/i18n';
import { MAX_BRUSH_RADIUS_CELLS, MIN_BRUSH_RADIUS_CELLS, type EditorBrushConfig } from './editorTypes';

export interface EditorTerrainParamsProps {
  readonly t: Translator;
  readonly config: EditorBrushConfig;
  readonly dx: number;
  readonly showRadius: boolean;
  readonly onUpdateConfig: (patch: Partial<EditorBrushConfig>) => void;
}

/** Brush size plus the options of the three terrain tools (raise/lower, smooth, carve river). */
export function EditorTerrainParams(props: EditorTerrainParamsProps) {
  const { t, config, dx, showRadius, onUpdateConfig } = props;
  const tool = config.activeTool;
  const radiusM = (config.radiusCells * dx).toFixed(0);
  return (
    <>
      {showRadius ? (
        <label className="hs-slider-field">
          <div className="hs-field-row">
            <span>{t('editor.param.radius')}</span>
            <span className="hs-field-value">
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
              <span className="hs-field-value">{config.deltaM.toFixed(1)} m</span>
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
                <span className="hs-field-value">{Math.round(config.smoothStrength * 100)}%</span>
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
                <span className="hs-field-value">{config.carveDepthM.toFixed(1)} m</span>
              </div>
              <input
                type="range" min={0.1} max={5} step={0.1} value={config.carveDepthM}
                onChange={(ev) => onUpdateConfig({ carveDepthM: Number(ev.target.value) })}
              />
            </label>
          ) : null}

    </>
  );
}
