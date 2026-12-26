<script lang="ts">
  // The reveal dialog receives its token only from the creation action response.
  import { onMount } from 'svelte';
  import Base from '#lib/components/Base.svelte';
  import { copyButton, dialogCloser, openDialog } from '#lib/client/actions.ts';
  import { fmtDate, fmtMonthDay, initials, shortHash } from '#lib/format.ts';
  let { data, form = null } = $props();

  const id = $derived(data.base.identity);
  let revealDlg: HTMLDialogElement | undefined = $state();
  let revokeDlg: HTMLDialogElement | undefined = $state();
  let revokeAction = $state<string | undefined>(undefined);
  let revokeName = $state('—');
  let revokeMeta = $state('—');

  const metaFor = (t: { hash: string; lastUsed: Date | null }) =>
    `pst_•••••${shortHash(t.hash)}${t.lastUsed ? ` · last used ${fmtMonthDay(t.lastUsed)}` : ''}`;

  function openRevoke(t: { name: string; hash: string; lastUsed: Date | null }) {
    revokeAction = '/account/tokens/' + t.hash + '/delete';
    revokeName = (t.name ? t.name : 'untitled') || '—';
    revokeMeta = metaFor(t) || '—';
    openDialog(revokeDlg);
  }
  onMount(() => {
    const dialog = revealDlg;
    if (!dialog) return;
    openDialog(dialog);
    const clearReveal = () => { form = null; };
    dialog.addEventListener('close', clearReveal);
    return () => dialog.removeEventListener('close', clearReveal);
  });
</script>

<svelte:head><meta name="referrer" content={form?.token ? 'no-referrer' : 'same-origin'}></svelte:head>

