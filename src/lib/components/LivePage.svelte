<script lang="ts">
  import { wholeDocument, LIVE_CAP } from '#lib/live.ts';
  import { frameMessage, pageHeight } from '#lib/client/live.ts';
  let { source, src, previewDocument, enabled = false, canEnable = false, onenable }: {
    source: string; src?: string; previewDocument?: string; enabled?: boolean; canEnable?: boolean; onenable?: () => Promise<void>;
  } = $props();
  let showSource = $state(false);
  let failure = $state('');
  let attempt = $state(0);
  let height = $state(480);
  let wide = $state(false);
  let frame: HTMLIFrameElement | undefined = $state();
  const eligible = $derived(wholeDocument(source));
  const large = $derived(new TextEncoder().encode(source).length > LIVE_CAP);
  const darkAware = $derived(/<meta\b(?=[^>]*\bname=[\"']color-scheme[\"'])(?=[^>]*\bcontent=[\"'][^\"']*\blight\b[^\"']*\bdark\b)[^>]*>/i.test(source));
  const running = $derived(enabled && eligible && !showSource && !failure);
  function fresh() { failure = ''; height = 480; wide = false; attempt += 1; }
  function switchSource() { showSource = !showSource; fresh(); }

  $effect(() => {
    const f = frame;
    if (!f) return;
    let ready = false;
    let everReady = false;
    let navigation: ReturnType<typeof setTimeout> | undefined;
    const media = matchMedia('(prefers-color-scheme: dark)');
    const theme = () => {
      const setting = document.documentElement.dataset.theme;
      const dark = setting === 'dark' || (!setting && media.matches);
      f.style.colorScheme = darkAware && dark ? 'dark' : 'light';
      f.style.background = darkAware ? 'transparent' : '#fff';
      if (darkAware) f.contentWindow?.postMessage({ pasteTheme: dark ? 'dark' : 'light' }, '*');
    };
    theme();
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    media.addEventListener('change', theme);
    const timer = setTimeout(() => { if (!ready) failure = "Page didn't run"; }, 6000);
    const message = (e: MessageEvent) => {
      const m = frameMessage(e, f.contentWindow);
      if (!m) return;
      if (m.t === 'ready') { theme(); ready = true; everReady = true; clearTimeout(timer); clearTimeout(navigation); if (m.empty === true) failure = 'Page is blank'; }
      if (m.t === 'size') { height = pageHeight(m.h); wide = m.wide === true; }
      if (m.t === 'left') failure = 'Page tried to leave';
    };
    const probe = () => f.contentWindow?.postMessage({ pasteProbe: 1 }, '*');
    const load = () => { ready = false; probe(); if (everReady) navigation = setTimeout(() => { if (!ready) failure = 'Page tried to leave'; }, 300); };
    window.addEventListener('message', message);
    f.addEventListener('load', load);
    probe();
    return () => { observer.disconnect(); media.removeEventListener('change', theme); clearTimeout(timer); clearTimeout(navigation); window.removeEventListener('message', message); f.removeEventListener('load', load); };
  });
</script>

<div class="lp-doc" data-live={enabled && eligible ? 'on' : 'off'}>
{#if enabled && eligible}
  <div class="lp" class:is-wide={wide}>
    <aside class="lp-spine" aria-label="Page controls"><div class="lp-grip">
      <button type="button" class="lp-src" aria-pressed={showSource} onclick={switchSource}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4L2 8l4 4M10 4l4 4-4 4"/></svg>
        <span class="lp-label">Source</span>
      </button>
    </div></aside>
    <div class="lp-stage">
      {#if running}
        {#key attempt}
          <iframe bind:this={frame} class="lp-frame" title="Live page" {src} srcdoc={previewDocument} sandbox="allow-scripts" referrerpolicy="no-referrer" {height}></iframe>
        {/key}
        <noscript><pre class="code"><code>{source}</code></pre></noscript>
      {:else}
        {#if failure && !showSource}
          <div class="lp-note" role="status"><p class="lp-note-t">{failure}</p><button type="button" class="btn small" onclick={fresh}>Try again</button></div>
        {/if}
        <div class="lp-code"><pre class="code"><code>{source}</code></pre></div>
      {/if}
    </div>
  </div>
{:else}
  {#if enabled && large}<div class="lp-note" role="status"><p class="lp-note-t">Page too large</p></div>{/if}
  <div class="lp-source"><div class="lp-source-row">
    <pre class="code"><code>{source}</code></pre>
    {#if canEnable && eligible}
      <button type="button" class="lp-wake" onclick={onenable}>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg><span class="lp-label">Run as page</span>
      </button>
    {/if}
  </div></div>
{/if}
</div>
