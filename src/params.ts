import { defineParams } from '@sveltejs/kit/params';

// Param matcher for /{id} routes (Go: the chi pattern
// `{id:[A-Za-z0-9][A-Za-z0-9-]{2,39}}` in internal/web/web.go), also
// rejecting Go's id.reservedSlugs so a paste-shaped dynamic route never
// claims a server-owned namespace. Pure (no $lib/server import): SvelteKit
// runs matchers in the client router too.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;

// Mirror of internal/id reservedSlugs (entries that can pass ID_RE; the
// dotted ones like ".well-known" never match it anyway).
const RESERVED = new Set([
	'new',
	'mine',
	'pastes',
	'account',
	'search',
	'static',
	'login',
	'logout',
	'api',
	'mcp',
	'auth',
	'codecs',
	'convert'
]);

export const matchPasteid = (param: string) => ID_RE.test(param) && !RESERVED.has(param.toLowerCase());

export const params = defineParams({
	pasteid: (param) => (matchPasteid(param) ? param : undefined)
});
