<script lang="ts">
  // The password key (paste#13). The padlock already means Private, so a
  // password is always shown with this key.
  let { size = 13 }: { size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
  stroke-linejoin="round" aria-hidden="true">
  <circle cx="5" cy="11" r="2.6"/>
  <path d="M6.9 9.1 13 3M10.6 5.4l1.6 1.6M9 7l1.2 1.2"/>
</svg>
