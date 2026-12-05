import { TUTORIAL_ANCHOR_LOCATIONS, type TutorialAnchorId } from './tutorialTypes';

export interface TutorialRectBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

const CARD_WIDTH = 336;
// Real cards measure ~170–210 px (two-sentence text + progress + buttons); 224 keeps them fully on screen.
const CARD_HEIGHT_EST = 224;
const MARGIN = 14;

export function readTutorialAnchorRect(
  anchor: TutorialAnchorId,
): { readonly rect: TutorialRectBox | null; readonly el: HTMLElement | null } {
  if (typeof document === 'undefined') return { rect: null, el: null };
  const el = document.querySelector<HTMLElement>(`[data-tutorial-id="${anchor}"]`);
  if (!el) return { rect: null, el: null };
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return { rect: null, el };
  return { rect: { left: r.left, top: r.top, width: r.width, height: r.height }, el };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** Computes a non-overlapping viewport position for the floating tutorial guide card. */
export function computeTutorialCardPosition(
  anchor: TutorialAnchorId,
  rect: TutorialRectBox | null,
  vw: number,
  vh: number,
  /** Bounding box of an open modal dialog: the card then sits beside it, never on top of its controls. */
  dialog: TutorialRectBox | null = null,
): { readonly left: number; readonly top: number } {
  const cardW = Math.min(CARD_WIDTH, vw - MARGIN * 2);
  const maxLeft = Math.max(MARGIN, vw - cardW - MARGIN);
  const maxTop = Math.max(60, vh - CARD_HEIGHT_EST - MARGIN);

  if (!rect || anchor === 'scene' || anchor === 'camera') {
    return { left: maxLeft, top: maxTop };
  }

  const loc = TUTORIAL_ANCHOR_LOCATIONS[anchor];
  if (dialog && dialog.width > 0) {
    // Dialog steps carry longer texts (up to ~250 px card height): keep the whole card on screen.
    const top = clamp(rect.top - 8, MARGIN, Math.max(MARGIN, vh - 250 - MARGIN));
    // 1366 px wide screens leave ~363 px beside the 640 px dialog: an 8 px gap + 6 px edge fits the 336 px card.
    const GAP = 8;
    if (vw - (dialog.left + dialog.width) >= cardW + GAP + 6) return { left: dialog.left + dialog.width + GAP, top };
    if (dialog.left >= cardW + GAP + 6) return { left: dialog.left - cardW - GAP, top };
  }
  if (loc.region === 'sidebar') {
    const rightSpace = vw - (rect.left + rect.width);
    if (rightSpace >= cardW + MARGIN * 2) {
      return {
        left: clamp(rect.left + rect.width + MARGIN, MARGIN, maxLeft),
        top: clamp(rect.top - 8, 60, maxTop),
      };
    }
    const belowTop = rect.top + rect.height + MARGIN;
    return {
      left: clamp(rect.left, MARGIN, maxLeft),
      top: belowTop <= maxTop ? belowTop : clamp(rect.top - CARD_HEIGHT_EST - MARGIN, 60, maxTop),
    };
  }

  if (loc.region === 'topbar') {
    const idealLeft = rect.left + rect.width / 2 - cardW / 2;
    return {
      left: clamp(idealLeft, MARGIN, maxLeft),
      top: clamp(rect.top + rect.height + 12, 60, maxTop),
    };
  }

  if (anchor === 'hydrograph') {
    if (vw - (rect.left + rect.width) >= cardW + MARGIN * 2) {
      return {
        left: clamp(rect.left + rect.width + MARGIN, MARGIN, maxLeft),
        top: clamp(rect.top + rect.height - CARD_HEIGHT_EST, 60, maxTop),
      };
    }
    return {
      left: clamp(rect.left, MARGIN, maxLeft),
      top: clamp(rect.top - CARD_HEIGHT_EST - MARGIN, 60, maxTop),
    };
  }

  const belowTop = rect.top + rect.height + 12;
  return {
    left: clamp(rect.left, MARGIN, maxLeft),
    top: belowTop <= maxTop ? belowTop : clamp(rect.top - CARD_HEIGHT_EST - 12, 60, maxTop),
  };
}
