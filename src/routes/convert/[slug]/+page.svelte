<script lang="ts">
  import ConvertApp from '#lib/components/convert/ConvertApp.svelte';
  let { data } = $props();
</script>

{#key data.route}
  <ConvertApp base={data.base} formats={data.formats} queue={data.queue} pastes={data.pastes} route={data.route} />
{/key}
