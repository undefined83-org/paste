<script lang="ts">
  // Go: templates/base.html body. Each page renders <Base> around its
  // content and passes the blocks base.html let it override:
  //   mobileTopbar  → {{block "mobileTopbar"}}
  //   navActions    → {{block "navActions"}}
  //   children      → {{template "content"}}
  // plus the per-page baseData fields (Title, NavActive, NavReaderHref,
  // NavPage). The layout-wide fields come from +layout.server.ts.
  //
  // Behaviour ported from static/app.js: theme toggle, settings-rail
  // drawer, toast stack (window.pasteToast).
  import type { Snippet } from 'svelte';
  import { onMount } from 'svelte';
  import type { BaseData } from '../../routes/+layout.server';
  import { initials } from '#lib/format.ts';
  import { toast } from '#lib/client/toast.svelte.ts';
  import { lsSet } from '#lib/client/actions.ts';
  import Toasts from './Toasts.svelte';

  interface Props {
    base: BaseData;
    title: string;
    navActive?: '' | 'pastes' | 'reader' | 'new' | 'account';
    navReaderHref?: string;
    navPage?: '' | 'pastes' | 'agents' | 'convert' | 'moderate';
    mobileTopbar?: Snippet;
    navActions?: Snippet;
    children: Snippet;
  }
  let { base, title, navActive = '', navReaderHref = '', navPage = '', mobileTopbar, navActions, children }: Props = $props();

  const id = $derived(base.identity);
  const authed = $derived(base.authenticated);
  // The brand reads as the site's own address, "paste" + the rest of
  // PUBLIC_URL's host. It was a literal of the retired domain (paste#16).
  const brandHost = $derived(base.publicHost.startsWith('paste.') ? base.publicHost.slice('paste'.length) : '');

  // ── Theme toggle ──
  function toggleTheme() {
    const root = document.documentElement;
    const cur = root.getAttribute('data-theme');
    let next: string;
    if (cur === 'dark') next = 'light';
    else if (cur === 'light') next = 'dark';
    else {
      const sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      next = sysDark ? 'light' : 'dark';
    }
    root.setAttribute('data-theme', next);
    lsSet('paste-theme', next);
  }

  // ── Settings rail (avatar drawer) ──
  // On /account (body[data-settings-rail="persistent"]) the rail is page
  // chrome and the toggle is a no-op.
  let settingsOpen = $state(false);
  const persistent = () => typeof document !== 'undefined' && document.body.dataset.settingsRail === 'persistent';
  function toggleSettings(e: MouseEvent) {
    e.preventDefault();
    if (persistent()) return;
    settingsOpen = !settingsOpen;
  }
  function closeSettings() {
    if (persistent()) return;
    settingsOpen = false;
  }
  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && settingsOpen) closeSettings();
  }

  onMount(() => {
    (window as unknown as { pasteToast: typeof toast }).pasteToast = toast;
  });

  // <body data-settings-rail="persistent"> on the "account" tab pages
  // (Go: base.html, NavActive == "account"). A full load gets it from the
  // server (pipeline transformPageChunk, set via locals by the page load);
  // this keeps it right across client-side navigations.
  $effect(() => {
    const body = document.body;
    if (navActive === 'account') body.dataset.settingsRail = 'persistent';
    else delete body.dataset.settingsRail;
  });
</script>

<svelte:head><title>{title} · paste</title></svelte:head>
<svelte:window onkeydown={onKeydown} />

<!-- Keyboard users land here first. Without it, reaching the page content on
     any screen means tabbing through the whole rail and topbar, every time. -->
