// Go: web.Handler.base — the baseData every page template received.
import { app } from '#lib/server/app.ts';
import { routedPath } from '#lib/server/pipeline.ts';
import { publicHost } from '#lib/format.ts';
import type { LayoutServerLoad } from './$types';

export interface BaseIdentity {
  userId: string;
  username: string;
  name: string;
  email: string;
  isAdmin: boolean;
}

export interface BaseData {
  identity: BaseIdentity;
  authenticated: boolean;
  oauthEnabled: boolean;
  publicHost: string;
  /** Any path under /moderate flips the admin context (Go: IsAdminContext). */
  isAdminContext: boolean;
}

export const load: LayoutServerLoad = ({ locals, url }) => {
  const { config, oauth } = app();
  const i = locals.identity;
  const base: BaseData = {
    identity: { userId: i.userId, username: i.username, name: i.name, email: i.email, isAdmin: i.isAdmin },
    authenticated: i.userId !== '',
    oauthEnabled: oauth !== null,
    publicHost: publicHost(config.publicUrl),
    isAdminContext: routedPath(url).startsWith('/moderate'),
  };
  return { base };
};
