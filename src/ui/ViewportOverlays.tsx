import { useEffect, useMemo } from 'react';
import { type Locale, type Translator } from '../i18n/i18n';
import { MAP_LAYER_MODES, type MapLayerMode } from '../renderer/mapLayers';
import { TelemetryHud } from './panels/TelemetryHud';
import { extractInstancedOverlayFromScenario } from './scenarioOverlay';
import { type SimUiState } from './simControllerState';
import { MapLayerSwitcher } from './viewport/MapLayerSwitcher';
import { MapLegend, normalizeLegendDefenceKinds } from './viewport/MapLegend';

export interface ViewportOverlaysProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly simState: SimUiState;
  readonly showStartHint: boolean;
  readonly forceExpandHydrograph?: boolean;
  readonly onChangeMapLayer: (mode: MapLayerMode) => void;
  readonly onExitEditorTool: () => void;
  readonly onDismissNotice: () => void;
  readonly onDismissStartHint: () => void;
  readonly onQuickStart: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Viewport-anchored overlays extracted from App.tsx:
 * - WebGL2 unavailability fallback
 * - Live TelemetryHud & collapsible Hydrograph
 * - Bottom-right MapLayerSwitcher (keys 1-2) and single context-sensitive MapLegend
 */
export function ViewportOverlays(props: ViewportOverlaysProps) {
  const {
    locale, t, simState, showStartHint, forceExpandHydrograph,
    onChangeMapLayer, onExitEditorTool, onDismissNotice, onDismissStartHint, onQuickStart,
  } = props;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;
      if (isEditableElement(ev.target)) return;
      const idx = ev.key === '1' ? 0 : ev.key === '2' ? 1 : -1;
      if (idx >= 0 && idx < MAP_LAYER_MODES.length) {
        onChangeMapLayer(MAP_LAYER_MODES[idx]!);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onChangeMapLayer]);

  const baseBarrierKinds = useMemo(() => {
    if (!simState.activeScenario) return [];
    const overlay = extractInstancedOverlayFromScenario(simState.activeScenario);
    return (overlay.barriers ?? []).map((b) => b.kind ?? 'floodwall');
  }, [simState.activeScenario]);

  const presentDefenceKinds = useMemo(() => {
    const combined: string[] = [...baseBarrierKinds];
    for (const def of simState.v2?.defences ?? []) combined.push(def.kind);
    if (combined.length === 0 && simState.barrierCount > 0) combined.push('floodwall');
    return normalizeLegendDefenceKinds(combined);
  }, [baseBarrierKinds, simState.v2?.defences, simState.barrierCount]);

  return (
    <>
      {simState.webglError ? (
        <div className="hs-webgl-fallback" role="alert">
          <p>{t('error.webglUnavailable', { reason: simState.webglError })}</p>
        </div>
      ) : null}

      <TelemetryHud
        locale={locale}
        t={t}
        loading={simState.loading}
        running={simState.running}
        telemetry={simState.telemetry}
        v2={simState.v2}
        gaugeSpecs={simState.activeScenario?.gauges ?? []}
        gaugePeaks={simState.gaugePeaks}
        hydrograph={simState.hydrograph}
        hoveredCell={simState.hoveredCell}
        curtainExaggeration={simState.curtainExaggeration}
        activeEditorTool={simState.editor.activeTool}
        gaugePendingStart={simState.editor.gaugePendingStart}
        defencePendingStart={simState.editor.defencePendingStart}
        defenceKind={simState.editor.defenceKind}
        barrierErase={simState.editor.barrierErase}
        notice={simState.notice}
        showStartHint={showStartHint}
        forceExpandHydrograph={forceExpandHydrograph}
        bottomRightSlot={
          <div className="hs-map-dock">
            <MapLegend
              t={t}
              activeLayer={simState.mapLayer}
              presentDefenceKinds={presentDefenceKinds}
            />
            <MapLayerSwitcher
              t={t}
              activeLayer={simState.mapLayer}
              onChangeLayer={onChangeMapLayer}
            />
          </div>
        }
        onExitEditorTool={onExitEditorTool}
        onDismissNotice={onDismissNotice}
        onDismissStartHint={onDismissStartHint}
        onQuickStart={onQuickStart}
      />
    </>
  );
}
