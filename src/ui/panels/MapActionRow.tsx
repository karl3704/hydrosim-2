import { type ReactNode } from 'react';

export interface MapActionRowProps {
  readonly findId: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly hint: string;
  readonly disabled?: boolean;
  /** Optional tutorial anchor (see `TUTORIAL_ANCHOR_IDS`). */
  readonly tutorialId?: string;
  /** Shown instead of the hint while disabled: what is missing and what to do. */
  readonly disabledReason?: string;
  readonly onClick: () => void;
}

/** One calm menu row of the Map home: icon, bold plain-language title, one-line hint. */
export function MapActionRow(props: MapActionRowProps) {
  const { findId, icon, label, hint, disabled = false, onClick, tutorialId, disabledReason } = props;
  const why = disabled && disabledReason ? disabledReason : null;
  return (
    <button type="button" className="hs-map-action" data-find={findId} data-tutorial-id={tutorialId} disabled={disabled} title={why ?? undefined} onClick={onClick}>
      <span className="hs-map-action-icon" aria-hidden="true">{icon}</span>
      <span className="hs-map-action-text">
        <span className="hs-map-action-label">{label}</span>
        <span className={`hs-map-action-hint ${why ? 'is-why' : ''}`}>{why ?? hint}</span>
      </span>
    </button>
  );
}

const ICON_PROPS = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 } as const;

export const MapActionIcons = {
  newMap: (
    <svg {...ICON_PROPS}><path d="M2.5 12.5 6 7l3 3.2 2-2.7 2.5 5Z" /><path d="M8 1.8v3.4M6.3 3.5h3.4" /></svg>
  ),
  online: (
    <svg {...ICON_PROPS}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M1.8 8h12.4M8 1.8c1.9 1.7 2.8 3.8 2.8 6.2S9.9 12.5 8 14.2C6.1 12.5 5.2 10.4 5.2 8S6.1 3.5 8 1.8Z" />
    </svg>
  ),
  open: (
    <svg {...ICON_PROPS}><path d="M2 4.5h4l1.3 1.5H14v6.5H2Z" /></svg>
  ),
  catchment: (
    <svg {...ICON_PROPS}>
      <path d="M8 1.8 13.6 6.4 11.8 13 4.2 13 2.4 6.4Z" />
      <path d="M8 13V9.2M8 9.2 5.4 6.2M8 9.2l2.9-2.6" />
    </svg>
  ),
  save: (
    <svg {...ICON_PROPS}><path d="M3 2.5h8l2 2v9H3Z" /><path d="M5.5 2.5v3.5h4V2.5M5.5 13.5V9.5h5v4" /></svg>
  ),
} as const;
