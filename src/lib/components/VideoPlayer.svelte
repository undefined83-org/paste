<script lang="ts">
  // A video that explains itself when this browser cannot show it (paste#9, operator 2026-10-09:
  // option B, nothing extra while it plays). Before playing, the browser is asked about the exact
  // codecs probed at upload; if it says no, the player is replaced by an explanation, Download and
  // a link to /codecs. A browser that says yes and still draws nothing (sound over black, which
  // fires no error) is caught when the metadata reports no picture, or no frame arrives soon
  // after playing starts. A video with an H.264 copy (paste#9) plays the copy instead, with a
  // line saying so and a link to the original.
  import { onMount } from 'svelte';
  import { playable } from '#lib/client/playable.ts';

  type Media = { contentType?: string; label?: string; width?: number; height?: number };
  let {
    src,
    type = '',
    media = null,
    downloadHref,
    autoplay = false,
    preload = 'metadata',
    copy = null,
  }: {
    src: string;
    type?: string;
    media?: Media | null;
    downloadHref: string;
    autoplay?: boolean;
    preload?: 'metadata' | 'auto' | 'none';
    copy?: string | null;
  } = $props();

  let mode = $state<'video' | 'unplayable' | 'copy'>('video');
  /** The original can't play here: its H.264 copy if there is one, else the explanation. */
  const cannot = () => (mode = copy ? 'copy' : 'unplayable');
  let el: HTMLVideoElement | undefined = $state();

  onMount(() => {
    let live = true;
    void playable(media?.contentType, media?.width, media?.height).then((r) => {
      if (live && r === 'no') cannot();
    });
    return () => { live = false; };
  });

  // Only when the upload probe found a picture: an audio-only file has none by design.
  const hasPicture = $derived((media?.width ?? 0) > 0);
  function metadata() {
    // A video track that cannot be decoded reports no size.
    if (el && hasPicture && el.videoWidth === 0 && mode === 'video') cannot();
  }
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  function playing() {
    if (!el || !hasPicture || !('requestVideoFrameCallback' in el)) return;
    let drawn = false;
    el.requestVideoFrameCallback(() => { drawn = true; });
    clearTimeout(frameTimer);
    frameTimer = setTimeout(() => { if (!drawn && el && !el.paused && mode === 'video') { el.pause(); cannot(); } }, 2500);
  }
  $effect(() => () => clearTimeout(frameTimer));

  const what = $derived(media?.label ?? 'This video’s format');
  const check = $derived(
    media?.contentType
      ? `/codecs?type=${encodeURIComponent(media.contentType)}${media.label ? `&label=${encodeURIComponent(media.label)}` : ''}`
      : '/codecs',
  );
</script>

{#if mode === 'unplayable'}
  <div class="video-unplayable" role="status">
    <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
      stroke-linejoin="round" aria-hidden="true">
      <rect x="1.5" y="3" width="13" height="10" rx="1.5"/>
      <path d="M2 2l12 12"/>
    </svg>
    <p class="vu-title">This browser can't play this video</p>
    <p class="vu-body">{what} isn't supported here. Download it to watch it in another player, or open it in a browser that supports it.</p>
    <div class="vu-actions">
      <a class="btn primary" href={downloadHref} data-sveltekit-reload>Download</a>
      <a class="btn" href={check}>What can this browser play?</a>
    </div>
  </div>
{:else if mode === 'copy'}
  <!-- svelte-ignore a11y_media_has_caption -->
  <video controls playsinline {autoplay} {preload}>
    <source src={copy} type="video/mp4">
    Your browser doesn't support inline video. <a href={downloadHref} data-sveltekit-reload>Download it</a> instead.
  </video>
  <p class="video-copy-note">
    Playing the H.264 copy: this browser can't play {media?.label ?? 'the original'}. <a href={downloadHref} data-sveltekit-reload>Download the original</a>
  </p>
{:else}
  <!-- svelte-ignore a11y_media_has_caption -->
  <video bind:this={el} controls playsinline {autoplay} {preload} onloadedmetadata={metadata} onplaying={playing}>
    <!-- With a copy, the original is typed with its codecs so a browser that can't decode it
         takes the copy; without one, the plain type, as before. -->
    <source {src} type={(copy && media?.contentType) || type || undefined}>
    {#if copy}<source src={copy} type="video/mp4">{/if}
    Your browser doesn't support inline video. <a href={downloadHref} data-sveltekit-reload>Download it</a> instead.
  </video>
{/if}
