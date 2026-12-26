<script lang="ts">
  // Go: web.Handler.index — the create form (templates/index.html, mode "create").
  import PasteForm from '#lib/components/PasteForm.svelte';
  let { data } = $props();
</script>

<PasteForm
  livePagesEnabled={data.livePagesEnabled}
  base={data.base}
  title="new paste"
  navActive="new"
  mode="create"
  paste={null}
  body=""
  formAction="/api/pastes"
  editTarget=""
/>
