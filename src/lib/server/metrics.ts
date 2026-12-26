// Private Prometheus 0.0.4 metrics exposition on METRICS_PORT (upstream-tracker#40).
// Never served on the public HTTP listener; all label sets have fixed cardinality.
import http from 'node:http';
import { log } from './logging';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const PASTE_KINDS = ['text', 'image', 'video', 'file'] as const;
export const STORAGE_BACKENDS = ['fs', 's3'] as const;
export const CONVERSION_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx'] as const;

export type PasteKindLabel = (typeof PASTE_KINDS)[number];
export type StorageBackendLabel = (typeof STORAGE_BACKENDS)[number];
export type ConversionStatusLabel = (typeof CONVERSION_STATUSES)[number];
export type StatusClassLabel = (typeof STATUS_CLASSES)[number];

export interface StoreMetricsSnapshot {
  itemsByKind: Record<PasteKindLabel, number>;
  bytesByStorage: Record<StorageBackendLabel, number>;
  conversionsByStatus: Record<ConversionStatusLabel, number>;
}

export interface MetricsSnapshot {
  ready: boolean;
  store?: StoreMetricsSnapshot;
  httpRequests: Record<StatusClassLabel, number>;
  secretRedactionsTotal: number;
}

export interface MetricsServerHandle {
  port(): number;
  close(): Promise<void>;
}

const httpCounters: Record<StatusClassLabel, number> = {
  '2xx': 0,
  '3xx': 0,
  '4xx': 0,
  '5xx': 0,
};
let secretRedactionsTotal = 0;

export function recordHttpRequest(status: number): void {
  if (status >= 200 && status < 300) httpCounters['2xx'] += 1;
  else if (status >= 300 && status < 400) httpCounters['3xx'] += 1;
  else if (status >= 400 && status < 500) httpCounters['4xx'] += 1;
  else if (status >= 500 && status < 600) httpCounters['5xx'] += 1;
}

export function recordSecretRedactions(count: number): void {
  if (Number.isFinite(count) && count > 0) {
    secretRedactionsTotal += Math.trunc(count);
  }
}

export function currentProcessCounters(): {
  httpRequests: Record<StatusClassLabel, number>;
  secretRedactionsTotal: number;
} {
  return {
    httpRequests: { ...httpCounters },
    secretRedactionsTotal,
  };
}

export function resetMetricsCounters(): void {
  httpCounters['2xx'] = 0;
  httpCounters['3xx'] = 0;
  httpCounters['4xx'] = 0;
  httpCounters['5xx'] = 0;
  secretRedactionsTotal = 0;
}

const FALLBACK_METRICS = [
  '# HELP paste_up 1 when Paste storage is ready, 0 otherwise.',
  '# TYPE paste_up gauge',
  'paste_up 0',
  '',
].join('\n');

export function renderMetrics(snapshot: MetricsSnapshot): string {
  const lines: string[] = [
    '# HELP paste_up 1 when Paste storage is ready, 0 otherwise.',
    '# TYPE paste_up gauge',
    `paste_up ${snapshot.ready ? 1 : 0}`,
  ];

  if (snapshot.store) {
    lines.push(
      '# HELP paste_items Active (non-expired) pastes by kind.',
      '# TYPE paste_items gauge',
    );
    for (const kind of PASTE_KINDS) {
      lines.push(`paste_items{kind="${kind}"} ${snapshot.store.itemsByKind[kind]}`);
    }

    lines.push(
      '# HELP paste_storage_bytes Active paste and attachment bytes by storage backend.',
      '# TYPE paste_storage_bytes gauge',
    );
    for (const storage of STORAGE_BACKENDS) {
      lines.push(`paste_storage_bytes{storage="${storage}"} ${snapshot.store.bytesByStorage[storage]}`);
    }

    lines.push(
      '# HELP paste_conversions Conversion jobs by status.',
      '# TYPE paste_conversions gauge',
    );
    for (const status of CONVERSION_STATUSES) {
      lines.push(`paste_conversions{status="${status}"} ${snapshot.store.conversionsByStatus[status]}`);
    }
  }

  lines.push(
    '# HELP paste_http_requests_total HTTP requests served by Paste by status class.',
    '# TYPE paste_http_requests_total counter',
  );
  for (const cls of STATUS_CLASSES) {
    lines.push(`paste_http_requests_total{status_class="${cls}"} ${snapshot.httpRequests[cls]}`);
  }

  lines.push(
    '# HELP paste_secret_redactions_total High-confidence secrets scrubbed before persistence.',
    '# TYPE paste_secret_redactions_total counter',
    `paste_secret_redactions_total ${snapshot.secretRedactionsTotal}`,
    '',
  );

  return lines.join('\n');
}

export function startMetricsServer(
  port: number,
  render: () => string,
  host = '0.0.0.0',
): MetricsServerHandle {
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/metrics') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('not found\n');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('method not allowed\n');
      return;
    }
    let body: string;
    try {
      body = render();
    } catch (err) {
      log.warn({ err }, 'metrics_render_failed');
      body = FALLBACK_METRICS;
    }
    res.writeHead(200, {
      'Content-Type': PROMETHEUS_CONTENT_TYPE,
      'Cache-Control': 'no-store',
      'Content-Length': String(Buffer.byteLength(body)),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  // Strictly above Cilium gateway's 60 s idle timeout (graceful-shutdown).
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.on('error', (err) => {
    log.error({ err, port, host }, 'metrics_server_error');
  });
  server.listen(port, host, () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    log.info({ port: boundPort, host }, 'metrics_listening');
  });
  server.unref();

  return {
    port(): number {
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
