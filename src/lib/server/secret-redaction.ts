// Linear-time (ReDoS-safe) pre-upload secret redaction for Paste (undefined83-org/paste#76).
// Guarded by PASTE_SECRET_REDACTION_ENABLED (default false until the operator's
// 1-day trial is approved; flip back to false for instant rollback).
import { recordSecretRedactions } from './metrics';

export const REDACTED = '[redacted]';

export interface RedactionResult {
  text: string;
  redactionsCount: number;
}

export interface BufferRedactionResult {
  buffer: Buffer;
  redactionsCount: number;
}

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg',
  '.env', '.log', '.csv', '.tsv', '.xml', '.html', '.htm', '.css', '.svg', '.sql', '.sh', '.bash',
  '.zsh', '.ps1', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.go', '.rs',
  '.rb', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.tf', '.tfvars', '.hcl', '.diff',
  '.patch', '.properties', '.dockerfile',
]);

/** True when a paste or attachment payload should be scanned as UTF-8 text (never images/videos/binaries). */
export function isTextPayload(kind: string, contentType: string, filename: string): boolean {
  if (kind === 'text') return true;
  if (kind === 'image' || kind === 'video') return false;
  const ct = contentType.split(';')[0].trim().toLowerCase();
  if (
    ct.startsWith('text/') ||
    ct === 'application/json' ||
    ct === 'application/xml' ||
    ct === 'application/yaml' ||
    ct === 'application/x-yaml' ||
    ct === 'application/toml' ||
    ct === 'application/javascript' ||
    ct === 'application/x-sh' ||
    ct.endsWith('+json') ||
    ct.endsWith('+xml')
  ) {
    return true;
  }
  const base = filename.split('/').pop()?.toLowerCase() ?? '';
  if (base === '.env' || base.startsWith('.env.')) return true;
  const dot = base.lastIndexOf('.');
  return dot >= 0 && TEXT_EXTENSIONS.has(base.slice(dot));
}

// ---- 1. Linear-time PEM private key redaction --------------------------------

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

function redactPemPrivateKeys(text: string): RedactionResult {
  if (!text.includes('PRIVATE KEY-----')) return { text, redactionsCount: 0 };
  let out = '';
  let lastCopied = 0;
  let redactionsCount = 0;
  PEM_BEGIN_RE.lastIndex = 0;
  for (;;) {
    const begin = PEM_BEGIN_RE.exec(text);
    if (!begin) break;
    PEM_END_RE.lastIndex = begin.index + begin[0].length;
    const end = PEM_END_RE.exec(text);
    if (!end) break;
    const endPos = end.index + end[0].length;
    out += text.slice(lastCopied, begin.index) + REDACTED;
    lastCopied = endPos;
    redactionsCount++;
    PEM_BEGIN_RE.lastIndex = endPos;
  }
  return { text: lastCopied === 0 ? text : out + text.slice(lastCopied), redactionsCount };
}

// ---- 2. Prefixed high-confidence tokens (linear + literal fast-checks) -------

const TOKEN_PATTERNS: ReadonlyArray<readonly [string | null, RegExp]> = [
  ['eyJ', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g], // JWT
  ['hv', /\b(?:hvs|hvb|hvr)\.[A-Za-z0-9_-]{10,}\b/g], // OpenBao / Vault
  ['gl', /\bgl(?:pat|dt|ptt|rt|sa|oas|ft|cbt|imt)-[A-Za-z0-9_.-]{10,}\b/g], // GitLab
  ['sk-', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g], // Anthropic, OpenAI
  ['gh', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g], // GitHub classic
  ['github_pat_', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g], // GitHub fine-grained
  ['xox', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g], // Slack
  ['AKIA', /\bAKIA[0-9A-Z]{16}\b/g], // AWS access key
  ['ASIA', /\bASIA[0-9A-Z]{16}\b/g], // AWS STS key
  ['AIza', /\bAIza[0-9A-Za-z_-]{30,}\b/g], // Google API key
];

const BEARER_RE = /\b(Bearer|Basic)(\s+)(?!\[redacted\])([A-Za-z0-9._~+/=-]{8,})/gi;

// ---- 3. Linear-time URL embedded credentials (scheme://user:pass@host) -------

const isSchemeChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 45 || c === 46;
const isAlpha = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c === 32 || (c >= 9 && c <= 13) || (c >= 160 && /\s/.test(s[i]));
};
const isUrlStop = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c === 47 || c === 64 || isSpace(s, i);
};

function redactUrlCredentials(text: string): RedactionResult {
  let idx = text.indexOf('://');
  if (idx === -1) return { text, redactionsCount: 0 };
  const len = text.length;
  let out = '';
  let lastCopied = 0;
  let redactionsCount = 0;

  while (idx !== -1) {
    let schemeStart = idx;
    while (schemeStart > lastCopied && isSchemeChar(text.charCodeAt(schemeStart - 1))) schemeStart--;
    while (schemeStart < idx && !isAlpha(text.charCodeAt(schemeStart))) schemeStart++;
    if (schemeStart < idx) {
      let p = idx + 3;
      const userStart = p;
      while (p < len && text.charCodeAt(p) !== 58 && !isUrlStop(text, p)) p++;
      if (p > userStart && p < len && text.charCodeAt(p) === 58) {
        const passStart = p + 1;
        let q = passStart;
        while (q < len && !isUrlStop(text, q)) q++;
        if (q > passStart && q < len && text.charCodeAt(q) === 64) {
          const pass = text.slice(passStart, q);
          if (pass !== REDACTED && !isPlaceholderValue(pass)) {
            out += text.slice(lastCopied, passStart) + REDACTED;
            lastCopied = q;
            redactionsCount++;
          }
          idx = text.indexOf('://', q + 1);
          continue;
        }
      }
    }
    idx = text.indexOf('://', idx + 3);
  }

  return { text: lastCopied === 0 ? text : out + text.slice(lastCopied), redactionsCount };
}

// ---- 4. Linear-time high-confidence secret key=value / JSON / header pairs ---

const SECRET_PAIR_KEY = /authorization|cookie|token|secret|passw(?:or)?d|session|api[-_]?key|credential|private[-_]?key/i;

// Metadata/reference field names that describe or point to secrets rather than holding secret values.
const NON_SECRET_PAIR_KEY_CAMEL = new RegExp(
  [
    '(?:^|[-_.])secretKey$',
    '|(?:Reference|Status|Association|Store|Name|Ref|Namespace|Hash|Fingerprint|Count|Scope|Scopes',
    '|Enabled|Disabled|Acceptance|Provenance|Policy|Summary|Note|Notes|Description|Reason|Audit',
    '|Report|Mode|Strategy|Owner|Author|Date|Timestamp|At|Version)$',
  ].join(''),
);
const NON_SECRET_PAIR_KEY_CI = new RegExp(
  [
    '(?:^|[-_.])secret[-_]?(?:name|ref|store|store[-_]?ref|namespace|path|type|kind|id)$',
    '|[-_](?:reference|ref|status|association|store|namespace|hash|fingerprint|count|ttl|expiry',
    '|scope|scopes|enabled|disabled|type|kind|acceptance|provenance|policy|summary|note|notes',
    '|description|reason|audit|report|mode|strategy|owner|author|date|timestamp|at|version)$',
  ].join(''),
  'i',
);
const PLURAL_DESCRIPTIVE_KEY_RE = /(?:^|[-_.])(?:secrets|credentials|tokens)$/i;

const NON_SECRET_VALUES = new Set([
  'null', 'undefined', 'true', 'false', 'none', 'nil', 'nan',
  'string', 'number', 'boolean', 'object', 'any', 'unknown', 'void', 'never', 'int', 'integer', 'bool',
  'redacted', '[redacted]', '<redacted>', 'changeme', 'placeholder', 'example', 'todo', 'tbd', 'empty',
]);

// Plain single English/metadata words (<= 12 ASCII letters, no digits/symbols), SCREAMING_SNAKE env/key
// names (e.g. HCLOUD_TOKEN, S3_REGION), resource references (e.g. gitlab:pat/349), and K8s store/secret
// resource names (e.g. cloud-prices-gitlab-store) are metadata identifiers rather than raw secrets.
const PLAIN_WORD_RE = /^[A-Za-z]{4,12}$/;
const ENV_KEY_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const RESOURCE_REF_RE = /^[a-z][a-z0-9-]{1,31}:[a-z][a-z0-9._-]{0,31}\/[A-Za-z0-9._-]{1,64}$/;
const K8S_STORE_NAME_RE = /^[a-z][a-z0-9-]*-(?:store|secret|secrets)$/;
const REDACTED_AUTH_SCHEME_RE = /^(?:bearer|basic)\s+\[redacted\]$/i;

