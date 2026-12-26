<script lang="ts">
  // Compact 32x32 tap-target '?' info popover (16x16 visual badge).
  // Keeps explanatory text behind '?' instead of inline banners.
  interface Props {
    label: string;
    text: string;
  }
  let { label, text }: Props = $props();

  const tipId = $props.id();
  let open = $state(false);
  let wrap: HTMLSpanElement | undefined = $state();
  let btn: HTMLButtonElement | undefined = $state();

  function toggle(e: MouseEvent) {
    e.preventDefault();
    open = !open;
  }

  function onDocClick(e: MouseEvent) {
    if (open && wrap && !wrap.contains(e.target as Node)) open = false;
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      open = false;
      btn?.focus();
    }
  }
</script>

<svelte:document onclick={onDocClick} onkeydown={onKeydown} />

<span class="info-tip" bind:this={wrap}>
  <button
    type="button"
    class="info-tip-btn"
    aria-label={label}
    aria-expanded={open ? 'true' : 'false'}
    aria-controls={tipId}
    bind:this={btn}
    onclick={toggle}
  >
    <span class="info-tip-dot" aria-hidden="true">
      <svg
        width="9"
        height="9"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M4.2 4.3a1.9 1.9 0 0 1 3.7.6c0 1.2-1.9 1.4-1.9 2.6" />
        <circle cx="6" cy="9.9" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    </span>
  </button>
  {#if open}
    <span id={tipId} role="tooltip" class="info-tip-pop">{text}</span>
  {/if}
</span>
