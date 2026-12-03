import { type Translator } from '../../i18n/i18n';
import { MAP_LAYER_MODES, type MapLayerMode } from '../../renderer/mapLayers';

export interface MapLayerSwitcherProps {
  readonly t: Translator;
  readonly activeLayer: MapLayerMode;
  readonly onChangeLayer: (mode: MapLayerMode) => void;
}

/**
 * Compact Swiss-cartography segmented layer switcher anchored bottom-right.
 * Supports 1-click toggle and keyboard shortcuts 1 (Realistic) / 2 (Waterways).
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
        const labelKey = mode === 'realistic' ? 'map.layer.realistic' : 'map.layer.waterways';
        const hintKey = mode === 'realistic' ? 'map.layer.realisticHint' : 'map.layer.waterwaysHint';
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={active}
            className={`hs-layer-btn ${active ? 'is-active' : ''}`}
            title={t(hintKey)}
            onClick={() => onChangeLayer(mode)}
          >
            <span className="hs-layer-key" aria-hidden="true">{idx + 1}</span>
            <span>{t(labelKey)}</span>
          </button>
        );
      })}
    </div>
  );
}
