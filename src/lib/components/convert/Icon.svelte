<script lang="ts">
  // The convert pages' icons (paste#42), drawn as the design draws them.
  type Name = 'lock' | 'link' | 'globe' | 'dl' | 'warn' | 'ok' | 'x' | 'back' | 'file' | 'image' | 'audio' | 'video' | 'up' | 'paste';
  let { name }: { name: Name } = $props();
</script>

{#if name === 'lock'}
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
    <rect x="3" y="7" width="10" height="7" rx="1.5"/>
    <path d="M5 7V5a3 3 0 0 1 6 0v2"/>
  </svg>
{:else if name === 'link'}
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M6.5 9.5l3-3M7 5.5h2a2.5 2.5 0 0 1 0 5H7M9 10.5H7a2.5 2.5 0 0 1 0-5h2"/>
  </svg>
{:else if name === 'globe'}
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
    <circle cx="8" cy="8" r="6"/>
    <path d="M2 8h12M8 2c2 1.6 3 3.6 3 6s-1 4.4-3 6c-2-1.6-3-3.6-3-6s1-4.4 3-6z"/>
  </svg>
{:else if name === 'dl'}
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M8 2v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/>
  </svg>
{:else if name === 'warn'}
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M8 2 1.5 13.5h13z"/>
    <path d="M8 6.5v3.2M8 11.6v.1"/>
  </svg>
{:else if name === 'ok'}
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M3 8.5l3 3 7-7"/>
  </svg>
{:else if name === 'x'}
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8"/>
  </svg>
{:else if name === 'back'}
  <svg width="11" height="14" viewBox="0 0 11 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M9 1L2 7l7 6"/>
  </svg>
{:else if name === 'file'}
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
    <path d="M3 1.5h7l3 3v10H3z"/>
    <path d="M10 1.5V4.5h3"/>
  </svg>
{:else if name === 'image'}
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true">
    <rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/>
    <circle cx="5.5" cy="6" r="1.2"/>
    <path d="M2 12l4-4 3 3 2-2 3.5 3.5"/>
  </svg>
{:else if name === 'audio'}
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
    <path d="M3 8v4M6 5v10M9 7v6M12 3v14M15 6v8M18 9v2"/>
  </svg>
{:else if name === 'video'}
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true">
    <rect x="1.5" y="3.5" width="9.5" height="9" rx="1.5"/>
    <path d="M11 7l3.5-2v6L11 9z"/>
  </svg>
{:else if name === 'up'}
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M8 13V3M4 6.5 8 3l4 3.5M2.5 14h11"/>
  </svg>
{:else if name === 'paste'}
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <path d="M10.5 7.5 6.8 11.2a2 2 0 0 1-2.8-2.8l5-5a1.3 1.3 0 0 1 1.9 1.9L6 10.2"/>
  </svg>
{/if}
