<script lang="ts">
  import JsonTreeNode from './JsonTreeNode.svelte';

  const MAX_DEPTH = 32;

  interface Props {
    label?: string;
    value: unknown;
    depth?: number;
  }
  let { label, value, depth = 0 }: Props = $props();

  const isArr = $derived(Array.isArray(value));
  const isObj = $derived(value !== null && typeof value === 'object' && !isArr);
  const isComposite = $derived((isArr || isObj) && depth < MAX_DEPTH);
  const entries = $derived<[string, unknown][]>(
    isArr
      ? (value as unknown[]).map((v, i) => [String(i), v])
      : isObj
        ? Object.entries(value as Record<string, unknown>)
        : [],
  );
  const openBracket = $derived(isArr ? '[' : '{');
  const closeBracket = $derived(isArr ? ']' : '}');
  const leafKind = $derived(
    value === null
      ? 'null'
      : typeof value === 'string'
        ? 'str'
        : typeof value === 'number'
          ? 'num'
          : typeof value === 'boolean'
            ? 'bool'
            : 'raw',
  );
  const leafText = $derived(
    typeof value === 'string'
      ? JSON.stringify(value)
      : value === null || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : JSON.stringify(value),
  );
</script>

{#if isComposite && entries.length > 0}
  <details class="jt-node" open={depth < 2}>
    <summary class="jt-summary">
      {#if label !== undefined}<span class="jt-key">{label}</span><span class="jt-punct">: </span>{/if}
      <span class="jt-punct">{openBracket}</span><span
        class="jt-count">{entries.length}</span><span class="jt-punct">{closeBracket}</span>
    </summary>
    <div class="jt-children" role="group">
      {#each entries as [k, v] (k)}
        <JsonTreeNode label={isArr ? undefined : k} value={v} depth={depth + 1} />
      {/each}
    </div>
  </details>
{:else if isComposite}
  <div class="jt-leaf">
    {#if label !== undefined}<span class="jt-key">{label}</span><span class="jt-punct">: </span>{/if}
    <span class="jt-punct">{openBracket}{closeBracket}</span>
  </div>
{:else}
  <div class="jt-leaf">
    {#if label !== undefined}<span class="jt-key">{label}</span><span class="jt-punct">: </span>{/if}
    <span class="jt-val jt-{leafKind}">{leafText}</span>
  </div>
{/if}
