<script lang="ts">
  import Base from '#lib/components/Base.svelte';
  import { m } from '#lib/paraglide/messages.js';
  let { data } = $props();
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">{m.login_title()}</span></span>
  <span class="topbar-slot right">
    <a class="mt-link" href="/pastes">{m.login_browse_short()}</a>
  </span>
{/snippet}

<svelte:head>
  <meta name="description" content={m.login_meta_description()} />
  <link rel="canonical" href={data.canonicalUrl} />
  <meta property="og:site_name" content={m.brand_name()} />
  <meta property="og:type" content="website" />
  <meta property="og:title" content={m.login_og_title()} />
  <meta property="og:description" content={m.login_meta_description()} />
  <meta property="og:url" content={data.canonicalUrl} />
  <meta name="twitter:card" content="summary" />
</svelte:head>

<Base base={data.base} title={m.login_title()} {mobileTopbar}>
<section class="auth-splash">
  <div class="splash-pitch">
    <div class="state-eyebrow">{m.login_eyebrow()}</div>
    <h1 class="splash-title">{m.login_heading()}</h1>
    <p class="splash-body">{m.login_body()}</p>

    <div class="splash-cta">
      {#if data.startURL}
      <a class="btn primary cta-gitlab" href={data.startURL}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 14L1.6 8.3a.8.8 0 0 1-.3-.9L2.5 4l1.1 3.4h4.4L9.1 4l1.2 3.4 1.1-3.4 1.2 3.4a.8.8 0 0 1-.3.9L8 14z"/>
        </svg>
        {m.login_cta_gitlab()}
      </a>
      {/if}
      {#if data.zitadelURL}
        <a class="btn {data.startURL ? 'ghost' : 'primary'} cta-gitlab" href={data.zitadelURL}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
            <circle cx="5.5" cy="8" r="3"/>
            <path d="M8.5 8h6M12.5 8v2.5"/>
          </svg>
          {m.login_cta_zitadel()}
        </a>
      {/if}
      {#if data.oidcURL}
        <a class="btn {data.startURL || data.zitadelURL ? 'ghost' : 'primary'} cta-gitlab" href={data.oidcURL}>
          <svg
            width="15" height="15" viewBox="0 0 16 16"
            fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"
          >
            <circle cx="5.5" cy="8" r="3"/>
            <path d="M8.5 8h6M12.5 8v2.5"/>
          </svg>
          {m.login_cta_oidc()}
        </a>
      {/if}
      <a class="splash-link" href="/pastes">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
          <circle cx="8" cy="8" r="3"/>
          <path d="M1.5 8C3 4.5 5.5 3 8 3s5 1.5 6.5 5C13 11.5 10.5 13 8 13s-5-1.5-6.5-5z"/>
        </svg>
        {m.login_link_browse()}
      </a>
      <a class="splash-link" href="https://github.com/undefined83-org/paste#readme" target="_blank" rel="noopener">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2.5 3.5H7a2 2 0 0 1 2 2v7.5a1.5 1.5 0 0 0-1.5-1.5h-5v-8z"/>
          <path d="M13.5 3.5H9a2 2 0 0 0-2 2v7.5a1.5 1.5 0 0 1 1.5-1.5h5v-8z"/>
        </svg>
        {m.login_link_docs()}
      </a>
    </div>

    <div class="splash-meta">
      <span>{m.login_meta_self_hosted()}</span><span class="sep">·</span>
      {#if data.startURL}<span>{m.login_meta_gitlab_oauth()}</span><span class="sep">·</span>{/if}
      <span>{m.brand_name()}</span>
    </div>
  </div>

  <div class="splash-sample">
    <div class="state-eyebrow">{m.login_sample_eyebrow()}</div>
    <pre class="splash-code">$ curl -X POST \
    -H "Authorization: Bearer $<span class="hl-accent">PASTE_KEY</span>" \
    -F "filename=trace.md" \
    -F "content=@trace.md" \
    <span class="hl-sub">https://{data.base.publicHost}/api/pastes</span>

<span class="hl-mute">&rarr; {data.base.publicHost}/</span><span class="hl-accent">a3k2x</span></pre>
    <p class="splash-tagline">{m.login_sample_tagline()}</p>
  </div>
</section>
</Base>
