<script lang="ts">
  // Go: web.Handler.signedOut — post-logout confirmation.
  import Base from '#lib/components/Base.svelte';
  let { data } = $props();
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Signed out</span></span>
  <span class="topbar-slot right">
    {#if data.base.oauthEnabled}<a class="mt-link primary" href="/auth/login">Sign in</a>{/if}
  </span>
{/snippet}

<Base base={data.base} title="Signed out" {mobileTopbar}>
<section class="error-page">
  <div class="state-eyebrow">
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 8.5l3 3 7-7"/>
    </svg>
    Session ended
  </div>
  <h1 class="state-title">You're signed out.</h1>
  <p class="state-body">
    Your session cookie was cleared. API keys you've issued are still valid — revoke
    them on the account page if you need to fully cut access.
  </p>
  <div class="state-actions">
    {#if data.base.oauthEnabled}
    <a class="btn primary" href="/auth/login">Sign in again</a>
    {/if}
    <a class="btn" href="/pastes">Browse public pastes</a>
  </div>
</section>
</Base>
