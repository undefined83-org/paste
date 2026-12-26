<script lang="ts">
  // Local browser decryption viewer for AES-256-GCM pastes (paste#40).
  // Reads #k=... from window.location.hash on mount; never sends the key to
  // the server. Falls back to an inline key-input card matching .pw-gate-card.
  import { onMount } from 'svelte';
  import {
    decryptPayload,
    extractKeyInput,
    parseKeyHash,
    type EncryptedPayload,
  } from '#lib/client/e2ee.ts';
  import CodeViewer from './CodeViewer.svelte';
  import KeyIcon from './KeyIcon.svelte';
  import PasswordInput from './PasswordInput.svelte';
  import * as m from '#lib/paraglide/messages.js';

  interface Props {
    envelope: string;
    pasteId: string;
    shortLink: string;
    shortHost: string;
    onDecrypted?: (payload: EncryptedPayload, fullUrl: string) => void;
  }
  let { envelope, pasteId, shortLink, shortHost, onDecrypted }: Props = $props();

  let status = $state<'loading' | 'ready' | 'missing' | 'error'>('loading');
  let decrypted = $state<EncryptedPayload | null>(null);
  let keyInput = $state('');
  let busy = $state(false);
  let activeUrl = $state('');

  async function tryDecrypt(rawKey: string, updateHash: boolean) {
    busy = true;
    try {
      const payload = await decryptPayload(envelope, rawKey);
      decrypted = payload;
      status = 'ready';
      if (updateHash && typeof window !== 'undefined' && window.history?.replaceState) {
        window.history.replaceState(null, '', '#k=' + encodeURIComponent(rawKey));
      }
      const url = typeof window !== 'undefined' ? window.location.href : `${shortLink}#k=${rawKey}`;
      activeUrl = url;
      onDecrypted?.(payload, url);
    } catch {
      decrypted = null;
      status = 'error';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    const run = () => {
      const hashKey = parseKeyHash(window.location.hash);
      if (!hashKey) {
        decrypted = null;
        status = 'missing';
        return;
      }
      void tryDecrypt(hashKey, false);
    };
    run();
    window.addEventListener('hashchange', run);
    return () => window.removeEventListener('hashchange', run);
  });

  async function submitKey(e: SubmitEvent) {
    e.preventDefault();
    const extracted = extractKeyInput(keyInput);
    if (!extracted || busy) return;
    await tryDecrypt(extracted, true);
  }
</script>

{#if status === 'ready' && decrypted}
  <CodeViewer
    body={decrypted.content}
    language={decrypted.language ?? ''}
    filename={decrypted.filename ?? ''}
    shortLink={activeUrl || shortLink}
    preserveHash
  />
{:else if status === 'loading'}
  <p class="e2ee-loading">{m.e2ee_decrypting()}</p>
{:else}
  <section class="pw-gate-card e2ee-key-card">
    <div class="pw-gate-icon"><KeyIcon size={20} /></div>
    <div class="state-eyebrow">{m.e2ee_key_eyebrow()}</div>
    <h2 class="state-title">{m.e2ee_key_title()}</h2>
    <p class="state-body"><code>{shortHost}/{pasteId}</code></p>
    <form class="pw-gate-form" onsubmit={submitKey}>
      <PasswordInput
        tag="label"
        bind:value={keyInput}
        label={m.e2ee_key_input_label()}
        placeholder={m.e2ee_key_placeholder()}
        autocomplete="off"
        invalid={status === 'error'}
        required
      />
      {#if status === 'error'}
        <p class="pw-error" role="alert">{m.e2ee_key_wrong()}</p>
      {:else}
        <p class="pw-note">{m.e2ee_key_missing()}</p>
      {/if}
      <button type="submit" class="btn primary pw-unlock" disabled={busy || keyInput.trim() === ''}>
        {m.e2ee_key_submit()}
      </button>
    </form>
    <p class="pw-note">{m.e2ee_key_note()}</p>
  </section>
{/if}
