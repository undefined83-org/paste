<script lang="ts">
  import Base from '#lib/components/Base.svelte';
  import { fmtDate, fmtMonthDay, humanBytes, initials, shortHash } from '#lib/format.ts';
  let { data } = $props();
  const a = $derived(data.agent);
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left">
    <a class="mt-link" href="/agents" aria-label="Back to agents">
      <svg width="11" height="14" viewBox="0 0 11 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 1L2 7l7 6"/>
      </svg>
      Agents
    </a>
  </span>
  <span class="topbar-slot center"><span class="mt-title">{a.name}</span></span>
  <span class="topbar-slot right"></span>
{/snippet}

<Base base={data.base} title={data.pageTitle} navActive="account" navPage="agents" {mobileTopbar}>
<div class="roles-page">
  <div class="roles-inner">

    <a class="agent-back" href="/agents">
      <svg width="9" height="14" viewBox="0 0 9 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M7 1L2 7l5 6"/>
      </svg>
      Agents
    </a>

    <div class="agent-detail-head">
      <span class="agent-avatar xl">{initials(a.name)}<span class="badge" title="Agent">⌘</span></span>
      <div class="agent-id">
        <div class="row">
          <h1 class="agent-name mono">{a.name}</h1>
          <span class="agent-pill">Agent</span>
          <span class="sep">·</span>
          <span class="op mono">@{data.base.identity.username}</span>
        </div>
        <p class="agent-desc">{a.description}</p>
      </div>
      <div class="agent-detail-actions">
        <a class="btn" href="/account#api-keys">Manage keys</a>
        <a class="btn primary" href="/account#new-token">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M6 1.5v9M1.5 6h9"/>
          </svg>
          New key
        </a>
      </div>
    </div>

    <div class="agent-stats wide">
      <div><span class="k">Keys</span><span class="v mono">{a.keyCount}</span></div>
      <div><span class="k">Created</span><span class="v mono">{fmtDate(a.createdAt)}</span></div>
      <div><span class="k">Last used</span><span class="v mono">{a.lastUsedHum}</span></div>
      <div><span class="k">Kind</span><span class="v mono">{a.kind}</span></div>
    </div>

    <section class="mod-section">
      <div class="mod-section-head">
        <div>
          <h2>API key</h2>
          <p>This agent's bearer token. Rotate by minting a new key on /account and revoking the old one.</p>
        </div>
      </div>
      <ul class="agent-keys">
        <li>
          <div class="kname">
            <div class="name mono">{a.name}</div>
            <div class="meta">Created {fmtDate(a.createdAt)} · {a.expiresAt ? `Expires ${fmtDate(a.expiresAt)}` : 'Never expires'}</div>
          </div>
          <div class="hash" title={a.hash}>
            <span class="dim">pst_</span><span class="dim">•••••</span><span class="keep">{shortHash(a.hash)}</span>
          </div>
          <div class="scope" title={a.scopes.join(' + ')}>
            <span class="dot"></span>{a.scopes.join(' + ') || 'No scopes'}
          </div>
          <div class="last-used">{a.lastUsedHum}</div>
        </li>
      </ul>
    </section>

    <section class="mod-section">
      <div class="mod-section-head">
        <div>
          <h2>Pastes by @{data.base.identity.username}</h2>
          <p>Until per-paste agent attribution lands, this section shows your full paste list — the agent's own pastes are a subset.</p>
        </div>
        <a class="open-link" href="/mine">Open my pastes →</a>
      </div>
      {#if data.pastes.length}
      <ul class="mod-pastes">
        {#each data.pastes as p}
        <li>
          <div class="row-main">
            <a class="title" href="/{p.id}">{p.filename ? p.filename : p.id}</a>
            <div class="row-meta">
              <span class="slug mono">{data.base.publicHost}/{p.id}</span>
            </div>
          </div>
          <span class="vis-pill vis-{p.visibility}">
            {#if p.visibility === 'public'}
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
                <circle cx="8" cy="8" r="6"/>
                <path d="M2 8h12M8 2c1.8 2 2.7 4 2.7 6S9.8 12 8 14M8 2c-1.8 2-2.7 4-2.7 6S6.2 12 8 14"/>
              </svg>
            {:else if p.visibility === 'private'}
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                stroke-linejoin="round">
                <rect x="3" y="7" width="10" height="7" rx="1.5"/>
                <path d="M5 7V5a3 3 0 0 1 6 0v2"/>
              </svg>
            {:else}
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                stroke-linejoin="round">
                <path d="M9 5.5h2.5a3 3 0 1 1 0 6H9M7 11H4.5a3 3 0 1 1 0-6H7M5.5 8.5h5"/>
              </svg>
            {/if}
            {p.visibility}
          </span>
          <span class="row-size mono">{humanBytes(p.size)}</span>
          <span class="row-age mono">{fmtMonthDay(p.createdAt)}</span>
        </li>
        {/each}
      </ul>
      {:else}
      <div class="mod-empty">
        <span>No pastes yet.</span>
      </div>
      {/if}
    </section>

  </div>
</div>
</Base>
