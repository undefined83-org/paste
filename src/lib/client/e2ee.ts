// Zero-knowledge browser-side AES-256-GCM encryption for Paste (paste#40).
// The random 256-bit key lives only in the URL fragment (#k=...) and never
// travels to the server; the server stores only the opaque JSON envelope.

export interface EncryptedPayload {
  filename?: string;
  content: string;
  language?: string;
}

export interface EncryptedEnvelope {
  v: 1;
  alg: 'A256GCM';
  iv: string;
  ct: string;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const clean = str.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(clean) || clean.length % 4 === 1) {
    throw new Error('Invalid base64url encoding');
  }
  const pad = (4 - (clean.length % 4)) % 4;
  const b64 = clean.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat(pad);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new Error('Invalid base64url encoding');
  }
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable (HTTPS or localhost is required)');
  }
  return subtle;
}

/** Extracts the raw base64url key from a URL hash like "#k=abc" or "k=abc". */
export function parseKeyHash(hash: string): string | null {
  const raw = hash.trim().replace(/^#/, '');
  if (!raw) return null;
  for (const part of raw.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 'k' && v !== '') {
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

/** Normalizes user input that may be a full URL, "#k=...", "k=...", or raw base64url key. */
export function extractKeyInput(input: string): string {
  const trimmed = input.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const fromHash = parseKeyHash(trimmed.slice(hashIdx));
    if (fromHash) return fromHash;
  }
  const fromParam = parseKeyHash(trimmed);
  if (fromParam) return fromParam;
  return trimmed;
}

/** Encrypts { filename?, content, language? } with a fresh AES-256-GCM key and 12-byte IV. */
export async function encryptPayload(
  payload: EncryptedPayload,
): Promise<{ envelope: string; keyFragment: string }> {
  const subtle = requireSubtle();
  const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const rawKey = new Uint8Array(await subtle.exportKey('raw', key));
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  globalThis.crypto.getRandomValues(iv);
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const env: EncryptedEnvelope = {
    v: 1,
    alg: 'A256GCM',
    iv: toBase64Url(iv),
    ct: toBase64Url(ct),
  };
  return { envelope: JSON.stringify(env), keyFragment: toBase64Url(rawKey) };
}

/** Decrypts a v1 A256GCM envelope using the raw base64url key fragment. */
export async function decryptPayload(
  envelope: string,
  keyFragment: string,
): Promise<EncryptedPayload> {
  const subtle = requireSubtle();
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope);
  } catch {
    throw new Error('Malformed encrypted paste envelope');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Malformed encrypted paste envelope');
  }
  const env = parsed as Record<string, unknown>;
  if (env.v !== 1 || env.alg !== 'A256GCM' || typeof env.iv !== 'string' || typeof env.ct !== 'string') {
    throw new Error('Unsupported or malformed encrypted paste envelope');
  }
  const keyBytes = fromBase64Url(keyFragment);
  if (keyBytes.byteLength !== KEY_BYTES) {
    throw new Error('Invalid decryption key length');
  }
  const iv = fromBase64Url(env.iv);
  if (iv.byteLength !== IV_BYTES) {
    throw new Error('Malformed encrypted paste IV');
  }
  const ct = fromBase64Url(env.ct);
  if (ct.byteLength === 0) {
    throw new Error('Empty encrypted paste payload');
  }
  const key = await subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  } catch {
    throw new Error('Decryption failed: wrong key or corrupted ciphertext');
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(plainBuf));
  } catch {
    throw new Error('Decrypted payload is not valid JSON');
  }
  if (!data || typeof data !== 'object' || typeof (data as Record<string, unknown>).content !== 'string') {
    throw new Error('Decrypted payload is missing content');
  }
  const obj = data as Record<string, unknown>;
  return {
    content: obj.content as string,
    filename: typeof obj.filename === 'string' && obj.filename !== '' ? obj.filename : undefined,
    language: typeof obj.language === 'string' && obj.language !== '' ? obj.language : undefined,
  };
}
