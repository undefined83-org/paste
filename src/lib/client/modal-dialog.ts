// A modal <dialog> driven by a boolean (the convert pages' "From a paste" sheet, paste#42).
// Its own module, not actions.ts: that one is in the chunk every page loads.
import type { Action } from 'svelte/action';
import { openDialog } from './actions';

/**
 * A <dialog> opened and closed from state: showModal() while `open` (focus stays inside, the
 * page behind is inert), close() when it turns false. However it closes (Escape, a close
 * control, the backdrop, the state), focus goes back to what had it before it opened, and
 * `onclose` tells the owner when the dialog closed itself.
 */
export const modalDialog: Action<HTMLDialogElement, { open: boolean; onclose: () => void }> = (dlg, initial) => {
  let p = initial;
  let opener: HTMLElement | null = null;
  const sync = () => {
    if (p.open && !dlg.open) {
      const a = document.activeElement;
      opener = a && a !== document.body ? (a as HTMLElement) : null;
      openDialog(dlg);
    } else if (!p.open && dlg.open) dlg.close();
  };
  const onClose = () => {
    const o = opener;
    opener = null;
    if (o && o.isConnected) o.focus();
    if (p.open) p.onclose();
  };
  // A click on the backdrop lands on the dialog itself, outside its box.
  const onClick = (e: MouseEvent) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
  };
  dlg.addEventListener('close', onClose);
  dlg.addEventListener('click', onClick);
  sync();
  return {
    update(n) {
      p = n;
      sync();
    },
    destroy() {
      dlg.removeEventListener('close', onClose);
      dlg.removeEventListener('click', onClick);
    },
  };
};
