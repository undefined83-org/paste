<script lang="ts">
  // Go: web.Handler.openMode — informational landing when OAuth is off.
  import Base from '#lib/components/Base.svelte';
  let { data } = $props();
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Open mode</span></span>
  <span class="topbar-slot right">
    <a class="mt-link primary" href="/">Create</a>
  </span>
{/snippet}

<svelte:head>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<Base base={data.base} title="Open mode" {mobileTopbar}>
<section class="error-page openmode">
  <div class="state-eyebrow warn">
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
      <circle cx="8" cy="8" r="6"/>
      <path d="M2 8h12M8 2c2 1.6 3 3.6 3 6s-1 4.4-3 6c-2-1.6-3-3.6-3-6s1-4.4 3-6z"/>
    </svg>
    Open mode
  </div>
  <h1 class="state-title">This server runs without authentication.</h1>
  <p class="state-body">
    OAuth is disabled on this deployment. Anyone with the URL can read and write
    pastes. There are no user accounts, no API keys, and no private visibility.
  </p>

  <div class="openmode-grid">
    <div class="state-eyebrow">What still works</div>
    <div class="bullets">
      <div class="bullet on">Create a paste</div>
      <div class="bullet on">5-char short links</div>
      <div class="bullet on">Markdown rendering</div>
      <div class="bullet on">Attachments</div>
      <div class="bullet on">Public / unlisted</div>
      <div class="bullet off">Private pastes</div>
      <div class="bullet off">API keys</div>
      <div class="bullet off">Per-user limits</div>
    </div>
  </div>

  <div class="state-actions">
    <a class="btn primary" href="/">
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
        <path d="M6 1.5v9M1.5 6h9"/>
      </svg>
      Create a paste
    </a>
    <a class="btn" href="/pastes">Browse public</a>
  </div>
</section>
</Base>