<a class="skip-link" href="#main-content">Skip to content</a>
<header class="topbar-mobile">
  {#if mobileTopbar}
    {@render mobileTopbar()}
  {:else}
    <span class="topbar-slot left"></span>
    <span class="topbar-slot center">
      <span class="mt-title">paste</span>
    </span>
    <span class="topbar-slot right"></span>
  {/if}
</header>

<header class="topbar topbar-desktop">
  <a class="brand" href="/">
    <span class="brand-badge">p</span>
    <span class="brand-name">paste</span>
    {#if brandHost}<span class="brand-host">{brandHost}</span>{/if}
  </a>

  {#if authed}
  <nav class="nav-pages" aria-label="Pages">
    <a class="nav-page{navPage === 'pastes' ? ' active' : ''}" href="/mine">Pastes</a>
    <a class="nav-page{navPage === 'agents' ? ' active' : ''}" href="/agents">Agents</a>
    <a class="nav-page{navPage === 'convert' ? ' active' : ''}" href="/convert">Convert</a>
    {#if id.isAdmin}
    <a class="nav-page admin{navPage === 'moderate' ? ' active' : ''}" href="/moderate">
      <span class="dot"></span>Moderate
    </a>
    {/if}
  </nav>
  {/if}

  <div class="actions">
    {#if navActions}
      {@render navActions()}
    {:else if authed}
      <a class="btn primary" href="/">
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M6 1.5v9M1.5 6h9"/>
        </svg>
        New paste
      </a>
    {:else if base.oauthEnabled}
      <a class="btn primary" href="/auth/login">Sign in</a>
    {/if}

    {#if !authed}
      <button type="button" class="theme-toggle" id="theme-toggle" title="Toggle theme" aria-label="Toggle theme" onclick={toggleTheme}>
        <svg class="icon-moon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"
          stroke-linecap="round" stroke-linejoin="round">
          <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z"/>
        </svg>
        <svg class="icon-sun" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
          <circle cx="8" cy="8" r="3"/>
          <path d="M8 1.5v1.5M8 13v1.5M14.5 8H13M3 8H1.5M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1M12.6 12.6l-1.1-1.1M4.5 4.5L3.4 3.4"/>
        </svg>
      </button>
    {/if}

    {#if authed}
      <button type="button" class="avatar" id="avatar-toggle" data-settings-toggle
        title={id.username}
        aria-controls="settings-rail" aria-expanded={settingsOpen ? 'true' : 'false'} onclick={toggleSettings}>{initials(id.username)}</button>
    {/if}
  </div>
</header>
<main id="main-content" tabindex="-1">{@render children()}</main>

{#if authed}
<aside class="settings-rail" id="settings-rail" aria-label="Account menu" aria-hidden={settingsOpen ? 'false' : 'true'}>
  <a class="sr-identity" href="/account">
    <span class="sr-avatar">{initials(id.username)}</span>
    <span class="sr-id-text">
      <span class="sr-name">{id.name ? id.name : id.username}</span>
      <span class="sr-handle">@{id.username}</span>
    </span>
    <svg class="sr-chev" width="8" height="13" viewBox="0 0 9 14" fill="none" stroke="currentColor" stroke-width="1.6"
      stroke-linecap="round" stroke-linejoin="round">
      <path d="M1 1l6 6-6 6"/>
    </svg>
  </a>

  <div class="sr-section">
    <div class="sr-section-label">Account</div>
    <a class="sr-item" href="/account#profile">Profile</a>
    <a class="sr-item" href="/agents">Agents</a>
    <a class="sr-item" href="/account#api-keys">API keys</a>
    <a class="sr-item" href="/account#connected-apps">Connected apps</a>
    <a class="sr-item" href="/account#usage">Usage</a>
    <a class="sr-item danger" href="/account#danger">Danger zone</a>
  </div>

  {#if id.isAdmin}
  <div class="sr-section">
    <div class="sr-section-label">Admin</div>
    <a class="sr-item" href="/moderate">Moderation</a>
  </div>
  {/if}

  <button type="button" class="sr-theme" id="theme-toggle" title="Toggle theme" aria-label="Toggle theme" onclick={toggleTheme}>
    <svg class="icon-moon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"
      stroke-linecap="round" stroke-linejoin="round">
      <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z"/>
    </svg>
    <svg class="icon-sun" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
      <circle cx="8" cy="8" r="3"/>
      <path d="M8 1.5v1.5M8 13v1.5M14.5 8H13M3 8H1.5M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1M12.6 12.6l-1.1-1.1M4.5 4.5L3.4 3.4"/>
    </svg>
    <span>Theme</span>
  </button>
  <div class="sr-foot">
    <form method="post" action="/auth/logout" class="sr-signout-form">
      <button type="submit" class="sr-signout">Sign out</button>
    </form>
    <span class="sr-version">v0.4</span>
  </div>
</aside>
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="settings-scrim" data-settings-close aria-hidden="true" onclick={closeSettings}></div>
{/if}

<nav class="tabbar-mobile" aria-label="Primary">
  <a class="tab {navActive === 'pastes' ? 'active' : ''}" href={authed ? '/mine' : '/pastes'}>
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      <path d="M4 5h12M4 10h12M4 15h12"/>
    </svg>
    <span>Pastes</span>
  </a>
  <a class="tab {navActive === 'reader' ? 'active' : ''}" href={navReaderHref ? navReaderHref : '/pastes'} aria-disabled={navReaderHref ? undefined : 'true'}>
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">
      <path d="M3 4h6a2 2 0 0 1 2 2v10a2 2 0 0 0-2-2H3z"/>
      <path d="M17 4h-6a2 2 0 0 0-2 2v10a2 2 0 0 1 2-2h6z"/>
    </svg>
    <span>Reader</span>
  </a>
  <a class="tab {navActive === 'new' ? 'active' : ''}" href="/">
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <circle cx="10" cy="10" r="7"/>
      <path d="M10 6v8M6 10h8"/>
    </svg>
    <span>New</span>
  </a>
  <a class="tab {navActive === 'account' ? 'active' : ''}" href={authed ? '/account' : base.oauthEnabled ? '/auth/login' : '/'}>
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <circle cx="10" cy="7.5" r="3"/>
      <path d="M4 17c1-3 3.4-4.5 6-4.5S15 14 16 17"/>
    </svg>
    <span>Account</span>
  </a>
</nav>

<footer><span>paste · self-hosted</span></footer>

<Toasts />
