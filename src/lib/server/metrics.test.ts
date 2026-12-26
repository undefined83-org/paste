import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config';
import {
  currentProcessCounters,
  PROMETHEUS_CONTENT_TYPE,
  recordHttpRequest,
  renderMetrics,
  resetMetricsCounters,
  startMetricsServer,
  type MetricsServerHandle,
} from './metrics';
import { maybeRedactUpload } from './secret-redaction';
import { Store } from './storage';
import { KIND_TEXT, KIND_FILE } from './storage/types';

describe('Paste Prometheus /metrics', () => {
  const handles: MetricsServerHandle[] = [];
  const dirs: string[] = [];

  beforeEach(() => {
    resetMetricsCounters();
  });

  afterEach(async () => {
    await Promise.all(handles.splice(0).map((h) => h.close()));
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('parses and validates METRICS_PORT in loadConfig', () => {
    const base = { SESSION_SECRET: 'x'.repeat(32) };
    expect(loadConfig(base).metricsPort).toBeUndefined();
    expect(loadConfig({ ...base, METRICS_PORT: '9464' }).metricsPort).toBe(9464);
    expect(() => loadConfig({ ...base, METRICS_PORT: '0' })).toThrow(/METRICS_PORT/);
    expect(() => loadConfig({ ...base, METRICS_PORT: '70000' })).toThrow(/METRICS_PORT/);
    expect(() => loadConfig({ ...base, METRICS_PORT: 'abc' })).toThrow(/METRICS_PORT/);
  });

  it('renders bounded Prometheus 0.0.4 gauges and counters', () => {
    recordHttpRequest(200);
    recordHttpRequest(201);
    recordHttpRequest(404);
    recordHttpRequest(503);
    maybeRedactUpload(true, Buffer.from('token=glpat-abcdefghijklmnopqrstuvwx'), 'text', 'text/plain', 'a.txt');

    const text = renderMetrics({
      ready: true,
      store: {
        itemsByKind: { text: 3, image: 1, video: 0, file: 2 },
        bytesByStorage: { fs: 1024, s3: 4096 },
        conversionsByStatus: { queued: 1, running: 0, done: 4, failed: 1, cancelled: 0 },
      },
      ...currentProcessCounters(),
    });

    expect(text).toContain('# TYPE paste_up gauge\npaste_up 1');
    expect(text).toContain('paste_items{kind="text"} 3');
    expect(text).toContain('paste_items{kind="video"} 0');
    expect(text).toContain('paste_storage_bytes{storage="fs"} 1024');
    expect(text).toContain('paste_storage_bytes{storage="s3"} 4096');
    expect(text).toContain('paste_conversions{status="queued"} 1');
    expect(text).toContain('paste_conversions{status="done"} 4');
    expect(text).toContain('paste_http_requests_total{status_class="2xx"} 2');
    expect(text).toContain('paste_http_requests_total{status_class="4xx"} 1');
    expect(text).toContain('paste_http_requests_total{status_class="5xx"} 1');
    expect(text).toContain('paste_secret_redactions_total 1');
  });

  it('counts active pastes, attachments, and conversions in Store.metricsSnapshot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-metrics-'));
    dirs.push(dir);
    const store = Store.open(dir);
    try {
      const admin = store.ensureLocalAdmin('tester', 'Tester');
      const now = new Date();
      const b1 = store.putBlob('active11', 'hello world');
      store.createPaste({
        id: 'active11',
        ownerId: admin.id,
        ownerName: admin.name,
        kind: KIND_TEXT,
        filename: 'note.txt',
        contentType: 'text/plain',
        size: b1.size,
        blobRef: b1.ref,
        storage: b1.storage,
        visibility: 'private',
        expiresAt: new Date(now.getTime() + 3600_000),
      });
      const b2 = store.putBlob('expired1', Buffer.from('expired-bytes'));
      store.createPaste({
        id: 'expired1',
        ownerId: admin.id,
        ownerName: admin.name,
        kind: KIND_FILE,
        filename: 'expired.bin',
        contentType: 'application/octet-stream',
        size: b2.size,
        blobRef: b2.ref,
        storage: b2.storage,
        visibility: 'private',
        expiresAt: new Date(now.getTime() - 60_000),
      });

      const snap = store.metricsSnapshot();
      expect(snap.itemsByKind).toEqual({ text: 1, image: 0, video: 0, file: 0 });
      expect(snap.bytesByStorage.fs).toBe(11);
      expect(snap.bytesByStorage.s3).toBe(0);
      expect(snap.conversionsByStatus).toEqual({ queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 });
    } finally {
      store.close();
    }
  });

  it('serves GET/HEAD /metrics, rejects other paths/methods, and falls back to paste_up 0 on error', async () => {
    let fail = false;
    const handle = startMetricsServer(
      0,
      () => {
        if (fail) throw new Error('db locked');
        return renderMetrics({ ready: true, ...currentProcessCounters() });
      },
      '127.0.0.1',
    );
    handles.push(handle);
    await new Promise((r) => setTimeout(r, 30));
    const base = `http://127.0.0.1:${handle.port()}`;

    const ok = await fetch(`${base}/metrics`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(await ok.text()).toContain('paste_up 1');

    const head = await fetch(`${base}/metrics`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const notFound = await fetch(`${base}/healthz`);
    expect(notFound.status).toBe(404);

    const badMethod = await fetch(`${base}/metrics`, { method: 'POST' });
    expect(badMethod.status).toBe(405);

    fail = true;
    const fallback = await fetch(`${base}/metrics`);
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toContain('paste_up 0');
  });
});
