<script lang="ts">
  import Base from '#lib/components/Base.svelte';
  import { fmtMonthDay, humanBytes, initials } from '#lib/format.ts';
  import { toast } from '#lib/client/toast.svelte.ts';
  let { data } = $props();

  async function saveLivePages(e: Event) {
    const box = e.currentTarget as HTMLInputElement;
    const on = box.checked;
    const body = new FormData(box.form!);
    box.disabled = true;
    let ok = false;
    try {
      const r = await fetch('/moderate/live-pages', { method: 'POST', body });
      ok = r.ok;
    } catch {
      /* network error handled by the error toast below */
    }
    box.disabled = false;
    if (ok) { toast({ tone: 'success', title: on ? 'Live pages on' : 'Live pages off' }); return; }
    box.checked = !on;
    toast({ tone: 'error', title: "Couldn't save" });
  }
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Moderation</span></span>
  <span class="topbar-slot right"></span>
{/snippet}

<Base base={data.base} title="moderation" navActive="" navPage="moderate" {mobileTopbar}>
<div class="roles-page">
  <div class="roles-inner">

    <div class="roles-head">
      <div>
        <h1>Moderation</h1>
        <p>All public pastes, user reports, and operator suspensions. Admin role active.</p>
      </div>
      <span class="admin-badge">
        <span class="dot"></span>Admin
      </span>
    </div>

    <section class="mod-section">
      <div class="mod-section-head"><div><h2>Live pages</h2></div></div>
      <form method="POST" action="/moderate/live-pages">
        <label class="lp-switch"><input type="checkbox" role="switch" name="enabled" value="true" checked={data.livePagesEnabled} onchange={saveLivePages}><span class="lp-track" aria-hidden="true"></span><span class="lp-switch-text">Run HTML pages</span></label>
        <noscript><button class="btn small" type="submit">Save</button></noscript>
      </form>
    </section>

    <div class="mod-tabs">
      <span class="mod-tab">
        Reports
        <span class="count danger">{data.reportsCount}</span>
      </span>
      <span class="mod-tab active">
        Public feed
        <span class="count">{data.pastesCount}</span>
      </span>
      <span class="mod-tab">
        Users
        <span class="count">{data.usersCount}</span>
      </span>
      <span class="mod-tab">Audit log</span>
    </div>

    <section class="mod-section">
      <div class="mod-section-head">
        <div>
          <h2>Open reports</h2>
          <p>No reports submitted yet. The reports queue lights up once paste-level flagging ships — schema follow-up.</p>
        </div>
      </div>
      <div class="mod-empty">
        <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M5.5 9c.7.8 1.6 1.3 2.5 1.3S9.8 9.8 10.5 9"/></svg>
        <span>The queue is empty.</span>
      </div>
    </section>

    <section class="mod-section">
      <div class="mod-section-head">
        <div>
          <h2>Public feed</h2>
          <p>Everything currently visible to anonymous viewers. Newest first.</p>
        </div>
        <div class="segmented" aria-hidden="true">
          <span class="seg active">Recent</span>
          <span class="seg">Views</span>
          <span class="seg">Flagged</span>
        </div>
      </div>
      {#if data.publicPastes.length}
      <ul class="mod-pastes">
        {#each data.publicPastes as p}
        <li>
          <div class="row-main">
            <a class="title" href="/{p.id}">{p.filename ? p.filename : p.id}</a>
            <div class="row-meta">
              <span class="slug mono">{data.base.publicHost}/{p.id}</span>
              {#if p.ownerName}<span class="sep">·</span><span class="who">by <span class="mono">@{p.ownerName}</span></span>{/if}
            </div>
          </div>
          <span class="vis-pill vis-public">
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c1.8 2 2.7 4 2.7 6S9.8 12 8 14M8 2c-1.8 2-2.7 4-2.7 6S6.2 12 8 14"/></svg>
            public
          </span>
          <span class="row-size mono">{humanBytes(p.size)}</span>
          <span class="row-flags mono">—</span>
          <span class="row-age mono">{fmtMonthDay(p.createdAt)}</span>
        </li>
        {/each}
      </ul>
      {:else}
      <div class="mod-empty">
        <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>
        <span>No public pastes yet.</span>
      </div>
      {/if}
    </section>

    <section class="mod-section">
      <div class="mod-section-head">
        <div>
          <h2>Operators</h2>
          <p>Every account on this server. Suspend / reinstate actions arrive with the suspend column on <code>users</code>.</p>
        </div>
        <span class="search-stub mono">handle, email, or paste id…</span>
      </div>
      {#if data.operators.length}
      <ul class="mod-users">
        {#each data.operators as u}
        <li>
          <div class="user-id">
            <span class="avatar sm">{initials(u.username)}</span>
            <div>
              <div class="name mono">@{u.username}</div>
              <div class="meta">{u.email ? u.email : '—'}</div>
            </div>
          </div>
          <span class="user-status active">
            <span class="dot"></span>active
          </span>
          {#if u.isAdmin}
          <span class="user-role">admin</span>
          {:else}
          <span class="user-role muted">operator</span>
          {/if}
          <span class="user-actions">
            <button type="button" class="btn small" disabled title="Suspend — schema work pending">Suspend</button>
          </span>
        </li>
        {/each}
      </ul>
      {:else}
      <div class="mod-empty">
        <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="6" r="3"/><path d="M2 14c1-3 3-4.5 6-4.5s5 1.5 6 4.5"/></svg>
        <span>No accounts yet.</span>
      </div>
      {/if}
    </section>

  </div>
</div>
</Base>
