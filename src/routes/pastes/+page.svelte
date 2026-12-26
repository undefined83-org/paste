<script lang="ts">
  import Base from '#lib/components/Base.svelte';
  import KeyIcon from '#lib/components/KeyIcon.svelte';
  let { data } = $props();
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Public pastes</span></span>
  <span class="topbar-slot right">
    {#if data.base.authenticated}<a class="mt-link primary" href="/">New</a>{/if}
  </span>
{/snippet}

<Base base={data.base} title="public pastes" navActive="pastes" {mobileTopbar}>
<section class="list-wrap">
  <h1>{data.heading}</h1>
  {#if !data.pastes.length}
    <div class="empty-state">
      <span class="empty-art">
        <svg width="36" height="36" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2 9.5l1.5-5A1.5 1.5 0 0 1 5 3.5h6a1.5 1.5 0 0 1 1.5 1L14 9.5M2 9.5h12v3a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5z"/>
        </svg>
      </span>
      <h2>Nothing public yet.</h2>
      <p>When someone marks a paste <strong>Public</strong>, it shows up here. You can publish the first one.</p>
      <div class="actions">
        {#if data.base.authenticated}
        <a class="btn primary" href="/">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M6 1.5v9M1.5 6h9"/>
          </svg>
          New public paste
        </a>
        {:else if data.base.oauthEnabled}
        <a class="btn primary" href="/auth/login">Sign in to publish</a>
        {/if}
      </div>
    </div>
  {:else}
  <ul class="pastes">
    {#each data.pastes as p}
    <li class="paste-row">
      <a class="id" href="/{p.id}">{p.id}</a>
      <span class="filename">{p.filename ? p.filename : '—'}</span>
      {#if p.protected}<span class="tag pw-tag" title="Public, password protected">public <KeyIcon /></span>{/if}
      {#if p.ownerName}<span class="tag">@{p.ownerName}</span>{/if}
      <span class="size">{p.sizeHuman}</span>
      <span class="age" title={p.createdStamp}>{p.ageHuman}</span>
      {#if p.hasExpiry}<span class="exp">exp {p.expiresHuman}</span>{/if}
    </li>
    {/each}
  </ul>
  {/if}
</section>
</Base>
