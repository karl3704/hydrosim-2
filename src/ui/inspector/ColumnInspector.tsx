import { memo, useMemo, useRef, useState } from 'react';
import { type ColumnProfileSnapshot } from '../../core/inspect/columnTypes';
import { type Locale, type Translator } from '../../i18n/i18n';
import { ChevronIcon } from '../icons';
import { type ColumnHoverId } from './ColumnIsoBlock';
import { ColumnStackSvg } from './ColumnStackSvg';
import { buildColumnViewModel, describeColumnHover, type ColumnInspectorViewModel } from './columnViewModel';
import { useFadePresence } from './useFadePresence';

export interface ColumnInspectorProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly snapshot: ColumnProfileSnapshot | null;
  readonly hasSelection: boolean;
  readonly dxM: number;
  readonly areaSelectMode: boolean;
  readonly onToggleAreaSelect: () => void;
  readonly onClose: () => void;
}

/**
 * Right-anchored Swiss-cartography Soil Column Inspector card: 4 plain-language headline rows,
 * a pseudo-3D textured soil block with pore water, water table and rock markers, a hover caption,
 * an opt-in "true proportions" switch and collapsible technical details. Fades in and out.
 * Memoised: the parent re-renders every frame, but this card only re-renders on new <= 4 Hz snapshots.
 */
export const ColumnInspector = memo(function ColumnInspector(props: ColumnInspectorProps) {
  const { locale, t, snapshot, hasSelection, dxM, areaSelectMode, onToggleAreaSelect, onClose } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [trueScale, setTrueScale] = useState(false);
  const [hoverId, setHoverId] = useState<ColumnHoverId>(null);
  const lastVm = useRef<ColumnInspectorViewModel | null>(null);
  const { mounted, leaving } = useFadePresence(hasSelection || areaSelectMode);

  const freshVm = useMemo(
    () => (snapshot ? buildColumnViewModel(snapshot, dxM, locale, t) : null),
    [snapshot, dxM, locale, t],
  );
  // Keep the last content on screen while the card fades out.
  if (freshVm) lastVm.current = freshVm;
  const vm = freshVm ?? (leaving ? lastVm.current : null);

  if (!mounted) return null;

  return (
    <aside
      className={`hs-float-card hs-inspector-card ${collapsed ? 'is-collapsed' : ''} ${leaving ? 'is-leaving' : ''}`}
      aria-label={t('inspect.aria')}
      data-testid="column-inspector"
    >
      <div className="hs-inspector-head">
        <strong className="hs-inspector-title">
          {vm ? vm.title : areaSelectMode ? t('inspect.selectAreaActive') : t('inspect.loading')}
        </strong>
        <div className="hs-inspector-head-actions">
          <button
            type="button"
            className="hs-btn hs-btn-icon hs-btn-ghost"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('inspect.expand') : t('inspect.collapse')}
            title={collapsed ? t('inspect.expand') : t('inspect.collapse')}
            onClick={() => setCollapsed((c) => !c)}
          >
            <ChevronIcon size={13} open={!collapsed} />
          </button>
          <button type="button" className="hs-btn hs-btn-icon hs-btn-ghost" aria-label={t('inspect.close')} title={t('inspect.close')} onClick={onClose}>
            ×
          </button>
        </div>
      </div>

      {collapsed ? null : !vm ? (
        <p className="hs-inspector-hint">{areaSelectMode ? t('inspect.selectAreaHint') : t('inspect.loading')}</p>
      ) : (
        <div className="hs-inspector-body">
          <dl className="hs-inspector-kv">
            {vm.summaryRows.map((row) => (
              <div key={row.id} className={`hs-inspector-kv-row is-${row.id}`} title={row.title}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>

          <figure className="hs-col-figure">
            <ColumnStackSvg key={trueScale ? 'true' : 'readable'} t={t} locale={locale} viewModel={vm}
              trueScale={trueScale} hoverId={hoverId} onHover={setHoverId} />
            <figcaption className={`hs-col-caption ${hoverId ? 'is-active' : ''}`} aria-live="polite">
              {describeColumnHover(vm, hoverId, t)}
            </figcaption>
            <div className="hs-col-scale-row">
              <label className="hs-col-switch" title={t('inspect.trueScaleTitle')}>
                <input type="checkbox" checked={trueScale} onChange={(e) => setTrueScale(e.target.checked)} />
                <span>{t('inspect.trueScale')}</span>
              </label>
              <span className="hs-col-scale-note">{t(trueScale ? 'inspect.scaleNoteTrue' : 'inspect.scaleNote')}</span>
            </div>
          </figure>

          {detailsOpen ? (
            <div className="hs-inspector-details">
              <dl className="hs-inspector-kv hs-inspector-kv-compact">
                {vm.detailRows.map((row) => (
                  <div key={row.id} className="hs-inspector-kv-row" title={row.title}>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
              <div className="hs-inspector-ks-head">{t('inspect.detail.ksLabel')}</div>
              <div className="hs-inspector-ks-list">
                {vm.layers.map((layer) => (
                  <div key={layer.index} className="hs-inspector-ks-row">
                    <span>{layer.index + 1}. {layer.materialName}</span>
                    <span>{layer.ksLabel}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="hs-inspector-foot">
            <button
              type="button"
              className={`hs-btn hs-btn-compact ${areaSelectMode ? 'hs-btn-active' : ''}`}
              title={t('inspect.selectAreaHint')}
              onClick={onToggleAreaSelect}
            >
              {areaSelectMode ? t('inspect.selectAreaActive') : t('inspect.selectArea')}
            </button>
            <button
              type="button"
              className={`hs-btn hs-btn-compact hs-btn-ghost ${detailsOpen ? 'hs-btn-active' : ''}`}
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <span>{t('inspect.details')}</span>
              <ChevronIcon size={12} open={detailsOpen} />
            </button>
          </div>
        </div>
      )}
    </aside>
  );
});
