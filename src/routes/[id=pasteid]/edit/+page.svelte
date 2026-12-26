<script lang="ts">
  // Go: web.Handler.editForm — the create form prefilled (mode "edit").
  import PasteForm from '#lib/components/PasteForm.svelte';
  let { data } = $props();
</script>

<PasteForm livePagesEnabled={data.livePagesEnabled} base={data.base} title="edit {data.paste.id}" navActive="reader" navReaderHref="/{data.paste.id}"
  mode="edit" paste={data.paste} body={data.body} formAction="/{data.paste.id}/edit" editTarget="/api/pastes/{data.paste.id}" videos={data.videos} />
