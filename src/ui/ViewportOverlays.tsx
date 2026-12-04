import { useEffect, useMemo } from 'react';
import { type Locale, type Translator } from '../i18n/i18n';
import { MAP_LAYER_MODES, type MapLayerMode } from '../renderer/mapLayers';
import { type SurfaceProbeSample } from '../renderer/rendererContracts';
import { isEditableTarget } from './domHelpers';
import { ColumnInspector } from './inspector/ColumnInspector';
import { type HoverProbeTarget } from './inspector/useColumnSelection';
import { TelemetryHud } from './panels/TelemetryHud';
import { extractInstancedOverlayFromScenario } from './scenarioOverlay';
import { type SimUiState } from './simControllerState';
import { HoverProbe } from './viewport/HoverProbe';
import { UndergroundButton } from './viewport/UndergroundButton';
import { MapLayerSwitcher } from './viewport/MapLayerSwitcher';
import { MapLegend, normalizeLegendDefenceKinds } from './viewport/MapLegend';

export interface ViewportOverlaysProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly simState: SimUiState;
  readonly showStartHint: boolean;
  readonly forceExpandHydrograph?: boolean;
  readonly areaSelectMode: boolean;
  readonly hoverProbe: HoverProbeTarget | null;
  readonly sampleSurface: (x: number, y: number) => SurfaceProbeSample | null;
  readonly onChangeMapLayer: (mode: MapLayerMode) => void;
  readonly onToggleAreaSelect: () => void;
  readonly onCloseInspector: () => void;
  readonly onExitEditorTool: () => void;
  readonly onDismissNotice: () => void;
  readonly onDismissStartHint: () => void;
  readonly onQuickStart: () => void;
}

/**
 * Viewport-anchored overlays extracted from App.tsx:
 * - WebGL2 unavailability fallback, Live TelemetryHud & collapsible Hydrograph
 * - Right-anchored ColumnInspector & zero-Worker-message HoverProbe
 * - Bottom-right MapLayerSwitcher (keys 1-4) and single context-sensitive MapLegend
 */
export function ViewportOverlays(props: ViewportOverlaysProps) {
  const {
    locale, t, simState, showStartHint, forceExpandHydrograph,
    areaSelectMode, hoverProbe, sampleSurface,
    onChangeMapLayer, onToggleAreaSelect, onCloseInspector,
    onExitEditorTool, onDismissNotice, onDismissStartHint, onQuickStart,
  } = props;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;
      if (isEditableTarget(ev.target)) return;
      const digit = Number(ev.key);
      if (ev.key.length === 1 && digit >= 1 && digit <= MAP_LAYER_MODES.length) {
        onChangeMapLayer(MAP_LAYER_MODES[digit - 1]!);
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

  const probeSample = hoverProbe ? sampleSurface(hoverProbe.cellX, hoverProbe.cellY) : null;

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
        pace={{ targetSpeed: simState.speedMultiplier, achievedSpeed: simState.achievedSpeedMultiplier, limited: simState.speedLimited }}
        telemetry={simState.telemetry}
        v2={simState.v2}
        gaugeSpecs={simState.activeScenario?.gauges ?? []}
        gaugePeaks={simState.gaugePeaks}
        hydrograph={simState.hydrograph}
        hoveredCell={simState.hoveredCell}
        curtainExaggeration={simState.curtainExaggeration}
        computeEngine={simState.computeEngine}
        activeEditorTool={simState.editor.activeTool}
        gaugePendingStart={simState.editor.gaugePendingStart}
        defencePendingStart={simState.editor.defencePendingStart}
        defenceKind={simState.editor.defenceKind}
        barrierErase={simState.editor.barrierErase}
        notice={simState.notice}
        showStartHint={showStartHint}
        forceExpandHydrograph={forceExpandHydrograph}
        autoCollapseHydrograph={simState.inspectionRect !== null}
        bottomRightSlot={
          <div className="hs-map-dock">
            <MapLegend
              t={t}
              activeLayer={simState.mapLayer}
              presentDefenceKinds={presentDefenceKinds}
              hasShallowBedrock={simState.hasShallowBedrock}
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

      <ColumnInspector
        locale={locale}
        t={t}
        snapshot={simState.inspection}
        hasSelection={simState.inspectionRect !== null}
        dxM={simState.activeScenario?.grid.dx ?? 2}
        areaSelectMode={areaSelectMode}
        onToggleAreaSelect={onToggleAreaSelect}
        onClose={onCloseInspector}
      />

      {simState.editor.activeTool === 'navigate' && simState.inspectionRect === null && !areaSelectMode ? (
        <UndergroundButton t={t} onClick={onToggleAreaSelect} />
      ) : null}

      <HoverProbe
        locale={locale}
        t={t}
        target={hoverProbe}
        sample={probeSample}
        mapLayer={simState.mapLayer}
      />
    </>
  );
}
