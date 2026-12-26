<script lang="ts">
  // Enhanced code/text viewer: clickable line numbers (#L / #Lstart-Lend),
  // colorized unified diffs, and a Lines | Tree toggle for valid JSON pastes.
  // Renders a plain <pre class="code"> during SSR so large pastes keep HTML
  // element counts and byte budgets minimal, then progressively enhances.
  import { onMount, tick } from 'svelte';
  import {
    MAX_ENHANCED_LINES,
    classifyDiffLine,
    formatLineHash,
    isUnifiedDiff,
    parseLineHash,
    splitCodeLines,
    tryParseJsonTree,
    type LineRange,
  } from '#lib/client/code-view.ts';
  import { toast } from '#lib/client/toast.svelte.ts';
  import * as m from '#lib/paraglide/messages.js';
  import JsonTreeNode from './JsonTreeNode.svelte';

  interface Props {
    body: string;
    language: string;
    filename: string;
    shortLink: string;
    preserveHash?: boolean;
  }
  let { body, language, filename, shortLink, preserveHash = false }: Props = $props();

  let mounted = $state(false);
  let mode = $state<'lines' | 'tree'>('lines');
  let selected = $state<LineRange | null>(null);
  let anchor = $state<number | null>(null);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const lines = $derived(mounted ? splitCodeLines(body) : []);
  const canEnhance = $derived(mounted && lines.length <= MAX_ENHANCED_LINES);
  const diff = $derived(canEnhance && isUnifiedDiff(body, language, filename));
  const diffKinds = $derived(diff ? lines.map(classifyDiffLine) : []);
  const jsonTree = $derived(mounted ? tryParseJsonTree(body, language, filename) : { ok: false as const });
  const rangeHash = $derived(selected ? formatLineHash(selected) : '');

  function syncFromHash(scroll: boolean) {
    if (typeof window === 'undefined') return;
    const parsed = parseLineHash(window.location.hash, splitCodeLines(body).length);
    selected = parsed;
    anchor = parsed ? parsed.start : null;
    if (parsed && scroll) {
      void tick().then(() => {
        document.getElementById(`L${parsed.start}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
  }

  onMount(() => {
    mounted = true;
    syncFromHash(true);
    const onHash = () => syncFromHash(true);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      if (copyTimer) clearTimeout(copyTimer);
    };
  });

  function selectLine(e: MouseEvent, lineNum: number) {
    e.preventDefault();
    let next: LineRange;
    if (e.shiftKey && anchor !== null) {
      next = { start: Math.min(anchor, lineNum), end: Math.max(anchor, lineNum) };
    } else {
      anchor = lineNum;
      next = { start: lineNum, end: lineNum };
    }
    selected = next;
    const hash = formatLineHash(next);
    if (!preserveHash && typeof window !== 'undefined' && window.history?.replaceState) {
      window.history.replaceState(null, '', hash);
    }
  }

  async function copyLineLink() {
    if (!selected) return;
    const base = preserveHash ? shortLink.split('#')[0] : shortLink;
    const url = `${base}${formatLineHash(selected)}`;
    if (!navigator.clipboard) {
      toast({ tone: 'error', title: url });
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied = false;
      }, 1400);
    } catch {
      toast({ tone: 'error', title: url });
    }
  }
</script>

{#if !canEnhance}
  <pre class="code{language ? ` lang-${language}` : ''}"><code>{body}</code></pre>
{:else}
  <div class="code-viewer" class:is-diff={diff}>
    {#if jsonTree.ok || selected !== null}
      <div class="code-bar">
        {#if jsonTree.ok}
          <div class="segmented" role="tablist" aria-label={m.code_view_mode_label()}>
            <button
              type="button"
              role="tab"
              class:active={mode === 'lines'}
              aria-selected={mode === 'lines'}
              onclick={() => (mode = 'lines')}
            >{m.code_view_lines()}</button>
            <button
              type="button"
              role="tab"
              class:active={mode === 'tree'}
              aria-selected={mode === 'tree'}
              onclick={() => (mode = 'tree')}
            >{m.code_view_tree()}</button>
          </div>
        {/if}
        {#if selected !== null && mode === 'lines'}
          <button type="button" class="btn small code-copy-range" onclick={copyLineLink}>
            {copied ? m.code_copied() : m.code_copy_range({ range: rangeHash })}
          </button>
        {/if}
      </div>
    {/if}

    {#if mode === 'tree' && jsonTree.ok}
      <div class="json-tree" role="tree" aria-label={m.code_json_tree_label()}>
        <JsonTreeNode value={jsonTree.value} />
      </div>
    {:else}
      <pre class="code code-lines{language ? ` lang-${language}` : ''}"><code>{#each lines as line, i (i)}<span
        id="L{i + 1}"
        class="code-line"
        class:selected={selected !== null && i + 1 >= selected.start && i + 1 <= selected.end}
        class:diff-add={diff && diffKinds[i] === 'add'}
        class:diff-del={diff && diffKinds[i] === 'del'}
        class:diff-hunk={diff && diffKinds[i] === 'hunk'}
        class:diff-meta={diff && diffKinds[i] === 'meta'}
      ><a
        class="code-ln"
        href="#L{i + 1}"
        data-line={i + 1}
        onclick={(e) => selectLine(e, i + 1)}
      >{i + 1}</a><span class="code-txt">{line}{'\n'}</span></span>{/each}</code></pre>
    {/if}
  </div>
{/if}
