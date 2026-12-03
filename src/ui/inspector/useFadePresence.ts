import { useEffect, useRef, useState } from 'react';

export interface FadePresence {
  /** Keep the element in the DOM (visible, or still fading out). */
  readonly mounted: boolean;
  /** `true` while the exit animation runs. */
  readonly leaving: boolean;
}

/**
 * Delays unmounting by `exitMs` after `visible` turns false so a CSS exit animation can play.
 * Pure timer bookkeeping: no layout reads, no per-frame work.
 */
export function useFadePresence(visible: boolean, exitMs = 170): FadePresence {
  const [lingering, setLingering] = useState(false);
  const prevVisible = useRef(visible);

  useEffect(() => {
    const wasVisible = prevVisible.current;
    prevVisible.current = visible;
    if (visible) {
      setLingering(false);
      return undefined;
    }
    if (!wasVisible) return undefined;
    setLingering(true);
    const id = setTimeout(() => setLingering(false), exitMs);
    return () => clearTimeout(id);
  }, [visible, exitMs]);

  // `prevVisible` still holds the old value during the first render after hiding, which bridges the
  // single render before the effect flips `lingering` on (no unmount/remount flicker).
  const mounted = visible || lingering || prevVisible.current;
  return { mounted, leaving: !visible && mounted };
}