{#snippet mobileTopbar()}
  <span class="topbar-slot left"></span>
  <span class="topbar-slot center"><span class="mt-title">Account</span></span>
  <span class="topbar-slot right">
    <a class="mt-link primary" href="/">Done</a>
  </span>
{/snippet}

<Base base={data.base} title="account" navActive="account" {mobileTopbar}>
<div class="account-shell">
  <div class="account-body">
    <div class="account-inner">

      <div class="account-header">
        <span class="avatar lg">{initials(id.username)}</span>
        <div class="who">
          <div class="name">{id.name ? id.name : id.username}</div>
          <div class="who-row">
            <span class="handle">@{id.username}</span>
            {#if id.email}<span class="sep">·</span><span>{id.email}</span>{/if}
            {#if id.isAdmin}<span class="sep">·</span><span>admin</span>{/if}
          </div>
        </div>
        <a class="btn" href="#profile">Edit profile</a>
      </div>

      <div class="section" id="profile">
        <div class="section-head">
          <div>
            <h2>Profile</h2>
            <div class="subtitle">Handle and email are sourced from your OAuth provider. Display name is yours.</div>
          </div>
        </div>
        <form method="post" action="/account/profile">
          <div class="profile-row">
            <label for="profile-name">Display name</label>
            <input id="profile-name" name="name" type="text"
                   value={id.name ? id.name : ''}
                   maxlength="120" placeholder="Your name">
          </div>
          <ul class="field-list" style="margin-top:0">
            <li><span class="label">Handle</span><span class="value mono">{id.username}</span></li>
            <li><span class="label">Email</span><span class="value">{id.email ? id.email : '—'}</span></li>
          </ul>
          <div class="profile-actions">
            <button type="submit" class="btn primary">Save profile</button>
          </div>
        </form>
      </div>

      <div class="section top" id="usage">
        <div class="section-head">
          <div>
            <h2>Usage</h2>
            <div class="subtitle">Derived from your account — no separate quota system today.</div>
          </div>
        </div>
        <div class="stats">
          <div class="stat">
            <div class="stat-label">Pastes</div>
            <div class="stat-value">{data.stats.pasteCount}</div>
            <div class="stat-sub">non-expired</div>
          </div>
          <div class="stat">
            <div class="stat-label">Storage</div>
            <div class="stat-value">{data.bytesUsedHuman}</div>
            <div class="stat-sub">across all blobs</div>
          </div>
          <div class="stat">
            <div class="stat-label">Tokens</div>
            <div class="stat-value">{data.stats.tokenCount}</div>
            <div class="stat-sub">{data.stats.tokenCount ? 'see below' : 'none yet'}</div>
          </div>
        </div>
      </div>

      <div class="section top" id="api-keys">
        <div class="section-head">
          <div>
            <h2>API keys</h2>
            <div class="subtitle">Used by agents and CLIs to create pastes on your behalf. Same tokens work for the MCP endpoint at <code>/mcp</code>.</div>
          </div>
          <form method="get" action="#new-token">
            <a class="btn primary" href="#new-token">
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <path d="M6 1.5v9M1.5 6h9"/>
              </svg>
              New key
            </a>
          </form>
        </div>

        <ul class="token-table">
          {#each data.tokens as t}
          <li>
            <div>
              <div class="name">{t.name ? t.name : 'untitled'}</div>
              <div class="meta">Created {fmtDate(t.createdAt)} · {t.expiresAt ? `Expires ${fmtDate(t.expiresAt)}` : 'Never expires'}</div>
            </div>
            <div class="hash" title={t.hash}>
              <span class="dim">pst_</span><span class="dim">•••••</span><span class="keep">{shortHash(t.hash)}</span>
            </div>
            <div class="scope" title={t.scopes.join(' + ')}>
              <span class="dot"></span>{t.scopes.join(' + ') || 'No scopes'}
            </div>
            <div class="last-used">{t.lastUsed ? `Last used ${fmtMonthDay(t.lastUsed)}` : 'Never used'}</div>
            <button type="button" class="revoke" title="Revoke"
                    data-revoke-token data-hash={t.hash} data-name={t.name ? t.name : 'untitled'}
                    data-meta={metaFor(t)} onclick={() => openRevoke(t)}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                stroke-linejoin="round">
                <path d="M3 4h10M6 4V2.5h4V4M5 4l.5 9a1.5 1.5 0 0 0 1.5 1.4h2a1.5 1.5 0 0 0 1.5-1.4L11 4"/>
              </svg>
            </button>
          </li>
          {:else}
          <li class="empty">No tokens yet. Create one below.</li>
          {/each}
        </ul>

        <form method="post" action="/account?/createToken" class="create-token" id="new-token">
          <label>
            <span>Token name</span>
            <input type="text" name="name" required placeholder="e.g. claude-mcp" autocomplete="off">
          </label>
          <label>
            <span>Expiry</span>
            <select class="select" name="expires_in">
              <option value="default">{data.tokenExpiryDays} days (default)</option>
              <option value="30d">30 days</option>
              <option value="1y">1 year</option>
              <option value="never">Never</option>
            </select>
          </label>
          <label>
            <span>Scopes</span>
            <select class="select" name="scopes">
              <option value="read,write">Read and write</option>
              <option value="read">Read only</option>
            </select>
          </label>
          <button type="submit" class="btn primary">Create token</button>
        </form>

        <div class="token-help">
          Keys are shown once on creation. Treat them like passwords. Use <code>Authorization: Bearer &lt;token&gt;</code> on the REST API and the same value on <code>/mcp</code>.
        </div>
      </div>

      {#if data.connectedApps.length}
      <div class="section top" id="connected-apps">
        <div class="section-head">
          <div>
            <h2>Connected apps</h2>
            <div class="subtitle">Agents and CLIs that have made a request with one of your tokens. Disconnect to revoke the token they're using.</div>
          </div>
        </div>
        <ul class="connected-apps">
          {#each data.connectedApps as t}
          <li>
            <div class="ca-icon">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                stroke-linejoin="round">
                <rect x="2" y="3" width="12" height="10" rx="1.5"/>
                <path d="M2 6h12"/>
              </svg>
            </div>
            <div class="ca-text">
              <div class="name">{t.name ? t.name : 'untitled'}</div>
              <div class="meta">MCP client · {t.lastUsed ? `last used ${fmtMonthDay(t.lastUsed)}` : 'never used'}</div>
            </div>
            <button type="button" class="ca-disconnect"
                    data-revoke-token data-hash={t.hash} data-name={t.name ? t.name : 'untitled'}
                    data-meta={metaFor(t)} onclick={() => openRevoke(t)}>
              Disconnect
            </button>
          </li>
          {/each}
        </ul>
      </div>
      {/if}

      <div class="section top danger-zone" id="danger">
        <div class="section-head">
          <div>
            <h2>Danger zone</h2>
            <div class="subtitle">Irreversible actions on your account.</div>
          </div>
        </div>
        <div class="danger-row">
          <div class="dz-text">
            <div class="name">Sign out</div>
            <div class="meta">End this session on this browser. API tokens stay valid until they expire or you revoke them above.</div>
          </div>
          <form action="/auth/logout" method="post">
            <button type="submit" class="btn danger">Sign out</button>
          </form>
        </div>
      </div>

    </div>
  </div>
</div>

{#if form?.token}
<dialog id="dlg-token-reveal" class="wide" data-autoshow bind:this={revealDlg} use:dialogCloser>
  <div class="dialog-head">
    <div class="dialog-eyebrow">
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
        <path d="M8 2l5 2v4c0 3.2-2.2 5.5-5 6.5-2.8-1-5-3.3-5-6.5V4z"/>
      </svg>
      One-shot
    </div>
    <h2 class="dialog-title">API key created</h2>
    <button type="button" class="dialog-close" data-dialog-close aria-label="Close">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>
    </button>
  </div>
  <div class="dialog-body">
    <p>This is the only time the full key is shown. Copy it now — we only store a hash, so we can't show it again.</p>
    <!-- svelte-ignore a11y_label_has_associated_control -->
    <label class="small">Key</label>
    <div class="reveal-key">
      <div class="key-value" id="reveal-key-value">{form?.token}</div>
      <button type="button" class="key-copy" data-copy-from="#reveal-key-value" use:copyButton>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <rect x="5" y="5" width="9" height="9" rx="1.5"/>
          <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/>
        </svg>
        Copy
      </button>
    </div>
    <div class="dialog-banner warn">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"/>
      </svg>
      <span>Treat this key like a password. Anyone with it can create and read pastes under your account.</span>
    </div>
  </div>
  <div class="dialog-foot">
    <span class="spacer"></span>
    <button type="button" class="btn primary" data-dialog-close>Done</button>
  </div>
</dialog>
{/if}

<dialog id="dlg-revoke-token" class="narrow" bind:this={revokeDlg} use:dialogCloser>
  <form method="post" id="revoke-token-form" action={revokeAction}>
    <div class="dialog-head">
      <div class="dialog-eyebrow danger">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"/>
        </svg>
        Destructive
      </div>
      <h2 class="dialog-title">Revoke this API key?</h2>
      <button type="button" class="dialog-close" data-dialog-close aria-label="Close">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>
      </button>
    </div>
    <div class="dialog-body">
      <p>Agents and CLIs using this key will start receiving <code>401 Unauthorized</code> immediately. This can't be undone.</p>
      <div class="token-mini">
        <div class="icon-tile">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
            <circle cx="6" cy="10" r="3"/>
            <path d="M8.5 8 14 2.5M11 4l1.5 1.5" stroke-linecap="round"/>
          </svg>
        </div>
        <div style="flex:1">
          <div class="name" data-revoke-name>{revokeName}</div>
          <div class="meta" data-revoke-meta>{revokeMeta}</div>
        </div>
      </div>
    </div>
    <div class="dialog-foot">
      <span class="spacer"></span>
      <button type="button" class="btn" data-dialog-close>Cancel</button>
      <button type="submit" class="btn danger">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 4h10M6 4V2.5h4V4M5 4l.5 9a1.5 1.5 0 0 0 1.5 1.4h2a1.5 1.5 0 0 0 1.5-1.4L11 4"/>
        </svg>
        Revoke key
      </button>
    </div>
  </form>
</dialog>
</Base>
