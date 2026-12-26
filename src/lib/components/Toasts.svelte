<script lang="ts">
  // Markup matches the element app.js built with innerHTML. The stack only
  // exists once the first toast is shown ("created lazily").
  import { toasts, dismissToast } from '#lib/client/toast.svelte.ts';
</script>

{#if toasts.length}
<div class="toast-stack">
  {#each toasts as t (t.key)}
    <div class="toast {t.tone}">
      <div class="stripe"></div>
      <div class="body">
        <div class="head">
          <span class="icon">
            {#if t.tone === 'success'}
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"
                stroke-linejoin="round">
                <path d="M3 8.5l3 3 7-7"/>
              </svg>
            {:else if t.tone === 'error'}
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                stroke-linejoin="round">
                <path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"/>
              </svg>
            {:else}
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
                <circle cx="8" cy="8" r="6"/>
                <circle cx="8" cy="5.5" r="0.8" fill="currentColor"/>
                <path d="M8 8v3.5"/>
              </svg>
            {/if}
          </span>
          <span class="title">{t.title || ''}</span>
          <button type="button" class="close" data-toast-close aria-label="Dismiss" onclick={() => dismissToast(t.key)}>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>
          </button>
        </div>
        <div class="desc">{#if typeof t.body === 'string'}{t.body}{/if}</div>
        {#if t.action}
          <div class="actions"><button type="button" data-toast-retry onclick={() => { dismissToast(t.key); t.onRetry?.(); }}>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
              <path d="M3 8a5 5 0 1 0 1.5-3.5M3 3v2.5h2.5"/>
            </svg>
            {t.action}
          </button></div>
        {/if}
      </div>
    </div>
  {/each}
</div>
{/if}
