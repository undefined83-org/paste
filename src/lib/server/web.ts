// Server-side helpers shared by the page loads (Go: internal/web/web.go
// notFound + listEntry construction).
import { error } from '@sveltejs/kit';
import { ExpiredError, NotFoundError, viewsRemaining, type Paste } from '#lib/server/storage/index.ts';
import { errorContext, logFailure } from '#lib/server/errors.ts';
import { fmtStamp, humanAge, humanBytes, humanExpires, publicHost } from '#lib/format.ts';
import { app } from '#lib/server/app.ts';
import { isProtected } from '#lib/server/password.ts';

/** Log an unexpected web route failure and return a generic 500 without leaking internals. */
export function webServerError(locals: Partial<Pick<App.Locals, 'requestId'>> | undefined, err: unknown): never {
  logFailure(errorContext(locals?.requestId), err);
  error(500, 'internal server error');
}

/**
 * Go: Handler.notFound — 410 for a tombstoned (expired) paste, 404 for a
 * missing one, generic logged 500 otherwise.
 */
export function notFound(err: unknown, locals?: Partial<Pick<App.Locals, 'requestId'>>): never {
  if (err instanceof ExpiredError) error(410, 'This paste has expired.');
  if (err instanceof NotFoundError) error(404, 'Paste not found, deleted, or expired.');
  webServerError(locals, err);
}

/**
 * The password card (paste#13): a 401 (429 when guesses ran out) rendered
 * by +error.svelte in the normal site shell. It carries the id from the
 * URL and nothing else about the paste.
 */
export function passwordCard(
  locals: App.Locals,
  pasteId: string,
  opts: { wrong?: boolean; retryAfter?: number } = {},
): never {
  locals.passwordCard = opts.retryAfter ? { retryAfter: opts.retryAfter } : {};
  const locked: LockedCard = { id: pasteId, shortHost: publicHost(app().config.publicUrl) };
  if (opts.wrong) locked.wrong = true;
  if (opts.retryAfter) {
    locked.retryAfter = opts.retryAfter;
    error(429, { message: 'Too many password attempts', locked });
  }
  error(401, { message: 'Password required', locked });
}

/** Go: listEntry — one row on /mine, /pastes, /search. */
export interface ListEntry {
  id: string;
  filename: string;
  kind: string;
  visibility: string;
  ownerName: string;
  sizeHuman: string;
  /** CreatedAt formatted "2006-01-02 15:04 UTC" (the row's title attr). */
  createdStamp: string;
  ageHuman: string;
  hasExpiry: boolean;
  expiresHuman: string;
  /** Password protected (paste#13): the key marker in the visibility badge. */
  protected: boolean;
  /** View limit (paste#40), or null when unlimited. */
  maxViews: number | null;
  /** Remaining views before deletion (paste#40), or null when unlimited. */
  viewsRemaining: number | null;
  /** Browser end-to-end encrypted (paste#40). */
  encrypted: boolean;
}

export function listEntry(p: Paste, withOwner: boolean, now = Date.now()): ListEntry {
  return {
    id: p.id,
    filename: p.filename,
    kind: p.kind,
    visibility: p.visibility,
    ownerName: withOwner ? p.ownerName : '',
    sizeHuman: humanBytes(p.size),
    createdStamp: fmtStamp(p.createdAt),
    ageHuman: humanAge(now - p.createdAt.getTime()),
    hasExpiry: p.expiresAt !== null,
    expiresHuman: p.expiresAt !== null ? humanExpires(p.expiresAt, now) : '',
    protected: isProtected(p),
    maxViews: p.maxViews ?? null,
    viewsRemaining: viewsRemaining(p),
    encrypted: !!p.encrypted,
  };
}

/**
 * Go: r.ParseForm() for the no-JS form POSTs. A body the parser rejects
 * (or one over MAX_BODY_BYTES) is the 400 error page with the error text.
 */
export async function readForm(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch (e) {
    error(400, e instanceof Error ? e.message : String(e));
  }
}

/** Go r.FormValue: first value, '' when absent; files read as ''. */
export function formValue(f: FormData, key: string): string {
  const v = f.get(key);
  return typeof v === 'string' ? v : '';
}
