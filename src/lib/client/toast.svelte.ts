// Toast stack state (Go: static/app.js "Toast stack"). Rendered by
// Toasts.svelte inside Base; success/info auto-dismiss after 6 s (or
// opts.duration), errors stay until closed and may carry a Retry action.
export type ToastTone = 'success' | 'error' | 'info';
export interface ToastOptions {
  tone?: ToastTone;
  title?: string;
  body?: string;
  action?: string;
  onRetry?: () => void;
  duration?: number;
}
export interface ToastEntry extends ToastOptions {
  key: number;
  tone: ToastTone;
}

let seq = 0;
export const toasts = $state<ToastEntry[]>([]);

export function dismissToast(key: number) {
  const i = toasts.findIndex((t) => t.key === key);
  if (i >= 0) toasts.splice(i, 1);
}

/** window.pasteToast equivalent. Returns the close function. */
export function toast(opts: ToastOptions): () => void {
  const key = ++seq;
  const tone = opts.tone || 'info';
  toasts.push({ ...opts, tone, key });
  const close = () => dismissToast(key);
  if (tone !== 'error') setTimeout(close, opts.duration || 6000);
  return close;
}
