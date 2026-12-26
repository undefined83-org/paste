<script lang="ts">
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { shown, startTelemetry } from '#lib/client/telemetry.ts';

  onMount(startTelemetry);
  $effect(() => {
    // '/' is home; '/[id=pasteid]/edit' is pasteid_edit.
    const id = page.route.id;
    if (id && page.status < 400)
      shown(id.slice(1).replace(/\[(?:\w+=)?(\w+)\]/g, '$1').replaceAll('/', '_') || 'home');
  });

  // Go: templates/base.html <head>. The body chrome lives in
  // $lib/components/Base.svelte because every page fills its own
  // mobileTopbar / navActions blocks, which a layout can't take from a
  // child during SSR.
  let { children } = $props();

  // Pre-paint theme bootstrap: set data-theme before the body renders.
  const themeBoot = `(function () {
  try {
    var t = localStorage.getItem('paste-theme');
    if (t === 'light' || t === 'dark') {
      document.documentElement.setAttribute('data-theme', t);
    }
  } catch (e) {}
})();`;

  // Pre-paint rail-state bootstrap (see railShell in $lib/client/actions,
  // which removes html.rail-prepaint once it has applied the state).
  const railBoot = `(function () {
  try {
    var ids = ['create-rail', 'view-rail'];
    var rules = [];
    ids.forEach(function (id) {
      var s = localStorage.getItem('paste-rail-' + id);
      var sel = 'html.rail-prepaint .shell:has(#' + id + ')';
      if (s === 'collapsed') {
        rules.push(sel + ' { grid-template-columns: 56px 1fr; }');
        rules.push(sel + ' > .rail > .rail-collapsed-strip { opacity: 1; transform: translateX(0); pointer-events: auto; transition: none; }');
        rules.push(sel + ' > .rail > .rail-body { opacity: 0; transform: translateX(-8px); pointer-events: none; transition: none; }');
      } else if (s === 'open') {
        rules.push(sel + ' { grid-template-columns: 320px 1fr; }');
        rules.push(sel + ' > .rail > .rail-collapsed-strip { opacity: 0; transform: translateX(-6px); pointer-events: none; transition: none; }');
        rules.push(sel + ' > .rail > .rail-body { opacity: 1; transform: translateX(0); pointer-events: auto; transition: none; }');
      }
    });
    if (rules.length) {
      document.documentElement.classList.add('rail-prepaint');
      var st = document.createElement('style');
      st.id = 'rail-prepaint';
      st.textContent = rules.join('\\n');
      document.head.appendChild(st);
    }
  } catch (e) {}
})();`;
  const tag = 'script';
</script>

<svelte:head>
  {@html `<${tag}>${themeBoot}</${tag}>`}
  {@html `<${tag}>${railBoot}</${tag}>`}
  <!-- Fonts are served from this origin (paste#7 requirement 14). -->
  <link rel="stylesheet" href="/static/fonts.css">
  <link rel="stylesheet" href="/static/app.css">
  <link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
</svelte:head>

{@render children()}
