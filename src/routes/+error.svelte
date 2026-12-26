<script lang="ts">
  // Go: templates/error.html via web.Handler.errorPage / notFound /
  // NotFoundHandler. Routes raise error(code, message) with the exact
  // message Go passed to errorPage; an unmatched URL (no route) gets Go's
  // NotFoundHandler text "Page not found.".
  import { page } from '$app/state';
  import Base from '#lib/components/Base.svelte';
  import { pluralize, statusText } from '#lib/format.ts';
  import KeyIcon from '#lib/components/KeyIcon.svelte';
  import PasswordInput from '#lib/components/PasswordInput.svelte';
  import type { BaseData } from './+layout.server';

  const fallbackBase: BaseData = {
    identity: { userId: '', username: '', name: '', email: '', isAdmin: false },
    authenticated: false,
    oauthEnabled: false,
    publicHost: '',
    isAdminContext: false,
  };
  const base = $derived((page.data.base as BaseData | undefined) ?? fallbackBase);
  const code = $derived(page.status);
  const codeText = $derived(statusText(page.status));
  const message = $derived(page.route.id === null && code === 404 ? 'Page not found.' : (page.error?.message ?? ''));
  // The password card (paste#13): the id from the URL, nothing else.
  const locked = $derived(page.error?.locked ?? null);
  const waitMinutes = $derived(locked?.retryAfter ? Math.max(1, Math.ceil(locked.retryAfter / 60)) : 0);
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left">
    <a class="mt-link" href="/">
      <svg width="11" height="14" viewBox="0 0 11 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 1L2 7l7 6"/></svg>
      Home
    </a>
  </span>
  <span class="topbar-slot center"><span class="mt-title">{locked ? 'Password required' : `${code} · ${codeText}`}</span></span>
  <span class="topbar-slot right"></span>
{/snippet}

<svelte:head>
  {#if locked}
    <meta name="robots" content="noindex">
    <!-- A protected paste's preview names nothing about it (paste#22). -->
    <meta property="og:site_name" content="paste">
    <meta property="og:title" content="Protected paste · paste">
    <meta name="twitter:card" content="summary">
  {/if}
</svelte:head>

<Base {base} title={locked ? 'Protected paste' : codeText} {mobileTopbar}>
{#if locked}
<section class="pw-gate-card">
  <div class="pw-gate-icon"><KeyIcon size={20} /></div>
  <div class="state-eyebrow">Password protected</div>
  <h1 class="state-title">This paste needs a password.</h1>
  <p class="state-body">Ask whoever shared <code>{locked.shortHost}/{locked.id}</code> for it. The paste's title and content stay hidden until it's unlocked.</p>
  <form class="pw-gate-form" method="post" action="/{locked.id}/unlock">
    <PasswordInput tag="label" name="password" label="Password" placeholder="Password" autocomplete="current-password"
                   invalid={!!locked.wrong || !!locked.retryAfter} autofocus required />
    {#if locked.retryAfter}
      <p class="pw-error" role="alert">Too many wrong passwords. Try again in {waitMinutes} {pluralize(waitMinutes, 'minute', 'minutes')}.</p>
    {:else if locked.wrong}
      <p class="pw-error" role="alert">That password is not right. Try again, or ask the person who shared the link.</p>
    {/if}
    <button type="submit" class="btn primary pw-unlock">Unlock</button>
  </form>
  <p class="pw-note">Stays unlocked in this browser for 7 days.</p>
</section>
{:else}
<section class="error-page">
  <div class="status-figure">{code}</div>

  {#if code === 403}
    <div class="state-eyebrow danger">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/></svg>
      Forbidden
    </div>
    <h1 class="state-title">This paste isn't yours.</h1>
    <p class="state-body">
      You're signed in, but the paste at this short link is private to another user.
      If you should have access, ask the owner to mark it unlisted or share it directly.
    </p>
    <div class="state-actions">
      <a class="btn primary" href="/mine">Back to your pastes</a>
      <a class="btn" href="/pastes">Browse public</a>
    </div>
  {:else if code === 410}
    <div class="state-eyebrow warn">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2 2"/></svg>
      Gone
    </div>
    <h1 class="state-title">This paste has expired.</h1>
    <p class="state-body">
      The short link pointed at a paste that has since hit its expiry. We keep the link as
      a tombstone so old references don't 404 silently.
    </p>
    <div class="state-actions">
      <a class="btn primary" href="/">
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 1.5v9M1.5 6h9"/></svg>
        New paste
      </a>
      <a class="btn" href="/pastes">Browse public</a>
    </div>
  {:else if code === 413}
    <div class="state-eyebrow danger">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v9M4.5 5.5L8 2l3.5 3.5M3 13.5h10"/></svg>
      Too large
    </div>
    <h1 class="state-title">That paste is too big.</h1>
    <p class="state-body">
      Pastes are capped at the server's <code>MAX_BODY_BYTES</code> for the body and
      attachments combined. Split the payload, drop attachments, or upload to object
      storage and link.
    </p>
    <div class="state-actions">
      <a class="btn primary" href="/">Back to editor</a>
    </div>
  {:else}
    <div class="state-eyebrow">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5"/><circle cx="8" cy="11" r="0.8" fill="currentColor"/></svg>
      Not found
    </div>
    <h1 class="state-title">{message ? message : 'Page not found.'}</h1>
    <p class="state-body">
      The URL might be mistyped, the paste might have been deleted, or it may never have
      existed. Short links are 5–40 characters; check for stray spaces or quotes.
    </p>
    <div class="state-actions">
      <a class="btn primary" href="/">Back home</a>
      <a class="btn" href="/pastes">Browse public</a>
    </div>
  {/if}
</section>
{/if}
</Base>
