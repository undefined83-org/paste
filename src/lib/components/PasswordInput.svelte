<script lang="ts">
  // The password field (paste#13): key, masked input, Show/Hide toggle.
  // Used by the create form, the password card and the owner's Change box.
  import KeyIcon from './KeyIcon.svelte';

  interface Props {
    value?: string;
    name?: string;
    label: string;
    placeholder?: string;
    autocomplete?: 'new-password' | 'current-password' | 'off';
    invalid?: boolean;
    disabled?: boolean;
    autofocus?: boolean;
    required?: boolean;
    /** Render as <label> (whole field focuses the input) or <div>. */
    tag?: 'label' | 'div';
  }
  let {
    value = $bindable(''),
    name,
    label,
    placeholder = '',
    autocomplete = 'new-password',
    invalid = false,
    disabled = false,
    autofocus = false,
    required = false,
    tag = 'div',
  }: Props = $props();

  let show = $state(false);
</script>

<svelte:element this={tag} class="pw-field" class:invalid class:disabled>
  <span class="pw-key"><KeyIcon /></span>
  <!-- svelte-ignore a11y_autofocus -->
  <input type={show ? 'text' : 'password'} class="pw-input" {name} {placeholder} {autocomplete} {disabled} {autofocus} {required}
         aria-label={label} aria-invalid={invalid ? 'true' : undefined}
         spellcheck="false" autocapitalize="off" bind:value>
  <button type="button" class="pw-icon" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show ? 'true' : 'false'}
          title={show ? 'Hide' : 'Show'} {disabled} onclick={(e) => { e.preventDefault(); show = !show; }}>
    {#if show}
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
        <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/>
        <circle cx="8" cy="8" r="2"/>
        <path d="M2.5 2.5l11 11"/>
      </svg>
    {:else}
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/>
        <circle cx="8" cy="8" r="2"/>
      </svg>
    {/if}
  </button>
</svelte:element>
