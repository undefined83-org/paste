<script lang="ts">
  import { goto } from '$app/navigation';
  import Base from '#lib/components/Base.svelte';
  import InfoTip from '#lib/components/InfoTip.svelte';
  import KeyIcon from '#lib/components/KeyIcon.svelte';
  import * as m from '#lib/paraglide/messages.js';

  let { data } = $props();

  let query = $state('');
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    query = data.query;
  });

  const kinds = $derived([
    { value: '', label: m.mine_filter_kind_all() },
    { value: 'text', label: m.mine_filter_kind_text() },
    { value: 'image', label: m.mine_filter_kind_image() },
    { value: 'video', label: m.mine_filter_kind_video() },
    { value: 'file', label: m.mine_filter_kind_file() },
  ]);

  function filterHref(qVal: string, kindVal: string): string {
    const params = new URLSearchParams();
    const trimmed = qVal.trim();
    if (trimmed) params.set('q', trimmed);
    if (kindVal) params.set('kind', kindVal);
    const qs = params.toString();
    return qs ? `/mine?${qs}` : '/mine';
  }

  function onInput() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void goto(filterHref(query, data.kind), { replace: true, reset: false });
    }, 200);
  }

  function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (debounceTimer) clearTimeout(debounceTimer);
    void goto(filterHref(query, data.kind), { replace: true, reset: false });
  }
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">My pastes</span></span>
  <span class="topbar-slot right">
    <a class="mt-link primary" href="/">New</a>
  </span>
{/snippet}

<Base base={data.base} title="my pastes" navActive="pastes" navPage="pastes" {mobileTopbar}>
<section class="list-wrap mine">
  <header class="mine-head">
    <div>
      <div class="mine-title-row">
        <h1>My pastes</h1>
        <InfoTip label={m.mine_filter_info_label()} text={m.mine_filter_info_body()} />
      </div>
      <p class="sub">Everything you and your agents have created, across visibilities.</p>
    </div>
    <a class="btn primary" href="/">
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
        <path d="M6 1.5v9M1.5 6h9"/>
      </svg>
      New paste
    </a>
  </header>

  {#if data.pastes.length || data.hasFilter}
  <form method="get" action="/mine" class="mine-filter" role="search" onsubmit={onSubmit}>
    {#if data.kind}
      <input type="hidden" name="kind" value={data.kind} />
    {/if}
    <label class="mine-filter-box">
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="round"
      >
        <circle cx="7" cy="7" r="4.5"/>
        <path d="M10.5 10.5L14 14"/>
      </svg>
      <input
        class="mine-filter-input"
        type="search"
        name="q"
        bind:value={query}
        oninput={onInput}
        placeholder={m.mine_filter_placeholder()}
        aria-label={m.mine_filter_placeholder()}
        autocomplete="off"
      />
    </label>
    <div class="mine-kind-pills" role="group" aria-label={m.mine_filter_kind_label()}>
      {#each kinds as opt}
        <a
          class="mine-pill"
          class:active={data.kind === opt.value}
          href={filterHref(query, opt.value)}
        >{opt.label}</a>
      {/each}
    </div>
  </form>
  {/if}

  {#if !data.pastes.length}
  <div class="mine-empty">
    <div class="empty-mark">
      <svg width="28" height="28" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 3.5h7l3 3v8H3z"/>
        <path d="M10 3.5V6.5h3"/>
      </svg>
    </div>
    {#if data.hasFilter}
      <h2>{m.mine_filter_empty_title()}</h2>
      <p>{m.mine_filter_empty_body()}</p>
      <div class="mine-empty-actions">
        <a class="btn" href="/mine">{m.mine_filter_clear()}</a>
      </div>
    {:else}
      <h2>No pastes yet.</h2>
      <p>
        Write your first paste, or hand an API key to one of your
        <strong>agents</strong> and let it post here.
      </p>
      <div class="mine-empty-actions">
        <a class="btn primary" href="/">
          <svg
            width="11"
            height="11"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
          >
            <path d="M6 1.5v9M1.5 6h9"/>
          </svg>
          New paste
        </a>
        <a class="btn" href="/agents">Manage agents</a>
      </div>
    {/if}
  </div>
  {:else}
  <ul class="pastes">
    {#each data.pastes as p}
    <li class="paste-row">
      <a class="id" href="/{p.id}">{p.id}</a>
      <span class="filename">{p.filename ? p.filename : '—'}</span>
      <span class="tag">{p.kind}</span>
      {#if p.visibility}
        <span
          class="tag"
          class:pw-tag={p.protected}
          title={p.protected ? `${p.visibility[0].toUpperCase()}${p.visibility.slice(1)}, password protected` : undefined}
        >{p.visibility}{#if p.protected} <KeyIcon />{/if}</span>
      {/if}
      {#if p.maxViews != null}
        <span
          class="tag burn-tag"
          title={m.mine_burn_tag_title({ remaining: p.viewsRemaining ?? 0, max: p.maxViews })}
        >{m.mine_burn_tag({ remaining: p.viewsRemaining ?? 0, max: p.maxViews })}</span>
      {/if}
      {#if p.encrypted}
        <span class="tag e2ee-tag" title={m.mine_e2ee_tag_title()}>{m.mine_e2ee_tag()}</span>
      {/if}
      <span class="size">{p.sizeHuman}</span>
      <span class="age" title={p.createdStamp}>{p.ageHuman}</span>
      {#if p.hasExpiry}<span class="exp">exp {p.expiresHuman}</span>{/if}
    </li>
    {/each}
  </ul>
  {/if}
</section>
</Base>
