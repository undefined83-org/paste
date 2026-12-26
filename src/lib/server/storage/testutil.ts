// Shared helpers for storage tests (Go: newStore / mustCreate / resolve).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { MemoryObjectStore } from './objects';
import { Store } from './store';
import { createLog } from '../logging';
import type { Paste } from './types';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      // ignore
    }
  }
});

export function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-store-'));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

export function newStore(): Store {
  const s = Store.open(tempDir());
  cleanups.unshift(() => s.close());
  return s;
}

/**
 * A store over a temp dir with an in-memory object store (OBJECT_STORE=s3
 * behaviour, paste#21). `logs` collects what the store logs.
 */
export function newObjectStore(): { s: Store; mem: MemoryObjectStore; dir: string; logs: Record<string, any>[] } {
  const dir = tempDir();
  const mem = new MemoryObjectStore();
  const logs: Record<string, any>[] = [];
  const log = createLog({ write: (line: string) => void logs.push(JSON.parse(line)) });
  const s = Store.open(dir, { objects: mem, log });
  cleanups.unshift(() => s.close());
  return { s, mem, dir, logs };
}

export function mustCreate(s: Store, id: string, body: string): Paste {
  const w = s.putBlob(id, body);
  const p: Paste = {
    id, kind: 'text', filename: id + '.txt', contentType: 'text/plain',
    size: w.size, language: '', visibility: 'public', ownerId: '', ownerName: '',
    createdAt: new Date(), updatedAt: null, expiresAt: null, blobRef: w.ref,
    passwordHash: '', passwordGenerated: false,
  };
  s.createPaste(p);
  return p;
}

/** Reads what the COMMITTED row points at. */
export function resolve(s: Store, id: string): Buffer {
  const f = s.openBlob(id);
  try {
    return f.readAll();
  } finally {
    f.close();
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
