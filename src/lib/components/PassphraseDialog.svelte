<script lang="ts">
  // Generated passphrase, shown once (paste#13): after publishing with
  // Generate, and after the owner resets a generated passphrase. Same native
  // <dialog> pattern as the API-key reveal on /account, but the phrase never
  // travels in a URL: the caller hands it over in memory.
  import { copyButton, dialogCloser, openDialog } from '#lib/client/actions.ts';
  import KeyIcon from './KeyIcon.svelte';

  interface Props {
    /** Full short link (copied). */
    link: string;
    /** host/id as shown. */
    linkLabel: string;
    /** The passphrase; the dialog opens whenever this becomes non-empty. */
    phrase: string;
    /** "Use my own passphrase…" (owner Change); omitted hides the button. */
    onOwn?: () => void;
    /** Extra footer link, e.g. "Open paste" when shown before navigating. */
    href?: string;
    onclose?: () => void;
  }
  let { link, linkLabel, phrase, onOwn, href, onclose }: Props = $props();

  let dlg: HTMLDialogElement | undefined = $state();
  $effect(() => {
    if (phrase && dlg && !dlg.open) openDialog(dlg);
  });
  const both = $derived(`${link}\nPassphrase: ${phrase}`);
</script>

<dialog id="dlg-passphrase" class="wide" bind:this={dlg} use:dialogCloser onclose={() => onclose?.()}>
  <div class="dialog-head">
    <div class="dialog-eyebrow warn">
      <KeyIcon />
      Shown once
    </div>
    <h2 class="dialog-title">Share the link and the passphrase</h2>
    <button type="button" class="dialog-close" data-dialog-close aria-label="Close">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>
    </button>
  </div>
  <div class="dialog-body">
    <p>This paste opens only with this passphrase. It isn't stored anywhere readable, so copy it now; you can reset it later but not see it again.</p>
    <div class="pw-reveal">
      <div class="pw-reveal-row">
        <span class="k">Link</span>
        <code>{linkLabel}</code>
        <button type="button" class="btn small" data-copy-value={link} use:copyButton><span>Copy</span></button>
      </div>
      <div class="pw-reveal-row">
        <span class="k">Passphrase</span>
        <code class="pw-phrase" id="pw-reveal-phrase">{phrase}</code>
        <button type="button" class="btn small" data-copy-value={phrase} use:copyButton><span>Copy</span></button>
      </div>
    </div>
    <p class="pw-note">Send them through different channels when you can: the link in the issue, the passphrase in a direct message.</p>
  </div>
  <div class="dialog-foot">
    {#if onOwn}
      <button type="button" class="btn" data-dialog-close onclick={() => onOwn?.()}>Use my own passphrase…</button>
    {/if}
    {#if href}
      <a class="btn" {href}>Open paste</a>
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn primary" data-copy-value={both} use:copyButton><span>Copy link and passphrase</span></button>
  </div>
</dialog>
