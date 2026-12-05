import { type BoundaryType } from '../../core/engine/computeBackend';
import { type Translator } from '../../i18n/i18n';
import {
  BOUNDARY_TYPE_OPTIONS,
  SOURCE_SIDE_OPTIONS,
  type EditorBrushConfig,
  type SourceSideOption,
} from './editorTypes';

export interface EditorPlacementParamsProps {
  readonly t: Translator;
  readonly config: EditorBrushConfig;
  readonly gaugeCount: number;
  readonly boundaryCount: number;
  readonly barrierCount: number;
  readonly onUpdateConfig: (patch: Partial<EditorBrushConfig>) => void;
}

/** Plain-language options for River Inflow/Edge, Measuring Station, and Levee/Floodwall tools. */
export function EditorPlacementParams(props: EditorPlacementParamsProps) {
  const { t, config, gaugeCount, boundaryCount, barrierCount, onUpdateConfig } = props;
  const tool = config.activeTool;

  if (tool === 'place_source') {
    return (
      <>
        <div className="hs-grid-2">
          <label className="hs-slider-field">
            <span>{t('editor.param.sourceSide')}</span>
            <select
              className="hs-select"
              value={config.sourceSide}
              onChange={(ev) => onUpdateConfig({ sourceSide: ev.target.value as SourceSideOption })}
            >
              {SOURCE_SIDE_OPTIONS.map((side) => (
                <option key={side} value={side}>{t(`editor.side.${side}`)}</option>
              ))}
            </select>
          </label>
          <label className="hs-slider-field">
            <span>{t('editor.param.sourceType')}</span>
            <select
              className="hs-select"
              value={config.sourceType}
              onChange={(ev) => onUpdateConfig({ sourceType: ev.target.value as BoundaryType })}
            >
              {BOUNDARY_TYPE_OPTIONS.map((bt) => (
                <option key={bt} value={bt}>{t(`editor.bc.${bt}`)}</option>
              ))}
            </select>
          </label>
        </div>
        <label className="hs-slider-field">
          <div className="hs-field-row">
            <span>{t('editor.param.spanCells')}</span>
            <span className="hs-field-value">{config.sourceSpanCells}</span>
          </div>
          <input
            type="range" min={2} max={32} step={1} value={config.sourceSpanCells}
            onChange={(ev) => onUpdateConfig({ sourceSpanCells: Number(ev.target.value) })}
          />
        </label>
        {config.sourceType === 'inflow' || config.sourceType === 'fixed_stage' ? (
          <label className="hs-slider-field">
            <div className="hs-field-row">
              <span>{config.sourceType === 'inflow' ? t('editor.param.inflowQ') : t('editor.param.stageDepth')}</span>
              <span className="hs-field-value">
                {config.sourceValue.toFixed(1)} {config.sourceType === 'inflow' ? 'm³/s' : 'm'}
              </span>
            </div>
            <input
              type="range" min={0.5} max={config.sourceType === 'inflow' ? 100 : 8} step={0.5}
              value={config.sourceValue}
              onChange={(ev) => onUpdateConfig({ sourceValue: Number(ev.target.value) })}
            />
          </label>
        ) : null}
        <p className="hs-helper-text">{t('editor.stats.boundaries', { count: boundaryCount })}</p>
      </>
    );
  }

  if (tool === 'place_gauge') {
    return (
      <>
        <div className={`hs-banner ${config.gaugePendingStart ? 'hs-banner-warn' : 'hs-banner-info'}`}>
          <span>
            {config.gaugePendingStart
              ? t('editor.gauge.pickSecond', { x: config.gaugePendingStart[0], y: config.gaugePendingStart[1] })
              : t('editor.gauge.pickFirst')}
          </span>
          {config.gaugePendingStart ? (
            <button
              type="button"
              className="hs-btn hs-btn-compact"
              onClick={() => onUpdateConfig({ gaugePendingStart: null })}
            >
              {t('action.cancel')}
            </button>
          ) : null}
        </div>
        <label className="hs-slider-field">
          <span>{t('editor.param.gaugeLabel')}</span>
          <input
            type="text"
            className="hs-text-input"
            value={config.gaugeLabel}
            placeholder={t('editor.param.gaugePlaceholder')}
            onChange={(ev) => onUpdateConfig({ gaugeLabel: ev.target.value })}
          />
        </label>
        <p className="hs-helper-text">{t('editor.stats.gauges', { count: gaugeCount })}</p>
      </>
    );
  }

  if (tool === 'draw_barrier') {
    return (
      <>
        <div className="hs-grid-2">
          <button
            type="button"
            className={`hs-btn hs-btn-compact ${!config.barrierErase && config.barrierKind === 'floodwall' ? 'hs-btn-active' : ''}`}
            aria-pressed={!config.barrierErase && config.barrierKind === 'floodwall'}
            onClick={() => onUpdateConfig({ barrierKind: 'floodwall', barrierErase: false })}
          >
            {t('editor.barrier.floodwall')}
          </button>
          <button
            type="button"
            className={`hs-btn hs-btn-compact ${!config.barrierErase && config.barrierKind === 'levee' ? 'hs-btn-active' : ''}`}
            aria-pressed={!config.barrierErase && config.barrierKind === 'levee'}
            onClick={() => onUpdateConfig({ barrierKind: 'levee', barrierErase: false })}
          >
            {t('editor.barrier.levee')}
          </button>
        </div>
        <label className="hs-slider-field">
          <div className="hs-field-row">
            <span>{t('editor.param.barrierHeight')}</span>
            <span className="hs-field-value">+{config.barrierHeightM.toFixed(1)} m</span>
          </div>
          <input
            type="range" min={0.2} max={8} step={0.2} value={config.barrierHeightM}
            disabled={config.barrierErase}
            title={config.barrierErase ? t('why.eraseMode') : undefined}
            onChange={(ev) => onUpdateConfig({ barrierHeightM: Number(ev.target.value) })}
          />
        </label>
        <button
          type="button"
          className={`hs-btn hs-btn-compact ${config.barrierErase ? 'hs-btn-active' : ''}`}
          aria-pressed={config.barrierErase}
          onClick={() => onUpdateConfig({ barrierErase: !config.barrierErase })}
        >
          {t('editor.barrier.erase')}
        </button>
        <p className="hs-helper-text">{t('editor.stats.barriers', { count: barrierCount })}</p>
      </>
    );
  }

  return null;
}
