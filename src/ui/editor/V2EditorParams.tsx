import { type BuildingOccupancy } from '../../core/v2/buildingRegistry';
import { type DefenceKind } from '../../core/v2/defences';
import { type TranslationKey } from '../../i18n/en';
import { type Translator } from '../../i18n/i18n';
import {
  BUILDING_OCCUPANCY_OPTIONS,
  DEFENCE_KIND_OPTIONS,
  MAX_BRUSH_RADIUS_CELLS,
  MIN_BRUSH_RADIUS_CELLS,
  type EditorBrushConfig,
} from './editorTypes';

export interface V2EditorParamsProps {
  readonly t: Translator;
  readonly config: EditorBrushConfig;
  readonly dx: number;
  readonly buildingCount: number;
  readonly defenceCount: number;
  readonly onUpdateConfig: (patch: Partial<EditorBrushConfig>) => void;
}

const FOOTPRINT_SIZES: readonly (1 | 2 | 3)[] = [1, 2, 3];

/** Plain-language options for v2 Building Placement & Budgeted Flood Defence tools. */
export function V2EditorParams(props: V2EditorParamsProps) {
  const { t, config, dx, buildingCount, defenceCount, onUpdateConfig } = props;
  const tool = config.activeTool;

  if (tool === 'place_building') {
    return (
      <>
        <label className="hs-slider-field">
          <span>{t('editor.building.occupancy')}</span>
          <select
            className="hs-select"
            value={config.buildingOccupancy}
            onChange={(ev) => onUpdateConfig({ buildingOccupancy: ev.target.value as BuildingOccupancy })}
          >
            {BUILDING_OCCUPANCY_OPTIONS.map((occ) => (
              <option key={occ} value={occ}>
                {t(`v2.occupancy.${occ}` as TranslationKey)}
              </option>
            ))}
          </select>
        </label>

        <label className="hs-slider-field">
          <div className="hs-field-row">
            <span>{t('editor.building.stories')}</span>
            <span className="hs-field-value">
              {t('editor.building.storiesValue', { count: config.buildingStories })}
            </span>
          </div>
          <input
            type="range"
            min={1}
            max={6}
            step={1}
            value={config.buildingStories}
            onChange={(ev) => onUpdateConfig({ buildingStories: Number(ev.target.value) })}
          />
        </label>

        <div className="hs-slider-field">
          <span>{t('editor.building.footprint')}</span>
          <div className="hs-grid-3" role="group" aria-label={t('editor.building.footprint')}>
            {FOOTPRINT_SIZES.map((sz) => (
              <button
                key={sz}
                type="button"
                className={`hs-btn hs-btn-compact ${config.buildingFootprintSize === sz ? 'hs-btn-active' : ''}`}
                aria-pressed={config.buildingFootprintSize === sz}
                onClick={() => onUpdateConfig({ buildingFootprintSize: sz })}
              >
                {t('editor.building.footprintValue', { size: sz })}
              </button>
            ))}
          </div>
        </div>

        <p className="hs-helper-text">{t('editor.building.count', { count: buildingCount })}</p>
      </>
    );
  }

  if (tool === 'place_defence') {
    const isLineBarrier =
      config.defenceKind === 'floodwall' ||
      config.defenceKind === 'levee' ||
      config.defenceKind === 'mobile_barrier';
    const radiusM = (config.radiusCells * dx).toFixed(0);

    return (
      <>
        <label className="hs-slider-field">
          <span>{t('v2.defence.kindLabel')}</span>
          <select
            className="hs-select"
            value={config.defenceKind}
            onChange={(ev) =>
              onUpdateConfig({ defenceKind: ev.target.value as DefenceKind, defencePendingStart: null })
            }
          >
            {DEFENCE_KIND_OPTIONS.map((kind) => (
              <option key={kind} value={kind}>
                {t(`v2.defence.${kind}` as TranslationKey)}
              </option>
            ))}
          </select>
        </label>

        {isLineBarrier ? (
          <>
            <div className={`hs-banner ${config.defencePendingStart ? 'hs-banner-warn' : 'hs-banner-info'}`}>
              <span>
                {config.defencePendingStart
                  ? t('editor.defence.pickSecond', {
                      x: config.defencePendingStart[0],
                      y: config.defencePendingStart[1],
                    })
                  : t('editor.defence.pickFirst')}
              </span>
              {config.defencePendingStart ? (
                <button
                  type="button"
                  className="hs-btn hs-btn-compact"
                  onClick={() => onUpdateConfig({ defencePendingStart: null })}
                >
                  {t('action.cancel')}
                </button>
              ) : null}
            </div>
            <label className="hs-slider-field">
              <div className="hs-field-row">
                <span>{t('v2.defence.height')}</span>
                <span className="hs-field-value">+{config.defenceHeightM.toFixed(1)} m</span>
              </div>
              <input
                type="range"
                min={0.4}
                max={6}
                step={0.2}
                value={config.defenceHeightM}
                onChange={(ev) => onUpdateConfig({ defenceHeightM: Number(ev.target.value) })}
              />
            </label>
          </>
        ) : (
          <>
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
            {config.defenceKind === 'retention_basin' ? (
              <label className="hs-slider-field">
                <div className="hs-field-row">
                  <span>{t('v2.defence.excavation')}</span>
                  <span className="hs-field-value">−{config.defenceExcavationM.toFixed(1)} m</span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={5}
                  step={0.25}
                  value={config.defenceExcavationM}
                  onChange={(ev) => onUpdateConfig({ defenceExcavationM: Number(ev.target.value) })}
                />
              </label>
            ) : null}
          </>
        )}

        <p className="hs-helper-text">
          {defenceCount === 1 ? t('v2.defence.countOne') : t('v2.defence.count', { count: defenceCount })}
        </p>
      </>
    );
  }

  return null;
}
