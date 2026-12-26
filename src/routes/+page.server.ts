import { app } from '#lib/server/app.ts';
export const load = () => ({ livePagesEnabled: app().store.livePagesEnabled() });
