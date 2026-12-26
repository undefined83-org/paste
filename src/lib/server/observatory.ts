// Optional browser telemetry configuration (Observatory).
// Both vars default to empty so self-hosted instances send zero telemetry.

export interface ObservatoryConfig {
  /** OBSERVATORY_ENDPOINT: HTTPS batch collector endpoint; empty disables telemetry. */
  endpoint: string;
  /** OBSERVATORY_APP_KEY: public browser collector app key; empty disables telemetry. */
  appKey: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function parseObservatoryConfig(env: Env): ObservatoryConfig {
  return {
    endpoint: (env.OBSERVATORY_ENDPOINT ?? '').trim(),
    appKey: (env.OBSERVATORY_APP_KEY ?? '').trim(),
  };
}

export function validateObservatory(c: { observatory: ObservatoryConfig }): void {
  const { endpoint, appKey } = c.observatory;
  if (!endpoint && !appKey) return;
  if (!endpoint || !appKey) {
    throw new Error('OBSERVATORY_ENDPOINT and OBSERVATORY_APP_KEY must both be set, or neither');
  }
  const u = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (u?.protocol !== 'https:') throw new Error('OBSERVATORY_ENDPOINT must be an https URL');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Returns the deferred collector script tag, or empty string when telemetry is off. */
export function renderObservatoryScriptTag(cfg: ObservatoryConfig): string {
  if (!cfg.endpoint || !cfg.appKey) return '';
  const key = escapeAttr(cfg.appKey);
  const endpoint = escapeAttr(cfg.endpoint);
  return `<script src="/observatory/collector.iife.js" defer data-banner="off" ` +
    `data-app-key="${key}" data-endpoint="${endpoint}"></script>`;
}