const PROCESS_ENV_PREFIX = ['process', 'env', ''].join('.');

function isPlaceholderValue(val: string): boolean {
  const lower = val.toLowerCase();
  if (NON_SECRET_VALUES.has(lower)) return true;
  if (val.startsWith('$') || val.startsWith(PROCESS_ENV_PREFIX) || val.startsWith('env.')) return true;
  if ((val.startsWith('<') && val.endsWith('>')) || (val.startsWith('{{') && val.endsWith('}}'))) return true;
  if (/^[*xX.]{3,}$/.test(val)) return true;
  return false;
}

function isNonSecretPairValue(val: string): boolean {
  return (
    isPlaceholderValue(val) ||
    PLAIN_WORD_RE.test(val) ||
    ENV_KEY_NAME_RE.test(val) ||
    RESOURCE_REF_RE.test(val) ||
    K8S_STORE_NAME_RE.test(val)
  );
}

function isNonSecretPairKey(key: string): boolean {
  return NON_SECRET_PAIR_KEY_CAMEL.test(key) || NON_SECRET_PAIR_KEY_CI.test(key);
}

const isNameChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 45;
const isValueStop = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c === 34 || c === 39 || c === 38 || c === 59 || c === 44 || c === 125 || c === 41 || c === 93 || isSpace(s, i);
};

function findQuotedEnd(text: string, start: number, quoteChar: number): number {
  for (let p = start; p < text.length; p++) {
    const ch = text.charCodeAt(p);
    if (ch === 10 || ch === 13) return -1;
    if (ch === 92 && p + 1 < text.length) {
      p++;
      continue;
    }
    if (ch === quoteChar) return p;
  }
  return -1;
}

function redactSecretPairs(text: string): RedactionResult {
  const len = text.length;
  let out = '';
  let lastCopied = 0;
  let scanFrom = 0;
  let redactionsCount = 0;
  const sepRe = /[:=]/g;

  while (scanFrom < len) {
    sepRe.lastIndex = scanFrom;
    const match = sepRe.exec(text);
    if (!match) break;
    const sep = match.index;
    scanFrom = sep + 1;

    // Neither ':' nor '=' is in \s, quotes, or [\w.-], so backward walks never overlap: strictly O(N).
    let keyEnd = sep;
    while (keyEnd > lastCopied && isSpace(text, keyEnd - 1)) keyEnd--;
    if (keyEnd > lastCopied && (text.charCodeAt(keyEnd - 1) === 34 || text.charCodeAt(keyEnd - 1) === 39)) keyEnd--;
    // Skip TypeScript optional property marker `password?: string`.
    if (keyEnd > lastCopied && text.charCodeAt(keyEnd - 1) === 63) keyEnd--;
    let keyStart = keyEnd;
    while (keyStart > lastCopied && isNameChar(text.charCodeAt(keyStart - 1))) keyStart--;
    if (keyEnd - keyStart < 5) continue;
    const key = text.slice(keyStart, keyEnd);
    if (!SECRET_PAIR_KEY.test(key)) continue;

    let valStart = sep + 1;
    while (valStart < len && isSpace(text, valStart)) valStart++;
    const quoteChar = valStart < len && (text.charCodeAt(valStart) === 34 || text.charCodeAt(valStart) === 39)
      ? text.charCodeAt(valStart)
      : 0;
    const quoted = quoteChar !== 0;

    if (isNonSecretPairKey(key)) {
      if (quoted) {
        const end = findQuotedEnd(text, valStart + 1, quoteChar);
        if (end > valStart) scanFrom = end + 1;
      }
      continue;
    }

    if (quoted) valStart++;
    if (valStart >= len) continue;

    let valEnd: number;
    let nextScan: number;
    if (quoted) {
      const end = findQuotedEnd(text, valStart, quoteChar);
      if (end <= valStart) continue;
      valEnd = end;
      nextScan = end + 1;
    } else {
      if (isValueStop(text, valStart)) continue;
      valEnd = valStart + 1;
      while (valEnd < len && !isValueStop(text, valEnd)) valEnd++;
      nextScan = valEnd;
    }

    if (text.startsWith(REDACTED, valStart) && (!quoted || valEnd - valStart === REDACTED.length)) {
      scanFrom = quoted ? nextScan : valStart + REDACTED.length;
      continue;
    }

    const val = text.slice(valStart, valEnd);
    const skipPluralProse = quoted && val.includes(' ') && PLURAL_DESCRIPTIVE_KEY_RE.test(key);
    if (val.length < 4 || isNonSecretPairValue(val) || skipPluralProse) {
      scanFrom = nextScan;
      continue;
    }

    // Avoid double-redacting "Authorization: Bearer [redacted]" already handled by BEARER_RE.
    if (quoted && REDACTED_AUTH_SCHEME_RE.test(val)) {
      scanFrom = nextScan;
      continue;
    }
    const valLower = val.toLowerCase();
    if (!quoted && (valLower === 'bearer' || valLower === 'basic')) {
      let next = valEnd;
      while (next < len && isSpace(text, next)) next++;
      if (text.startsWith(REDACTED, next)) {
        scanFrom = next + REDACTED.length;
        continue;
      }
    }

    // Avoid false positives on unquoted code expressions like `const token = req.headers.get(...)`
    // or `password = config.password` when not wrapped in quotes and containing a function call.
    if (!quoted && (val.includes('(') || /^(?:req|res|ctx|this|self|config|opts|options|params|args|input|body|state|store)\./i.test(val))) {
      continue;
    }

    out += text.slice(lastCopied, valStart) + REDACTED;
    lastCopied = valEnd;
    scanFrom = nextScan;
    redactionsCount++;
  }

  return { text: lastCopied === 0 ? text : out + text.slice(lastCopied), redactionsCount };
}

