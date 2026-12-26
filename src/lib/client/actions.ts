// Small DOM behaviours shared by several pages (Go: static/app.js).
// Svelte actions so the markup keeps the same data-* attributes and the
// behaviour binds on mount, like app.js did on DOMContentLoaded.
import type { Action } from 'svelte/action';

/**
 * Copy-to-clipboard for [data-copy-link] / [data-copy-from]. Value comes
 * from data-copy-value, else the text of the data-copy-from target, else
 * the current page URL. Afterwards the last <span> label flips to
 * "Copied" for 1.2 s, or (no text label) the button gets .copied.
 */
export const copyButton: Action<HTMLElement> = (btn) => {
  const onClick = (e: Event) => {
    e.preventDefault();
    let value = btn.dataset.copyValue || '';
    if (!value && btn.dataset.copyFrom) {
      const src = document.querySelector<HTMLElement & { value?: string }>(btn.dataset.copyFrom);
      if (src) value = (src.textContent || src.value || '').trim();
    }
    if (!value) value = location.origin + location.pathname;
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(value).then(() => {
      const labels = btn.querySelectorAll('span');
      const label = labels[labels.length - 1];
      if (label && label.textContent && !label.querySelector('svg')) {
        const orig = label.textContent;
        label.textContent = 'Copied';
        setTimeout(() => {
          label.textContent = orig;
        }, 1200);
      } else {
        btn.classList.add('copied');
        setTimeout(() => btn.classList.remove('copied'), 1200);
      }
    });
  };
  btn.addEventListener('click', onClick);
  return { destroy: () => btn.removeEventListener('click', onClick) };
};

/** Native <dialog>.showModal(), guarded like app.js openDialog. */
export function openDialog(dlg: HTMLDialogElement | null | undefined) {
  if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
}

/**
 * [data-dialog-close] inside a <dialog>: close the containing dialog.
 * Applied once to the dialog; handles clicks on any close control in it.
 */
export const dialogCloser: Action<HTMLDialogElement> = (dlg) => {
  const onClick = (e: MouseEvent) => {
    const btn = (e.target as Element | null)?.closest('[data-dialog-close]');
    if (!btn || !dlg.contains(btn)) return;
    e.preventDefault();
    if (typeof dlg.close === 'function') dlg.close();
  };
  dlg.addEventListener('click', onClick);
  return { destroy: () => dlg.removeEventListener('click', onClick) };
};

/** localStorage access that never throws (private mode, blocked storage). */
export function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function lsSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

/**
 * Rail collapse/expand on a `.shell` (app.js "Rail collapse / expand").
 * Restores the per-rail saved state (paste-rail-<rail id>), keeps the
 * toggle's aria-expanded/title in sync, enables transitions one frame
 * later (.ready) and drops the head's pre-paint stylesheet class.
 */
export const railShell: Action<HTMLElement> = (shell) => {
  const railID = shell.querySelector('.rail')?.id;
  const key = railID ? 'paste-rail-' + railID : null;
  const sync = () => {
    const collapsed = shell.classList.contains('rail-collapsed');
    shell.querySelectorAll('.rail-toggle-btn').forEach((btn) => {
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      btn.setAttribute('title', collapsed ? 'Expand panel' : 'Collapse panel');
    });
  };
  if (key) {
    const saved = lsGet(key);
    if (saved === 'open') shell.classList.remove('rail-collapsed');
    else if (saved === 'collapsed') shell.classList.add('rail-collapsed');
  }
  sync();
  const raf = requestAnimationFrame(() => {
    shell.classList.add('ready');
    document.documentElement.classList.remove('rail-prepaint');
  });
  const onClick = (e: MouseEvent) => {
    const btn = (e.target as Element | null)?.closest('[data-rail-toggle]');
    if (!btn || !shell.contains(btn)) return;
    e.preventDefault();
    shell.classList.toggle('rail-collapsed');
    sync();
    if (key) lsSet(key, shell.classList.contains('rail-collapsed') ? 'collapsed' : 'open');
  };
  shell.addEventListener('click', onClick);
  return {
    destroy() {
      cancelAnimationFrame(raf);
      shell.removeEventListener('click', onClick);
    },
  };
};
