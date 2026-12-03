import { useMemo, useState } from 'react';
import { type ColumnProfileSnapshot } from '../../core/inspect/columnTypes';
import { type Locale, type Translator } from '../../i18n/i18n';
import { ChevronIcon } from '../icons';
import { ColumnStackSvg } from './ColumnStackSvg';
import { buildColumnViewModel } from './columnViewModel';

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
 * Right-anchored floating Swiss-cartography Soil Column Inspector card (<= 272 px wide, collapsible).
 * Displays 4 plain-language core metrics + proportional vertical soil column SVG + expandable Details.
 */
export function ColumnInspector(props: ColumnInspectorProps) {
  const { locale, t, snapshot, hasSelection, dxM, areaSelectMode, onToggleAreaSelect, onClose } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const vm = useMemo(
    () => (snapshot ? buildColumnViewModel(snapshot, dxM, locale, t) : null),
    [snapshot, dxM, locale, t],
  );

  if (!hasSelection && !areaSelectMode) return null;

  return (
    <aside
      className={`hs-float-card hs-inspector-card ${collapsed ? 'is-collapsed' : ''}`}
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
          <button
            type="button"
            className="hs-btn hs-btn-icon hs-btn-ghost"
            aria-label={t('inspect.close')}
            title={t('inspect.close')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      {collapsed ? null : !vm ? (
        <p className="hs-inspector-hint">
          {areaSelectMode ? t('inspect.selectAreaHint') : t('inspect.loading')}
        </p>
      ) : (
        <div className="hs-inspector-body">
          <dl className="hs-inspector-kv">
            {vm.summaryRows.map((row) => (
              <div key={row.id} className="hs-inspector-kv-row" title={row.title}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>

          <ColumnStackSvg t={t} viewModel={vm} />

          {detailsOpen ? (
            <div className="hs-inspector-details">
              <dl className="hs-inspector-kv hs-inspector-kv-compact">
                {vm.detailRows.map((row) => (
                  <div key={row.id} className="hs-inspector-kv-row">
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
}