/**
 * Redacts high-confidence secrets from UTF-8 text in strictly linear O(N) time.
 * Never throws; returns the redacted text and the number of secret values replaced.
 */
export function redactSecrets(input: string): RedactionResult {
  if (!input) return { text: input, redactionsCount: 0 };
  let total = 0;

  const pem = redactPemPrivateKeys(input);
  let out = pem.text;
  total += pem.redactionsCount;

  for (const [needle, pattern] of TOKEN_PATTERNS) {
    if (needle && !out.includes(needle)) continue;
    out = out.replace(pattern, () => {
      total++;
      return REDACTED;
    });
  }

  out = out.replace(BEARER_RE, (_m, scheme: string, ws: string) => {
    total++;
    return `${scheme}${ws}${REDACTED}`;
  });

  const urls = redactUrlCredentials(out);
  out = urls.text;
  total += urls.redactionsCount;

  const pairs = redactSecretPairs(out);
  out = pairs.text;
  total += pairs.redactionsCount;

  return { text: out, redactionsCount: total };
}

/**
 * Redacts secrets from an upload buffer when it represents a text payload without NUL bytes.
 * Binary buffers (images, videos, archives, or buffers containing 0x00) are returned unchanged.
 */
export function redactUploadBuffer(
  buf: Buffer,
  kind: string,
  contentType: string,
  filename: string,
): BufferRedactionResult {
  if (buf.length === 0 || !isTextPayload(kind, contentType, filename)) {
    return { buffer: buf, redactionsCount: 0 };
  }
  if (kind !== 'text' && buf.includes(0)) {
    return { buffer: buf, redactionsCount: 0 };
  }
  const res = redactSecrets(buf.toString('utf8'));
  if (res.redactionsCount === 0) return { buffer: buf, redactionsCount: 0 };
  return { buffer: Buffer.from(res.text, 'utf8'), redactionsCount: res.redactionsCount };
}

/** Convenience wrapper that returns `buf` untouched when redaction is disabled. */
export function maybeRedactUpload(
  enabled: boolean,
  buf: Buffer,
  kind: string,
  contentType: string,
  filename: string,
): BufferRedactionResult {
  if (!enabled) return { buffer: buf, redactionsCount: 0 };
  const res = redactUploadBuffer(buf, kind, contentType, filename);
  if (res.redactionsCount > 0) recordSecretRedactions(res.redactionsCount);
  return res;
}
