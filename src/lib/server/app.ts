// Process-wide singletons (Go: the wiring in cmd/server/main.go).
// Tests call initApp() with their own config before touching routes.
import { loadConfig, validateConfig, type Config } from './config';
import { objectStoreFor } from './objectstore';
import { probeVideo } from './media';
import { Converter, publishedByWorker } from './convert';
import type { Probe } from './storage/store';
import { Store, type ObjectStore } from './storage';
import { SessionStore } from './auth/session';
import { log } from './logging';
import { OAuth } from './auth/oauth';
import { GenericOidc } from './auth/generic-oidc';
import { Zitadel } from './auth/zitadel';
import { ZitadelAgents } from './auth/zitadel-agents';

export interface App {
  config: Config;
  store: Store;
  sessions: SessionStore;
  oauth: OAuth | null;
  /** Sign-in through Zitadel, beside GitLab; null when it is not configured. */
  zitadel: Zitadel | null;
  /** Generic OpenID Connect sign-in for self-hosters; null when not configured. */
  oidc: GenericOidc | null;
  /** Short browser sessions for agents' own Zitadel users; null when none is listed. */
  zitadelAgents: ZitadelAgents | null;
  /**
   * The conversion queue (paste#9, paste#37). Under CONVERT_MODE=worker (paste#38) it only
   * queues, cancels and reports: the paste-worker container runs the jobs.
   */
  converter: Converter;
}

let current: App | null = null;

/**
 * `opts.objects` replaces the object store the config would build (tests
 * pass an in-memory one); new uploads then go to it unless
 * `opts.writeToObjects` is false. Otherwise OBJECT_STORE decides.
 */
export function initApp(
  overrides: Partial<Config> = {},
  opts: { objects?: ObjectStore | null; writeToObjects?: boolean; probe?: Probe | null } = {},
): App {
  current?.store.close();
  // Validate after overrides so tests can supply sessionSecret/dataDir themselves.
  const config = { ...loadConfig(process.env, { validate: false }), ...overrides };
  validateConfig(config);
  const store = Store.open(config.dataDir, {
    objects: opts.objects !== undefined ? opts.objects : objectStoreFor(config),
    writeToObjects: opts.writeToObjects ?? (opts.objects !== undefined ? opts.objects !== null : config.objectStore === 's3'),
    log,
    // What is inside each uploaded video (paste#9); null without ffprobe, never failing an upload.
    probe: opts.probe !== undefined ? opts.probe : probeVideo,
  });
  const sessions = new SessionStore(store, config.sessionSecret, config.publicUrl.startsWith('https://'));
  const oauth = config.gitlabClientId && config.gitlabClientSecret
    ? new OAuth({ config, store, sessions })
    : null;
  const zitadel = config.zitadel.issuer ? new Zitadel({ config, store, sessions }) : null;
  const oidc = config.oidc.issuer ? new GenericOidc({ config, store, sessions }) : null;
  const zitadelAgents = config.zitadel.agents.size > 0 ? new ZitadelAgents({ config, store, sessions }) : null;
  current = { config, store, sessions, oauth, zitadel, oidc, zitadelAgents, converter: converterFor(config, store) };
  return current;
}

/** Inline: this process runs ffmpeg. Worker: it never does, and asks the worker's row instead. */
function converterFor(config: Config, store: Store): Converter {
  if (config.convertMode !== 'worker') return new Converter(store, log, undefined, { maxOutputBytes: config.convertOutputMaxBytes });
  const w = publishedByWorker(store);
  return new Converter(store, log, w.budget, { runJobs: false, formats: w.formats, unavailable: w.unavailable });
}


export function app(): App {
  return current ?? initApp();
}
