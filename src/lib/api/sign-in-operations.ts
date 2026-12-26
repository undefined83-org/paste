// Sign-in and sign-out operations, part of the table in operations.ts.
import type { Operation } from './operations';

export const signInOperations: Operation[] = [
  {
    id: 'signInStart',
    method: 'GET',
    path: '/auth/start',
    summary: 'Start GitLab sign-in; 404 when GitLab sign-in is off.',
    responses: { 302: { redirect: 'The GitLab authorization page.' } },
    textErrors: true,
  },
  {
    id: 'signInCallback',
    method: 'GET',
    path: '/auth/callback',
    summary: 'GitLab sign-in callback; sets the session cookie.',
    responses: { 302: { redirect: 'The page the sign-in started from.' } },
    textErrors: true,
  },
  {
    id: 'zitadelSignInStart',
    method: 'GET',
    path: '/auth/zitadel/start',
    summary: 'Start Zitadel sign-in; 404 when Zitadel sign-in is off.',
    responses: { 302: { redirect: 'The Zitadel sign-in page.' } },
    textErrors: true,
  },
  {
    id: 'zitadelSignInCallback',
    method: 'GET',
    path: '/auth/zitadel/callback',
    summary: 'Zitadel sign-in callback; sets the session cookie.',
    responses: { 302: { redirect: 'The page the sign-in started from.' } },
    textErrors: true,
  },
  {
    id: 'zitadelAgentSession',
    method: 'POST',
    path: '/auth/zitadel/agent-session',
    summary: "Exchange an agent's Zitadel access token for a 15-minute session cookie; 404 when no agent is listed.",
    headers: [{ name: 'Authorization', description: 'Bearer <Zitadel JWT access token>.' }],
    responses: { 204: null },
    textErrors: true,
  },
  {
    id: 'signOut',
    method: 'POST',
    path: '/auth/logout',
    summary: 'End the session.',
    responses: { 302: { redirect: '/auth/signed-out' } },
    textErrors: true,
  },
];
