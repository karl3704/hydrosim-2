import { type Translator } from '../../i18n/i18n';
import { MAP_LAYER_MODES, type MapLayerMode } from '../../renderer/mapLayers';

export interface MapLayerSwitcherProps {
  readonly t: Translator;
  readonly activeLayer: MapLayerMode;
  readonly onChangeLayer: (mode: MapLayerMode) => void;
}

const LAYER_META: Readonly<
  Record<
    MapLayerMode,
    {
      readonly labelKey:
        | 'map.layer.realistic'
        | 'map.layer.waterways'
        | 'map.layer.soilMoisture'
        | 'map.layer.subsurface';
      readonly hintKey:
        | 'map.layer.realisticHint'
        | 'map.layer.waterwaysHint'
        | 'map.layer.soilMoistureHint'
        | 'map.layer.subsurfaceHint';
    }
  >
> = {
  realistic: { labelKey: 'map.layer.realistic', hintKey: 'map.layer.realisticHint' },
  waterways: { labelKey: 'map.layer.waterways', hintKey: 'map.layer.waterwaysHint' },
  soilMoisture: { labelKey: 'map.layer.soilMoisture', hintKey: 'map.layer.soilMoistureHint' },
  subsurface: { labelKey: 'map.layer.subsurface', hintKey: 'map.layer.subsurfaceHint' },
};

/**
 * Compact Swiss-cartography segmented layer switcher anchored bottom-right.
 * Supports 1-click toggle and keyboard shortcuts 1–4 (Realistic / Waterways / Soil Moisture / Groundwater & Rock).
 */
export function MapLayerSwitcher(props: MapLayerSwitcherProps) {
  const { t, activeLayer, onChangeLayer } = props;

  return (
    <div
      className="hs-float-card hs-layer-switcher"
      role="radiogroup"
      aria-label={t('map.layers.aria')}
      data-tutorial-id="map-layer-switcher"
    >
      {MAP_LAYER_MODES.map((mode, idx) => {
        const active = activeLayer === mode;
        const meta = LAYER_META[mode];
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={active}
            className={`hs-layer-btn ${active ? 'is-active' : ''}`}
            title={t(meta.hintKey)}
            onClick={() => onChangeLayer(mode)}
          >
            <span className="hs-layer-key" aria-hidden="true">{idx + 1}</span>
            <span>{t(meta.labelKey)}</span>
          </button>
        );
      })}
    </div>
  );
}
