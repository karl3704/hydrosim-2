import {
  SOIL_MATERIALS,
  type SoilLayerTemplate,
  type SoilMaterialId,
} from '../../core/state/soilProfiles';
import { type TranslationKey } from '../../i18n/en';
import { type Translator } from '../../i18n/i18n';
import { SOIL_PRESET_IDS, type SoilPresetId } from './editorTypes';

export interface SoilProfileEditorProps {
  readonly t: Translator;
  readonly layers: readonly SoilLayerTemplate[];
  readonly onChangeLayer: (layerIdx: number, patch: Partial<SoilLayerTemplate>) => void;
  readonly onApplyPreset: (presetId: SoilPresetId) => void;
}

function toHexColor(colorHex: number): string {
  return `#${(colorHex & 0xffffff).toString(16).padStart(6, '0')}`;
}

export function SoilProfileEditor(props: SoilProfileEditorProps) {
  const { t, layers, onChangeLayer, onApplyPreset } = props;
  const totalDepthM = layers.reduce((acc, l) => acc + l.thicknessM, 0);

  return (
    <div className="hs-soil-editor">
      <div className="hs-field-row">
        <span className="hs-group-label">{t('editor.soil.presets')}</span>
        <span className="hs-preset-meta">
          {t('editor.soil.totalDepth', { count: layers.length, depth: totalDepthM.toFixed(1) })}
        </span>
      </div>

      <div className="hs-grid-2">
        {SOIL_PRESET_IDS.map((presetId) => (
          <button
            key={presetId}
            type="button"
            className="hs-btn hs-btn-compact"
            onClick={() => onApplyPreset(presetId)}
          >
            {t(`editor.soil.preset.${presetId}`)}
          </button>
        ))}
      </div>

      <div className="hs-soil-header" aria-hidden="true">
        <span />
        <span>{t('editor.soil.colLayer')}</span>
        <span>{t('editor.soil.colMaterial')}</span>
        <span>{t('editor.soil.colDepth')}</span>
        <span>{t('editor.soil.colMoisture')}</span>
      </div>

      <div className="hs-soil-list" role="list" aria-label={t('editor.soil.layersTitle')}>
        {layers.map((layer, idx) => {
          const mat = SOIL_MATERIALS[layer.materialId] ?? SOIL_MATERIALS[4]!;
          const satPct = Math.round((layer.initialSaturation ?? 0.5) * 100);
          return (
            <div key={idx} className="hs-soil-row" role="listitem">
              <span
                className="hs-swatch"
                style={{ backgroundColor: toHexColor(mat.colorHex) }}
                aria-hidden="true"
              />
              <span className="hs-soil-idx">{idx + 1}</span>
              <select
                className="hs-select hs-select-compact"
                aria-label={t('editor.soil.layerMaterial', { index: idx + 1 })}
                value={String(layer.materialId)}
                onChange={(ev) =>
                  onChangeLayer(idx, { materialId: Number(ev.target.value) as SoilMaterialId })
                }
              >
                {SOIL_MATERIALS.map((m) => (
                  <option key={m.id} value={String(m.id)}>
                    {t(m.nameKey as TranslationKey)}
                  </option>
                ))}
              </select>
              <input
                type="number"
                className="hs-input-num"
                aria-label={t('editor.soil.layerThickness', { index: idx + 1 })}
                min={0.02}
                max={20}
                step={0.05}
                value={layer.thicknessM}
                onChange={(ev) => {
                  const v = Number(ev.target.value);
                  if (Number.isFinite(v) && v > 0) onChangeLayer(idx, { thicknessM: v });
                }}
                title={t('editor.soil.thicknessHint')}
              />
              <input
                type="number"
                className="hs-input-num"
                aria-label={t('editor.soil.layerSaturation', { index: idx + 1 })}
                min={0}
                max={100}
                step={5}
                value={satPct}
                onChange={(ev) => {
                  const v = Number(ev.target.value);
                  if (Number.isFinite(v)) {
                    onChangeLayer(idx, { initialSaturation: Math.max(0, Math.min(1, v / 100)) });
                  }
                }}
                title={t('editor.soil.saturationHint')}
              />
            </div>
          );
        })}
      </div>
      <p className="hs-helper-text">{t('editor.soil.columnsLegend')}</p>
    </div>
  );
}
