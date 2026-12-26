<script lang="ts">
  import Base from '#lib/components/Base.svelte';
  import { fmtDate, initials } from '#lib/format.ts';
  let { data } = $props();
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Agents</span></span>
  <span class="topbar-slot right"></span>
{/snippet}

<Base base={data.base} title="agents" navActive="account" navPage="agents" {mobileTopbar}>
<div class="roles-page">
  <div class="roles-inner">

    <div class="roles-head">
      <div>
        <h1>Agents</h1>
        <p>Sub-identities that create pastes on your behalf. Each agent holds one API key; revoke a key to log the agent out everywhere it was using it.</p>
      </div>
      <a class="btn primary" href="/account#new-token">
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M6 1.5v9M1.5 6h9"/>
        </svg>
        New agent
      </a>
    </div>

    {#if data.agents.length}
    <div class="agent-grid">
      {#each data.agents as a}
      <a class="agent-card" href="/agents/{a.slug}">
        <div class="agent-card-head">
          <span class="agent-avatar lg">{initials(a.name)}<span class="badge" title="Agent">⌘</span></span>
          <div class="agent-id">
            <div class="row">
              <span class="agent-name mono">{a.name}</span>
              <span class="agent-pill">Agent</span>
            </div>
            <div class="agent-desc">{a.description}</div>
          </div>
        </div>
        <div class="agent-stats">
          <div><span class="k">Keys</span><span class="v mono">{a.keyCount}</span></div>
          <div><span class="k">Created</span><span class="v mono">{fmtDate(a.createdAt)}</span></div>
          <div><span class="k">Last used</span><span class="v mono">{a.lastUsedHum}</span></div>
        </div>
        <div class="agent-card-foot">
          <span class="kind">{a.kind}</span>
          <span class="open">View detail →</span>
        </div>
      </a>
      {/each}
      <a class="agent-card-empty" href="/account#new-token">
        <svg width="20" height="20" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <path d="M6 1.5v9M1.5 6h9"/>
        </svg>
        <span class="title">Add another agent</span>
        <span class="meta">One per integration or tool.</span>
      </a>
    </div>
    {:else}
    <div class="mod-empty">
      <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <rect x="2" y="3" width="12" height="10" rx="1.5"/>
        <path d="M2 6h12"/>
      </svg>
      <span>You haven't issued any keys yet. Each key you mint will appear here as an agent.</span>
      <a class="btn primary" href="/account#new-token">Mint your first key</a>
    </div>
    {/if}

  </div>
</div>
</Base>
