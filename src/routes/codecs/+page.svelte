<script lang="ts">
  // What this browser can play (paste#9, operator 2026-10-09: our own codec test page, in the
  // spirit of YouTube's original one). Asked of the browser itself on load -- MediaCapabilities,
  // else canPlayType -- so the answer is about this browser on this device, never a guess from
  // its name. A video's fallback links here with its own codecs as ?type=…, shown first.
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import Base from '#lib/components/Base.svelte';
  import { FORMATS, decodeInfo, type DecodeAnswer } from '#lib/client/playable.ts';

  let { data } = $props();
  type Row = { id: string; label: string; contentType: string; note: string; from?: boolean };
  const asked = $derived(page.url.searchParams.get('type') ?? '');
  const rows = $derived<Row[]>([
    ...(asked && asked.includes('codecs=')
      ? [{
          id: 'asked',
          label: 'The video you came from',
          contentType: asked,
          note: page.url.searchParams.get('label') ?? '',
          from: true,
        }]
      : []),
    ...FORMATS,
  ]);
  let answers = $state<Record<string, DecodeAnswer | null | undefined>>({});
  onMount(async () => {
    for (const r of rows) answers[r.id] = await decodeInfo(r.contentType);
  });
  const plays = $derived(FORMATS.filter((f) => answers[f.id]?.supported).map((f) => f.label));
  const not = $derived(FORMATS.filter((f) => answers[f.id] && !answers[f.id]!.supported).map((f) => f.label));
  const done = $derived(FORMATS.every((f) => answers[f.id] !== undefined));
  const yn = (v: boolean | null | undefined) => (v === undefined ? '…' : v === null ? '—' : v ? 'Yes' : 'No');
</script>

<Base base={data.base} title="What can this browser play?">
<section class="codecs-page">
  <h1>What can this browser play?</h1>
  <p class="codecs-lead">
    {#if !done}Asking this browser…{:else if not.length === 0}This browser plays every format below.{:else}This browser plays {plays.join(', ') || 'none of these'}, not {not.join(', ')}.{/if}
  </p>
  <table class="codecs">
    <thead><tr><th>Format</th><th>Plays</th><th>Smooth</th><th>Hardware</th></tr></thead>
    <tbody>
      {#each rows as r (r.id)}
        {@const a = answers[r.id]}
        <tr class:from={r.from} class:no={a && !a.supported}>
          <td><span class="c-name">{r.label}</span><small>{r.note}</small><code>{r.contentType}</code></td>
          <td class="c-yes">{a === undefined ? '…' : a === null ? 'Unknown' : a.supported ? 'Yes' : 'No'}</td>
          <td>{a?.supported ? yn(a.smooth) : '—'}</td>
          <td>{a?.supported ? yn(a.powerEfficient) : '—'}</td>
        </tr>
      {/each}
    </tbody>
  </table>
  <p class="codecs-foot">
    The answers come from this browser itself (<code>MediaCapabilities</code>, else <code>canPlayType</code>), so they hold for this browser on this device.
    "Hardware" means it can decode without heavy battery use. A video that doesn't play here can be downloaded and played elsewhere, or its owner can <a href="/convert/video-to-h264">convert it to H.264</a>.
  </p>
</section>
</Base>
