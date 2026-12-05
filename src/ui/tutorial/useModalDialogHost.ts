import { useEffect, useState } from 'react';

/**
 * The currently open `<dialog>`, or null. A modal dialog sits in the browser's top layer and makes the
 * rest of the page inert, so the tutorial card must be rendered *inside* it to stay visible and
 * clickable (Session 26, module 6). Tracked with a MutationObserver on the `open` attribute.
 */
export function useModalDialogHost(): HTMLDialogElement | null {
  const [host, setHost] = useState<HTMLDialogElement | null>(null);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const sync = (): void => setHost(document.querySelector<HTMLDialogElement>('dialog[open]'));
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => mo.disconnect();
  }, []);
  return host;
}
