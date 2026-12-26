<script lang="ts">
  // The before/after split (paste#42, design B): the original on the left, the result on the
  // right, a real range input (keyboard and screen readers) moving the cut between them.
  interface Tag {
    name: string;
    text: string;
  }
  interface Props {
    a: string | null;
    b: string | null;
    left: Tag;
    right: Tag | null;
    /** CSS aspect-ratio, "1600/1067". */
    ar: string;
    /** Zoomed 3× around this point (fractions of the picture), or not. */
    zoom?: [number, number] | null;
    pos: number;
    /** Shown instead of the pictures when there are none to show (not just not yet). */
    note?: string | null;
  }
  let { a, b, left, right, ar, zoom = null, pos = $bindable(50), note = null }: Props = $props();
</script>

{#snippet tag(t: Tag, side: 'l' | 'r')}
  <span class="tag {side}"><b>{t.name}</b>{t.text ? ` · ${t.text}` : ''}</span>
{/snippet}

{#if a && b}
  <div class="cv-split" class:pix={!!zoom} style="aspect-ratio:{ar}">
    <div class="stage" style={zoom ? `transform:scale(3);transform-origin:${zoom[0] * 100}% ${zoom[1] * 100}%` : ''}>
      <img class="a" src={a} alt="">
      <img class="b" src={b} alt="" style="clip-path:inset(0 0 0 {pos}%)">
    </div>
    <div class="handle" style="left:{pos}%"></div>
    {@render tag(left, 'l')}
    {@render tag(right ?? left, 'r')}
    <input type="range" min="0" max="100" bind:value={pos} aria-label="Compare original and result">
  </div>
{:else}
  <div class="cv-split cv-split-wait" style="aspect-ratio:{ar}">{note ?? 'Encoding in this browser…'}</div>
{/if}
