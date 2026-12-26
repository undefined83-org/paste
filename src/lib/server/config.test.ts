// Port of internal/config/hostnames_test.go (+ port checks for Load).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, oauthConfigured, parseGoDuration, validateConfig, loadWorkerConfig, readFfprobePath, readLogLevel, workerHeartbeatFile } from './config';

const secret = 's'.repeat(32);

describe('config', () => {
  // THE RETIRED DOMAIN, PINNED. example.org was dropped on 2026-08-09; a
  // stale default sent every visitor to a host that does not exist. The Go
  // test walks Go source for URL literals; here the TS source tree
  // (src/, scripts/) is walked for the same thing. Exclusions as in Go:
  // node_modules/docs/tmp/frontend and this file itself.
  it('TestNoRetiredHostnameInSource', () => {
    const root = path.resolve(__dirname, '..', '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (['.git', 'node_modules', 'docs', 'tmp', 'frontend', '.svelte-kit'].includes(ent.name)) continue;
          walk(p);
          continue;
        }
        if (!/\.(ts|js|svelte)$/.test(ent.name)) continue;
        if (p.endsWith('config.test.ts')) continue;
        for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
          if (!line.includes('example.org')) continue;
          // A .svelte line is markup a reader sees, URL or not (paste#16: the
          // header said "paste .example.org" months after the move).
          if (p.endsWith('.svelte') && !line.trim().startsWith('//')) {
            offenders.push(`${p}: ${line.trim()}`);
            continue;
          }
          if (line.includes('//') && !line.includes('https://')) continue;
          if (line.includes('https://') || line.includes('http://')) offenders.push(`${p}: ${line.trim()}`);
        }
      }
    };
    walk(path.join(root, 'src'));
    walk(path.join(root, 'scripts'));
    expect(offenders, `retired hostname example.org present in source: ${offenders}`).toEqual([]);
  });

  it('TestGitLabURLDefaultIsTheLiveIssuer', () => {
    const cfg = loadConfig({ SESSION_SECRET: secret });
    expect(cfg.gitlabUrl).toBe('https://gitlab.example');
  });

  it('TestGitLabURLIsOverridable', () => {
    const cfg = loadConfig({ SESSION_SECRET: secret, GITLAB_URL: 'https://gitlab.example.test' });
    expect(cfg.gitlabUrl).toBe('https://gitlab.example.test');
  });

  // ---- port checks (not in Go tests) ----
  it('defaults match Go', () => {
    const c = loadConfig({ SESSION_SECRET: secret });
    expect(c).toEqual({
      listen: ':8080',
      publicUrl: 'http://localhost:8080',
      trustProxy: false,
      dataDir: './data',
      maxBody: 400 << 20,
      tokenExpiryDays: 90,
      gitlabUrl: 'https://gitlab.example',
      gitlabSignIn: true,
      gitlabClientId: '',
      gitlabClientSecret: '',
      allowedUsers: [],
      zitadel: { issuer: '', clientId: '', clientSecret: '', users: new Map(), projectId: '', agents: new Map() },
      oidc: {
        issuer: '',
        clientId: '',
        clientSecret: '',
        authorizationEndpoint: '',
        tokenEndpoint: '',
        jwksUri: '',
        scopes: ['openid', 'profile', 'email'],
        allowedUsers: [],
      },
      observatory: { endpoint: '', appKey: '' },
      sessionSecret: secret,
      adminUsername: 'local-admin',
      adminBootstrapToken: '',
      objectStore: 'fs',
      s3: { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '', forcePathStyle: false },
      convertMode: 'inline',
      convertOutputMaxBytes: 2 * 1024 ** 3,
      secretRedactionEnabled: false,
    });
    expect(oauthConfigured(c)).toBe(false);
  });

  it('CONVERT_MODE: inline by default, worker on request, anything else refused (paste#38)', () => {
    expect(loadConfig({ SESSION_SECRET: secret }).convertMode).toBe('inline');
    expect(loadConfig({ SESSION_SECRET: secret, CONVERT_MODE: ' Worker ' }).convertMode).toBe('worker');
    expect(() => loadConfig({ SESSION_SECRET: secret, CONVERT_MODE: 'sidecar' })).toThrow('CONVERT_MODE must be "inline" or "worker", got "sidecar"');
  });

  it('CONVERT_OUTPUT_MAX_BYTES: 2 GiB by default in both modes; a positive byte count, nothing else', () => {
    expect(loadConfig({ SESSION_SECRET: secret }).convertOutputMaxBytes).toBe(2 * 1024 ** 3);
    expect(loadConfig({ SESSION_SECRET: secret, CONVERT_MODE: 'worker' }).convertOutputMaxBytes).toBe(2 * 1024 ** 3);
    expect(loadConfig({ SESSION_SECRET: secret, CONVERT_OUTPUT_MAX_BYTES: '1048576' }).convertOutputMaxBytes).toBe(1048576);
    expect(() => loadConfig({ SESSION_SECRET: secret, CONVERT_OUTPUT_MAX_BYTES: '2G' })).toThrow(/^CONVERT_OUTPUT_MAX_BYTES: /);
    expect(() => loadConfig({ SESSION_SECRET: secret, CONVERT_OUTPUT_MAX_BYTES: '0' })).toThrow('CONVERT_OUTPUT_MAX_BYTES must be a positive number of bytes');
  });

  it('env parsing matches Go', () => {
    const c = loadConfig({
      SESSION_SECRET: secret,
      TRUST_PROXY: 'Yes',
      MAX_BODY_BYTES: '1024',
      DEFAULT_EXPIRY: '1h30m',
      ALLOWED_USERS: ' alice, ,bob ',
      GITLAB_CLIENT_ID: 'id',
      GITLAB_CLIENT_SECRET: 'sec',
      PASTE_ADMIN_USERNAME: 'root',
    });
    expect(c.trustProxy).toBe(true);
    expect(c.maxBody).toBe(1024);
    // DEFAULT_EXPIRY is ignored (paste#11): set or not, nothing reads it.
    expect(c).not.toHaveProperty('defaultExpiry');
    expect(c.allowedUsers).toEqual(['alice', 'bob']);
    expect(c.adminUsername).toBe('root');
    expect(oauthConfigured(c)).toBe(true);
    expect(loadConfig({ SESSION_SECRET: secret, TRUST_PROXY: 'nope' }).trustProxy).toBe(false);
  });

  it('errors match Go', () => {
    expect(() => loadConfig({})).toThrow('SESSION_SECRET required (>= 32 bytes)');
    expect(() => loadConfig({ SESSION_SECRET: 'short' })).toThrow('SESSION_SECRET must be at least 32 bytes');
    expect(() => loadConfig({ SESSION_SECRET: secret, MAX_BODY_BYTES: '1.5' })).toThrow(
      'MAX_BODY_BYTES: strconv.ParseInt: parsing "1.5": invalid syntax',
    );
    expect(() => loadConfig({ SESSION_SECRET: secret, DEFAULT_EXPIRY: '7d' })).not.toThrow();
    expect(loadConfig({}, { validate: false }).sessionSecret).toBe('');
    const c = loadConfig({ SESSION_SECRET: secret });
    expect(() => validateConfig({ ...c, publicUrl: '' })).toThrow('PUBLIC_URL required');
    expect(() => validateConfig({ ...c, dataDir: '' })).toThrow('DATA_DIR required');
    expect(() => validateConfig({ ...c, publicUrl: '://x' })).toThrow(/^PUBLIC_URL: /);
  });

  it('parseGoDuration', () => {
    expect(parseGoDuration('0')).toBe(0);
    expect(parseGoDuration('168h')).toBe(168 * 3600e3);
    expect(parseGoDuration('1.5h')).toBe(5400e3);
    expect(parseGoDuration('-2m')).toBe(-120e3);
    expect(parseGoDuration('300ms')).toBe(300);
    expect(parseGoDuration('.5s')).toBe(500);
    expect(() => parseGoDuration('')).toThrow('time: invalid duration ""');
    expect(() => parseGoDuration('5')).toThrow('time: missing unit in duration "5"');
    expect(() => parseGoDuration('.h')).toThrow();
  });

  // ---- object store (paste#21) ----
  describe('object store settings', () => {
    const S3 = {
      SESSION_SECRET: secret, OBJECT_STORE: 's3', S3_ENDPOINT: 'https://fsn1.your-objectstorage.com', S3_REGION: 'fsn1',
      S3_BUCKET: 'paste', S3_ACCESS_KEY_ID: 'AKIDEXAMPLE', S3_SECRET_ACCESS_KEY: 'very-secret-value',
    };

    it('defaults to the data directory, so nothing else is needed', () => {
      expect(loadConfig({ SESSION_SECRET: secret }).objectStore).toBe('fs');
    });

    it('reads a complete s3 configuration', () => {
      const c = loadConfig({ ...S3, S3_FORCE_PATH_STYLE: 'true' });
      expect(c.objectStore).toBe('s3');
      expect(c.s3).toEqual({
        endpoint: 'https://fsn1.your-objectstorage.com', region: 'fsn1', bucket: 'paste',
        accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'very-secret-value', forcePathStyle: true,
      });
    });

    it('refuses to start with OBJECT_STORE=s3 and missing settings, naming them and no value', () => {
      for (const missing of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
        const env: Record<string, string> = { ...S3 };
        delete env[missing];
        let msg = '';
        try {
          loadConfig(env);
        } catch (e) {
          msg = (e as Error).message;
        }
        expect(msg, missing).toBe(`OBJECT_STORE=s3 requires ${missing}`);
      }
      const all = (() => {
        try {
          loadConfig({ SESSION_SECRET: secret, OBJECT_STORE: 's3' });
        } catch (e) {
          return (e as Error).message;
        }
      })();
      expect(all).toBe('OBJECT_STORE=s3 requires S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY');
    });

    it('rejects an unknown backend and a non-URL endpoint without echoing secrets', () => {
      expect(() => loadConfig({ ...S3, OBJECT_STORE: 'gcs' })).toThrow('OBJECT_STORE must be "fs" or "s3", got "gcs"');
      let msg = '';
      try {
        loadConfig({ ...S3, S3_ENDPOINT: 'fsn1.your-objectstorage.com' });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toBe('S3_ENDPOINT must be an http(s) URL');
      expect(msg).not.toContain('very-secret-value');
    });

    it('reads secrets from *_FILE, and refuses both forms at once', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-cfg-'));
      try {
        fs.writeFileSync(path.join(dir, 'id'), 'AKIDFROMFILE\n');
        fs.writeFileSync(path.join(dir, 'secret'), 'secret-from-file\n');
        const env: Record<string, string> = { ...S3, S3_ACCESS_KEY_ID_FILE: path.join(dir, 'id'), S3_SECRET_ACCESS_KEY_FILE: path.join(dir, 'secret') };
        delete env.S3_ACCESS_KEY_ID;
        delete env.S3_SECRET_ACCESS_KEY;
        const c = loadConfig(env);
        expect([c.s3.accessKeyId, c.s3.secretAccessKey]).toEqual(['AKIDFROMFILE', 'secret-from-file']);
        expect(() => loadConfig({ ...S3, S3_SECRET_ACCESS_KEY_FILE: path.join(dir, 'secret') })).toThrow(
          'set S3_SECRET_ACCESS_KEY or S3_SECRET_ACCESS_KEY_FILE, not both',
        );
        expect(() => loadConfig({ ...env, S3_SECRET_ACCESS_KEY_FILE: path.join(dir, 'nope') })).toThrow(
          /^S3_SECRET_ACCESS_KEY_FILE: cannot read .* \(ENOENT\)$/,
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('process helper readers', () => {
    it('reads LOG_LEVEL, FFPROBE_PATH, and WORKER_HEARTBEAT_FILE with defaults', () => {
      expect(readLogLevel({})).toBe('');
      expect(readLogLevel({ LOG_LEVEL: '  debug  ' })).toBe('debug');
      expect(readFfprobePath({})).toBe('ffprobe');
      expect(readFfprobePath({ FFPROBE_PATH: '/opt/bin/ffprobe' })).toBe('/opt/bin/ffprobe');
      expect(workerHeartbeatFile({})).toBe(path.join(os.tmpdir(), 'paste-worker.alive'));
      expect(workerHeartbeatFile({ WORKER_HEARTBEAT_FILE: '/tmp/custom.alive' })).toBe('/tmp/custom.alive');
    });

    it('loads and validates worker config from env', () => {
      const def = loadWorkerConfig({ DATA_DIR: '/var/lib/paste' });
      expect(def.config.dataDir).toBe('/var/lib/paste');
      expect(def.heartbeatMs).toBe(10_000);
      expect(def.heartbeatFile).toBe(path.join(os.tmpdir(), 'paste-worker.alive'));
      expect(def.purgeOff).toBe(false);

      const custom = loadWorkerConfig({
        DATA_DIR: '/var/lib/paste',
        WORKER_HEARTBEAT_MS: '5000',
        WORKER_HEARTBEAT_FILE: '/tmp/hb',
        PASTE_PURGE: 'off',
      });
      expect(custom.heartbeatMs).toBe(5000);
      expect(custom.heartbeatFile).toBe('/tmp/hb');
      expect(custom.purgeOff).toBe(true);

      expect(loadWorkerConfig({ DATA_DIR: '/var/lib/paste', WORKER_HEARTBEAT_MS: 'bad' }, { heartbeatMs: 250 }).heartbeatMs).toBe(250);
      expect(() => loadWorkerConfig({ DATA_DIR: '/var/lib/paste', WORKER_HEARTBEAT_MS: '0' })).toThrow('WORKER_HEARTBEAT_MS');
      expect(() => loadWorkerConfig({ DATA_DIR: '/var/lib/paste', WORKER_HEARTBEAT_MS: '1.5' })).toThrow('WORKER_HEARTBEAT_MS');
    });
  });
});
