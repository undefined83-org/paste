export const MIN_PAGE_HEIGHT = 176;
export const MAX_PAGE_HEIGHT = 8000;
export function pageHeight(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_PAGE_HEIGHT, Math.max(MIN_PAGE_HEIGHT, Math.ceil(value))) : MIN_PAGE_HEIGHT;
}

/** A payload cannot claim another frame's identity. Sandboxed origins are all opaque. */
export function frameMessage(event: MessageEvent, frameWindow: Window | null): Record<string, unknown> | null {
  if (!frameWindow || event.source !== frameWindow || !event.data || typeof event.data !== 'object' || event.data.pastePage !== 1) return null;
  return event.data;
}
