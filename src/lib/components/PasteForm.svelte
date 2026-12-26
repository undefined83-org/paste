<script lang="ts">
  // Go: templates/index.html (create and edit share it). Behaviour from
  // static/app.js: rail collapse, visibility row highlighting, Auto/Custom
  // short link with debounced HEAD /api/slug availability, Write/Preview/
  // Split with POST /api/preview, attachment drag-drop / clipboard paste /
  // browse, mobile setting chips mirrored into the rail controls, mobile
  // slug preview, the edit-mode unsaved-changes guard, and the submit
  // interceptor (POST /api/pastes JSON or multipart, PATCH in edit mode)
  // with error toasts + Retry. Create mode also carries the optional
  // Password field (paste#13): Show toggle, Generate (the server makes a
  // four-word passphrase at publish and returns it once).
  import { onMount, untrack } from 'svelte';
  import { beforeNavigate } from '$app/navigation';
  import Base from './Base.svelte';
  import InfoTip from './InfoTip.svelte';
  import LivePage from './LivePage.svelte';
  import { LIVE_CAP, wholeDocument, type LivePart } from '#lib/live.ts';
  import KeyIcon from './KeyIcon.svelte';
  import PasswordInput from './PasswordInput.svelte';
  import PassphraseDialog from './PassphraseDialog.svelte';
  import type { BaseData } from '../../routes/+layout.server';
  import { railShell } from '#lib/client/actions.ts';
  import { encryptPayload } from '#lib/client/e2ee.ts';
  import { toast } from '#lib/client/toast.svelte.ts';
  import { fmtMonthDayTime } from '#lib/format.ts';
  import { sniffFile, mayNotPlayEverywhere as formatWarning } from '#lib/client/videoformat.ts';
  import { isSubmitShortcut } from '#lib/client/submit-shortcut.ts';
  import * as m from '#lib/paraglide/messages.js';

  interface FormPaste {
    id: string;
    filename: string;
    language: string;
    visibility: string;
    expiresAt: Date | null;
    updatedAt: Date | null;
    live?: boolean;
  }
  interface Props {
    base: BaseData;
    title: string;
    navActive: 'new' | 'reader';
    navReaderHref?: string;
    mode: 'create' | 'edit';
    paste: FormPaste | null;
    body: string;
    formAction: string;
    editTarget: string;
    /** Edit: the paste's videos (its own and its video attachments), for the H.264 copy (paste#9). */
    videos?: EditVideo[];
    livePagesEnabled?: boolean;
  }
  /** A conversion as GET/POST /api/pastes/{id}/convert answer it. */
  interface ConvState { status: 'queued' | 'running' | 'done' | 'failed'; progress: number; output: { name: string; url: string }; error?: string }
  export interface EditVideo {
    /** '' = the paste's own video. */
    name: string;
    display: string;
    size: string;
    /** "HEVC 10-bit" when many browsers can't play it, else null. */
    label: string | null;
    /** /codecs?type=…: what this browser can play. */
    check: string;
    conversion: ConvState | null;
  }
  let { base, title, navActive, navReaderHref = '', mode, paste, body, formAction, editTarget, videos = [], livePagesEnabled = true }: Props = $props();

  const edit = $derived(mode === 'edit');
  // The form is built once per page load, like the Go template: initial
  // values are read once on purpose.
  const initialVis = untrack(() => paste ? paste.visibility : 'unlisted');
  const lang = $derived(paste ? paste.language : 'md');
  const languages: [string, string][] = [
    ['md', 'Markdown'], ['', 'Plain text'], ['go', 'Go'], ['python', 'Python'], ['javascript', 'JavaScript'],
    ['typescript', 'TypeScript'], ['rust', 'Rust'], ['bash', 'Bash'], ['sql', 'SQL'], ['json', 'JSON'],
    ['yaml', 'YAML'], ['html', 'HTML'], ['css', 'CSS'],
  ];

  let form: HTMLFormElement | undefined = $state();

  // ── Visibility radios (rail) — .active follows the checked radio ──
  let vis = $state(initialVis);

  // ── Mobile chips: <select>s mirrored INTO the rail controls ──
  const visLabels: Record<string, string> = { public: 'Public', unlisted: 'Unlisted', private: 'Private' };
  const expLabels: Record<string, string> = { '1h': '1h', '1d': '1d', '7d': '7d', '30d': '30d', permanent: 'Never' };
  let chipVis = $state('unlisted');
  let chipExp = $state('30d');
  let railExp: HTMLSelectElement | undefined = $state();
  function chipVisChanged() {
    vis = chipVis;
  }
  function chipExpChanged() {
    if (railExp) railExp.value = chipExp;
  }

  // ── Protection & View limit (create mode, paste#13 + paste#40) ──
  // Protection: 'none' | 'password' | 'e2ee'. View limit: '' (unlimited) | '1' | '5' | '10'.
  let protectionMode = $state<'none' | 'password' | 'e2ee'>('none');
  let maxViews = $state('');
  let pwValue = $state('');
  let pwGenerate = $state(false);
  const burnChipLabel = $derived(
    maxViews === '1'
      ? m.composer_view_limit_burn_short()
      : maxViews === '5'
        ? m.composer_view_limit_5()
        : maxViews === '10'
          ? m.composer_view_limit_10()
          : m.composer_view_limit_unlimited(),
  );
  const protChipLabel = $derived(
    protectionMode === 'e2ee'
      ? m.composer_protection_e2ee()
      : protectionMode === 'password'
        ? (pwGenerate ? 'Passphrase' : m.composer_protection_password())
        : m.composer_protection_none(),
  );
  function pickProtection(next: 'none' | 'password' | 'e2ee', fromMobile = false) {
    protectionMode = next;
    if (next === 'password') {
      if (fromMobile && !pwGenerate && pwValue.trim() === '') pwGenerate = true;
    } else {
      pwGenerate = false;
      pwValue = '';
    }
  }
  function pwUseGenerate(e: MouseEvent) {
    e.preventDefault();
    pwGenerate = true;
    pwValue = '';
  }
  function pwUseOwn(e: MouseEvent) {
    e.preventDefault();
    pwGenerate = false;
  }
  // Shown here only when sessionStorage is unavailable to carry the
  // passphrase over to the view page.
  let fallbackReveal = $state<{ id: string; phrase: string } | null>(null);

  // ── Short link: Auto / Custom + availability ──
  type SlugState = 'idle' | 'checking' | 'available' | 'taken' | 'invalid';
  const helpDefault = {
    auto: '5-char base32 · collision-resistant up to ~33M pastes',
    custom: 'Lowercase, digits, hyphens · 3–40 chars',
  };
  let slugMode = $state<'auto' | 'custom'>('auto');
  let slug = $state('');
  let slugState = $state<SlugState>('idle');
  let slugHelp = $state(helpDefault.auto);
  let slugTone = $state('');
  let slugInput: HTMLInputElement | undefined = $state();
  function setSlugState(state: SlugState, message?: string) {
    slugState = state;
    slugHelp = message || helpDefault[slugMode === 'custom' ? 'custom' : 'auto'];
    slugTone = state === 'available' ? 'success' : state === 'taken' || state === 'invalid' ? 'error' : '';
  }
  function pickSlugMode(e: MouseEvent, m: 'auto' | 'custom') {
    e.preventDefault();
    slugMode = m;
    if (m === 'custom') queueMicrotask(() => slugInput?.focus());
    else {
      slug = '';
      setSlugState('idle');
    }
    slugHelp = helpDefault[m] || helpDefault.auto;
    slugTone = '';
  }
  let slugTimer: ReturnType<typeof setTimeout> | null = null;
  let slugFetch: AbortController | null = null;
  const SLUG_RE = /^[a-z0-9-]{3,40}$/;
  function slugInputChanged() {
    const v = slug.trim();
    if (slugTimer) clearTimeout(slugTimer);
    if (slugFetch) slugFetch.abort();
    if (v === '') return setSlugState('idle');
    if (!SLUG_RE.test(v)) return setSlugState('invalid', 'Lowercase letters, digits, and hyphens only (3–40 chars).');
    setSlugState('checking');
    slugTimer = setTimeout(async () => {
      slugFetch = new AbortController();
      try {
        const res = await fetch('/api/slug/' + encodeURIComponent(v), { method: 'HEAD', signal: slugFetch.signal });
        if (res.status === 200) setSlugState('available', 'Available. Reserved on publish.');
        else if (res.status === 409) setSlugState('taken', 'Taken. Try a longer or more specific slug.');
        else if (res.status === 400) setSlugState('invalid', res.headers.get('X-Slug-Reason') || 'Invalid. Lowercase letters, digits, hyphens only.');
        else setSlugState('idle', helpDefault.custom);
      } catch (err) {
        if ((err as Error).name !== 'AbortError') setSlugState('idle', helpDefault.custom);
      }
    }, 350);
  }
  // Mobile inline preview of the slug (create mode only).
  const slugPreview = $derived(slugMode === 'custom' && slug.trim() !== '' ? slug.trim() : 'auto');

  // ── Write / Preview / Split ──
  let viewMode = $state<'write' | 'preview' | 'split'>('write');
  let content = $state(untrack(() => body));
  let live = $state(untrack(() => paste?.live ?? false));
  const liveCapable = $derived(new TextEncoder().encode(content).length <= LIVE_CAP && (wholeDocument(content) || (/^\s*(`{3,}|~{3,})html\s+live\s*$/m).test(content)));
  const liveDisabled = $derived(livePagesEnabled === false || !liveCapable);
  const liveHelp = $derived(livePagesEnabled === false ? 'Off site-wide' : new TextEncoder().encode(content).length > LIVE_CAP ? 'Page too large' : 'Not HTML');
  let previewParts = $state<(LivePart & { document?: string })[]>([]);
  $effect(() => { if (!liveCapable) live = false; });
  let previewHTML = $state('<p class="hint">Start typing in the editor; the preview will render here.</p>');
  let lastRendered = '';
  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  let previewFetch: AbortController | null = null;
  const escapeText = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  async function renderPreview() {
    const v = content;
    const key = `${live}:${v}`;
    if (key === lastRendered) return;
    if (previewFetch) previewFetch.abort();
    previewFetch = new AbortController();
    try {
      const res = await fetch('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: v, live: live && !liveDisabled }),
        signal: previewFetch.signal,
      });
      if (!res.ok) {
        previewHTML = '<p class="hint">Preview unavailable (server said ' + res.status + ').</p>';
        return;
      }
      const data = await res.json();
      // .html is sanitised server-side (renderMarkdown) — safe for {@html}.
      previewParts = data.liveParts ?? [];
      previewHTML = data.html || '<p class="hint">Nothing to preview yet.</p>';
      lastRendered = key;
    } catch (err) {
      if ((err as Error).name !== 'AbortError') previewHTML = '<p class="hint">Preview failed: ' + escapeText(String(err)) + '</p>';
    }
  }
  $effect(() => { void live; if (viewMode !== 'write') { lastRendered = ''; void renderPreview(); } });
  function setViewMode(e: MouseEvent, m: 'write' | 'preview' | 'split') {
    e.preventDefault();
    viewMode = m;
    if (m === 'preview' || m === 'split') renderPreview();
  }
  function contentInput() {
    if (viewMode === 'split') {
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(renderPreview, 250);
    }
  }

  // ── Attachments: browse / drop / clipboard image ──
  let fileInput: HTMLInputElement | undefined = $state();
  let attachName = $state('—');
  let attachSize = $state('—');
  let attachShown = $state(false);
  let dragover = $state(false);
  function humanBytesJS(n: number) {
    if (n < 1024) return n + ' B';
    const k = n / 1024;
    if (k < 1024) return k.toFixed(1) + ' KiB';
    return (k / 1024).toFixed(1) + ' MiB';
  }
  function showChip(file: File) {
    attachName = file.name;
    attachSize = humanBytesJS(file.size) + (file.type ? ' · ' + file.type.split('/')[1] : '');
    attachShown = true;
    // paste#9: read the video's format from the file itself, before any upload.
    newLabel = null;
    convertNew = false;
    closePanel();
    if (!edit && (file.type.startsWith('video/') || (/\.(mp4|m4v|mov)$/i).test(file.name))) {
      const picked = file;
      void sniffFile(file).then((v) => {
        if (fileInput?.files?.[0] === picked) newLabel = formatWarning(v);
      });
    }
  }
  function clearChip(e: MouseEvent) {
    e.preventDefault();
    if (fileInput) fileInput.value = '';
    attachShown = false;
    newLabel = null;
    convertNew = false;
    closePanel();
  }

  // ── "May not play everywhere" (paste#9, design C2): a tag on the video's chip; its panel is a
  // popover above it on a wide screen and part of the page, above the attachments bar, on a
  // phone, so it never covers the settings. Create: "Convert to H.264 when published" (off by
  // default). Edit: Convert now. The H.264 copy is added next to the original; both stay
  // downloadable. ──
  const NEW = ':new';
  let newLabel = $state<string | null>(null);
  let convertNew = $state(false);
  let panelFor = $state<string | null>(null);
  let panelEl: HTMLElement | undefined = $state();
  let editorEl: HTMLElement | undefined = $state();
  let panelPos = $state('');
  const convs = $state<Record<string, ConvState | null>>(untrack(() => Object.fromEntries(videos.map((v) => [v.name, v.conversion]))));

  const panelVideo = $derived(panelFor === null || panelFor === NEW
    ? null
    : videos.find((v) => v.name === panelFor) ?? null);

  const panelLabel = $derived(panelFor === NEW ? newLabel : panelVideo?.label ?? null);
  function togglePanel(e: MouseEvent, key: string) {
    e.preventDefault();
    e.stopPropagation();
    if (panelFor === key) return closePanel();
    panelFor = key;
    placePanel(e.currentTarget as HTMLElement);
  }
  function closePanel() {
    panelFor = null;
  }
  /** Wide screens: just above the tag, kept inside the editor column. */
  function placePanel(tag: HTMLElement) {
    if (!editorEl) return;
    const ed = editorEl.getBoundingClientRect();
    const t = tag.getBoundingClientRect();
    const left = Math.max(12, Math.min(t.left - ed.left - 12, ed.width - 352));
    panelPos = `--v-left:${Math.round(left)}px;--v-bottom:${Math.round(ed.bottom - t.top + 8)}px`;
  }
  function outsideClick(e: MouseEvent) {
    // On a phone the panel is part of the page: only × or the tag close it.
    if (panelFor === null || matchMedia('(max-width: 760px)').matches) return;
    const t = e.target as Element;
    if (!t.closest('.v-panel') && !t.closest('.v-tag')) closePanel();
  }

  const checkHref = (label: string | null) => label
    ? `/codecs?label=${encodeURIComponent(label)}`
    : '/codecs';

  let polling: ReturnType<typeof setTimeout> | undefined;
  let pollAbort: AbortController | null = null;
  let alive = true;
  async function convertNow(name: string) {
    if (!paste) return;
    try {
      const res = await fetch(`/api/pastes/${paste.id}/convert`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ tone: 'error', title: "Couldn't convert", body: j.error || res.statusText, action: 'Retry', onRetry: () => convertNow(name) });
        return;
      }
      convs[name] = j as ConvState;
      poll();
    } catch (err) {
      toast({ tone: 'error', title: 'Network error', body: String((err as Error)?.message ?? err), action: 'Retry', onRetry: () => convertNow(name) });
    }
  }
  function poll() {
    clearTimeout(polling);
    if (!alive || !paste || !Object.values(convs).some((c) => c && (c.status === 'queued' || c.status === 'running'))) return;
    polling = setTimeout(async () => {
      pollAbort?.abort();
      const ac = new AbortController();
      pollAbort = ac;
      try {
        const res = await fetch(`/api/pastes/${paste!.id}/convert`, { signal: ac.signal });
        if (!alive || res.status === 401 || res.status === 403 || res.status === 404) return;
        if (res.ok) {
          const j = await res.json() as { conversions: (ConvState & { name: string })[] };
          if (!alive) return;
          for (const c of j.conversions) if (c.name in convs) convs[c.name] = c;
        }
      } catch {
        if (!alive || ac.signal.aborted) return;
      }
      poll();
    }, 1500);
  }
  onMount(() => {
    poll();
    return () => {
      alive = false;
      clearTimeout(polling);
      if (slugTimer) clearTimeout(slugTimer);
      if (previewTimer) clearTimeout(previewTimer);
      pollAbort?.abort();
      slugFetch?.abort();
      previewFetch?.abort();
    };
  });
  function takeFile(file: File) {
    if (!fileInput) return;
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    showChip(file);
  }
  function fileChanged() {
    if (fileInput?.files && fileInput.files[0]) showChip(fileInput.files[0]);
  }
  let strip: HTMLElement | undefined = $state();
  function dragEnter(e: DragEvent) {
    e.preventDefault();
    dragover = true;
  }
  function dragEnd(e: DragEvent) {
    if (e.type === 'dragleave' && e.target !== strip) return;
    e.preventDefault();
    dragover = false;
  }
  function drop(e: DragEvent) {
    dragEnd(e);
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files[0]) takeFile(files[0]);
  }
  function onPaste(e: ClipboardEvent) {
    if (!edit && !fileInput) return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          const ext = (item.type.split('/')[1] || 'png').toLowerCase();
          takeFile(new File([file], 'pasted-' + Date.now() + '.' + ext, { type: item.type }));
          return;
        }
      }
    }
  }

  // ── Unsaved-changes guard (edit mode) ──
  let dirty = false;
  let pendingHref: string | null = null;
  let unsavedDlg: HTMLDialogElement | undefined = $state();
  let leaving = false;
  function formInput() {
    dirty = true;
  }
  function cancelClick(e: MouseEvent) {
    if (!edit || !dirty) return;
    e.preventDefault();
    pendingHref = (e.currentTarget as HTMLAnchorElement).getAttribute('href');
    unsavedDlg?.showModal();
  }
  function discard() {
    unsavedDlg?.close();
    if (pendingHref) {
      leaving = true;
      window.location.href = pendingHref;
    }
  }
  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!edit || !dirty) return;
    e.preventDefault();
    e.returnValue = '';
  }
  // Go navigated with full page loads, so beforeunload covered every link;
  // client-side navigations need the same prompt.
  beforeNavigate((nav) => {
    if (nav.shallow && nav.type === 'goto') return;
    if (!edit || !dirty || leaving || nav.willUnload) return;
    if (!confirm('Leave site? Changes you made may not be saved.')) nav.cancel();
  });

  // ── Submit interceptor ──
  // One submit at a time: a held or repeated shortcut, or a click while a request is
  // pending, must not create a second paste. `redirecting` stays set once the paste exists.
  let submitting = false;
  let redirecting = false;
  async function submitForm() {
    if (submitting || redirecting) return;
    submitting = true;
    try {
      await submitOnce();
    } finally {
      submitting = false;
    }
  }
  async function submitOnce() {
    if (!form) return;
    const fd = new FormData(form);
    const file = fd.get('file') as File | null;
    const text = fd.get('content') as string | null;
    const val = (k: string) => fd.get(k) as string | null || '';
    const maxViewsNum = maxViews ? Number(maxViews) : null;
    let e2eeKeyFragment: string | null = null;
    try {
      let res: Response;
      if (edit) {
        res = await fetch(editTarget, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: text || '',
            filename: val('filename'),
            language: val('language'),
            visibility: val('visibility'),
            expires_in: val('expires_in'),
            ...livePagesEnabled !== false ? { live } : {}
          })
        });
      } else if (protectionMode === 'e2ee') {
        if (file && file.name) {
          toast({
            tone: 'error',
            title: m.composer_e2ee_text_only_title(),
            body: m.composer_e2ee_text_only_body(),
          });
          return;
        }
        if (!text) {
          toast({ tone: 'error', title: 'Nothing to publish', body: 'Provide text content or attach a file.' });
          return;
        }
        const encrypted = await encryptPayload({
          filename: val('filename') || undefined,
          content: text,
          language: val('language') || undefined,
        });
        e2eeKeyFragment = encrypted.keyFragment;
        res = await fetch('/api/pastes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'text',
            content: encrypted.envelope,
            language: '',
            filename: 'encrypted.txt',
            visibility: val('visibility'),
            slug: val('slug'),
            expires_in: val('expires_in'),
            encrypted: true,
            ...(maxViewsNum !== null ? { max_views: maxViewsNum } : {}),
          }),
        });
      } else if (!file || !file.name) {
        if (!text) {
          toast({ tone: 'error', title: 'Nothing to publish', body: 'Provide text content or attach a file.' });
          return;
        }
        const usePw = protectionMode === 'password';
        res = await fetch('/api/pastes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'text',
            content: text || '',
            language: val('language'),
            filename: val('filename'),
            visibility: val('visibility'),
            slug: val('slug'),
            expires_in: val('expires_in'),
            ...livePagesEnabled !== false ? { live } : {},
            password: usePw && !pwGenerate ? pwValue : '',
            generate_password: usePw && pwGenerate,
            ...(maxViewsNum !== null ? { max_views: maxViewsNum } : {}),
          }),
        });
      } else {
        fd.delete('content');
        fd.delete('password');
        if (protectionMode === 'password') {
          if (pwGenerate) fd.set('generate_password', 'true');
          else if (pwValue !== '') fd.set('password', pwValue);
        }
        if (maxViewsNum !== null) fd.set('max_views', String(maxViewsNum));
        else fd.delete('max_views');
        res = await fetch('/api/pastes', { method: 'POST', body: fd });
      }
      if (!res.ok) {
        let serverMsg = '';
        const raw = await res.text();
        try {
          const j = JSON.parse(raw);
          serverMsg = j.error || j.message || '';
        } catch {
          serverMsg = raw || res.statusText;
        }
        toast({ tone: 'error', title: edit ? "Couldn't save" : "Couldn't publish", body: serverMsg, action: 'Retry', onRetry: submitForm });
        return;
      }
      const data = await res.json();
      if (!edit && typeof data.password === 'string' && data.password !== '') {
        try {
          sessionStorage.setItem('paste-reveal:' + data.id, data.password);
        } catch {
          // No storage: show it here, with a link on to the paste.
          fallbackReveal = { id: data.id, phrase: data.password };
          redirecting = true;
          return;
        }
      }
      redirecting = true;
      window.location.href = e2eeKeyFragment ? '/' + data.id + '#k=' + e2eeKeyFragment : '/' + data.id;
    } catch (err) {
      const e = err as Error;
      toast({ tone: 'error', title: 'Network error', body: String(e && e.message ? e.message : e), action: 'Retry', onRetry: submitForm });
    }
  }
  function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    submitForm();
  }

  function formKeydown(e: KeyboardEvent) {
    if (!isSubmitShortcut(e) || !form?.contains(e.target as Node)) return;
    e.preventDefault();
    if (e.repeat) return;
    form?.requestSubmit();
  }

  let textarea: HTMLTextAreaElement | undefined = $state();
  onMount(() => {
    // Hydration sets .value, which parks the caret at the end; a server-
    // rendered textarea (Go) starts with the caret at the beginning.
    if (textarea && document.activeElement !== textarea) textarea.setSelectionRange(0, 0);
    // Chips mirror whatever the rail currently has (app.js initial pull).
    chipVis = vis || chipVis;
    if (railExp && railExp.value) chipExp = railExp.value;
  });
</script>

<svelte:window
  onbeforeunload={onBeforeUnload}
  onkeydown={formKeydown}
></svelte:window>

<svelte:document onpaste={onPaste} onclick={outsideClick}></svelte:document>

{#snippet navActions()}
  <span class="nav-mode">Editing</span>
{/snippet}

{#snippet mobileTopbar()}
  {#if base.authenticated}
    <span class="topbar-slot left">
      <a class="mt-link" href={edit ? `/${paste!.id}` : '/pastes'}>Cancel</a>
    </span>
    <span class="topbar-slot center">
      <span class="mt-title">{edit ? 'Edit paste' : 'New paste'}</span>
      <span class="mt-subtitle">{edit ? paste!.id : 'Draft · saved'}</span>
    </span>
    <span class="topbar-slot right">
      <button type="submit" form="paste-form" class="mt-link primary">
        {edit ? 'Save' : protectionMode === 'e2ee' ? m.composer_encrypt_short() : 'Publish'}
      </button>
    </span>
  {:else}
    <span class="topbar-slot left"></span>
    <span class="topbar-slot center"><span class="mt-title">paste</span></span>
    <span class="topbar-slot right"></span>
  {/if}
{/snippet}

{#snippet checkIcon()}
  <span class="check">
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    ><path d="M3 8.5l3 3 7-7"></path></svg>
  </span>
{/snippet}

<Base
  base={base}
  title={title}
  navActive={navActive}
  navReaderHref={navReaderHref}
  mobileTopbar={mobileTopbar}
  navActions={navActions}
>
  {#if !base.authenticated}
    {#if base.oauthEnabled}
      <div class="login-card">
        <h1>Sign in to create a paste</h1>
  <p>Pastes are scoped to your account. Sign in with your GitLab identity to continue.</p>
  <p><a class="btn primary" href="/auth/login">Sign in with GitLab</a></p>
      </div>
    {:else}
      <div class="login-card">
        <h1>Open mode</h1>
  <p>OAuth is not configured. Authentication is required to create pastes.</p>
      </div>
{/if}{:else}
<form id="paste-form" class="shell" method="post"
      action={formAction ? formAction : '/api/pastes'}
      enctype="multipart/form-data"
      data-mode={mode ? mode : 'create'}
      data-edit-target={editTarget || undefined}
  bind:this={form} use:railShell onsubmit={onSubmit} oninput={formInput}>
      <aside class="rail" id="create-rail">
        <div class="rail-toggle-wrap">
          <button
            type="button"
            class="rail-toggle-btn"
            data-rail-toggle
            title="Toggle panel"
            aria-expanded="true"
          >
            <svg
              class="panel-icon"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                class="panel-fill"
                d="M6 3 H4 a1.5 1.5 0 0 0 -1.5 1.5 V11.5 a1.5 1.5 0 0 0 1.5 1.5 H6 Z"
                fill="currentColor"
                opacity="0.20"
                stroke="none"
              ></path>

              <rect x="2.5" y="3" width="11" height="10" rx="1.5"></rect>
              <line x1="6" y1="3" x2="6" y2="13"></line>
            </svg>
          </button>
        </div>

    <div class="rail-collapsed-strip" data-rail-state="collapsed">
      <div class="rail-collapsed-label">Settings</div>
    </div>

    <div class="rail-body" data-rail-body data-rail-state="open">
          <div class="rail-label">Visibility</div>
          <ul class="vis-list">
            <li>
              <label class="vis-row{vis === 'public' ? ' active' : ''}">
                <input
                  type="radio"
                  name="visibility"
                  value="public"
                  bind:group={vis}
                />

                <span class="icon-tile">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                  >
                    <circle cx="8" cy="8" r="6"></circle><path
                      d="M2 8h12M8 2c2 1.6 3 3.6 3 6s-1 4.4-3 6c-2-1.6-3-3.6-3-6s1-4.4 3-6z"
                    ></path>
                  </svg>
                </span>
                <span class="label-line">
                  <span class="label">Public</span>
                  <span class="desc">Listed and indexable</span>
                </span>
                {@render checkIcon()}
              </label>
            </li>
            <li>
              <label
                class="vis-row{vis === 'unlisted' ? ' active' : ''}"
              >
                <input
                  type="radio"
                  name="visibility"
                  value="unlisted"
                  bind:group={vis}
                />

                <span class="icon-tile">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path
                      d="M6.5 9.5l3-3M7 5.5h2a2.5 2.5 0 0 1 0 5H7M9 10.5H7a2.5 2.5 0 0 1 0-5h2"
                    ></path>
                  </svg>
                </span>
                <span class="label-line">
                  <span class="label">Unlisted</span>
                  <span class="desc">Only with the short link</span>
                </span>
                {@render checkIcon()}
              </label>
            </li>
            <li>
              <label
                class="vis-row{vis === 'private' ? ' active' : ''}"
              >
                <input
                  type="radio"
                  name="visibility"
                  value="private"
                  bind:group={vis}
                />

                <span class="icon-tile">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                  >
                    <rect x="3" y="7" width="10" height="7" rx="1.5"></rect><path d="M5 7V5a3 3 0 0 1 6 0v2"></path>
                  </svg>
                </span>
                <span class="label-line">
                  <span class="label">Private</span>
                  <span class="desc">Only you</span>
                </span>
                {@render checkIcon()}
              </label>
            </li>
          </ul>

          {#if !edit}
            <div class="rail-label-row top">
              <span class="rail-label">{m.composer_protection_label()}</span>
              <InfoTip
                label={m.composer_protection_info_label()}
                text={m.composer_protection_info_body()}
              />
            </div>
            <div class="segmented" role="group" aria-label={m.composer_protection_label()}>
              <button
                type="button"
                class:active={protectionMode === 'none'}
                onclick={() => pickProtection('none')}
              >{m.composer_protection_none()}</button>
              <button
                type="button"
                class:active={protectionMode === 'password'}
                onclick={() => pickProtection('password')}
              >{m.composer_protection_password()}</button>
              <button
                type="button"
                class:active={protectionMode === 'e2ee'}
                onclick={() => pickProtection('e2ee')}
              >{m.composer_protection_e2ee()}</button>
            </div>
            {#if protectionMode === 'password'}
              {#if pwGenerate}
                <div class="pw-field disabled">
                  <span class="pw-key"><KeyIcon /></span>
                  <span class="pw-input pw-generated">Four-word passphrase</span>
                </div>
                <div class="pw-hint">
                  Generated when you publish and shown once.
                  <a href="#password" class="pw-link" onclick={pwUseOwn}>Type my own</a>
                </div>
              {:else}
                <PasswordInput
                  bind:value={pwValue}
                  name="password"
                  label="Paste password"
                  autocomplete="new-password"
                />
                <div class="pw-hint">
                  Anyone with the link also needs this password.
                  <a href="#password" class="pw-link" onclick={pwUseGenerate}>Generate one</a>
                </div>
              {/if}
            {/if}

            <div class="rail-label-row top">
              <span class="rail-label">{m.composer_view_limit_label()}</span>
              <InfoTip
                label={m.composer_view_limit_info_label()}
                text={m.composer_view_limit_info_body()}
              />
            </div>
            <select name="max_views" class="select" bind:value={maxViews}>
              <option value="">{m.composer_view_limit_unlimited()}</option>
              <option value="1">{m.composer_view_limit_burn()}</option>
              <option value="5">{m.composer_view_limit_5()}</option>
              <option value="10">{m.composer_view_limit_10()}</option>
            </select>
          {/if}

          <div class="rail-label top">Expires</div>
      <select name="expires_in" class="select" bind:this={railExp}>
            <option value="1h">In 1 hour</option>
            <option value="1d">In 1 day</option>
            <option value="7d">In 7 days</option>
            <option value="30d" selected={!paste}>In 30 days</option>
        <option value="permanent" selected={!!paste && !paste.expiresAt}>Permanent</option>
          </select>

          <div class="rail-label top">Live page</div>

          {#if livePagesEnabled !== false}
            <input type="hidden" name="live_present" value="true" />
          {/if}

          <label class="lp-switch">
            <input
              type="checkbox"
              role="switch"
              name="live"
              disabled={liveDisabled}
              bind:checked={live}
            /><span class="lp-track" aria-hidden="true"></span><span>Run as a page</span>
          </label>

          {#if liveDisabled}
            <div class="slug-help lp-help">{liveHelp}</div>
          {/if}

          <div class="rail-label top">Syntax</div>
          <select name="language" class="select">
            {#each languages as [v, label]}
              <option value={v} selected={lang === v}>{label}</option>
            {/each}
          </select>

          <hr
            style="border:none;border-top:1px solid var(--color-hairline); margin: 20px 0;"
          />

          <div class="rail-label">Short link</div>
          {#if edit}
            <div class="slug-field">
              <span class="prefix">{base.publicHost}/</span>
              <span class="auto" style="color:var(--color-text)">{paste!.id}</span>
            </div>
            <div class="slug-help">Short links are immutable after publish.</div>
          {:else}
            <div class="short-link" data-short-link>
              <div class="segmented">
          <button type="button" class:active={slugMode === 'auto'} data-mode="auto" onclick={(e) => pickSlugMode(e, 'auto')}>Auto</button>
          <button type="button" class:active={slugMode === 'custom'} data-mode="custom" onclick={(e) => pickSlugMode(e, 'custom')}>Custom</button>
              </div>
        <div class="slug-field" class:state-taken={slugState === 'taken'} class:state-invalid={slugState === 'invalid'} class:state-available={slugState === 'available'} data-slug-field>
                <span class="prefix">{base.publicHost}/</span>
          <span class="auto" data-auto hidden={slugMode !== 'auto'}>
                  <span class="auto-stub">auto</span>
                  <span class="note">(assigned on publish)</span>
                </span>

                <input
                  type="text"
                  name="slug"
                  placeholder="my-slug"
                  data-slug
                  hidden={slugMode !== 'custom'}
                  pattern="[a-z0-9-]{'{'}3,40{'}'}"
                  autocomplete="off"
                  spellcheck="false"
                  bind:this={slugInput}
                  bind:value={slug}
                  oninput={slugInputChanged}
                />

                <div
                  class="slug-state"
                  data-slug-state
                  hidden={slugState === 'idle'}
                  data-state={slugState === 'idle' ? undefined : slugState}
                >
                  {#if slugState === 'checking'}
                    <span class="slug-spinner"></span><span>Checking…</span>
                  {:else if slugState === 'available'}
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    ><path d="M3 8.5l3 3 7-7"></path></svg><span>Available</span>
                  {:else if slugState === 'taken'}
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    ><path d="M4 4l8 8M12 4l-8 8"></path></svg><span>Taken</span>
                  {:else if slugState === 'invalid'}
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.4"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"></path>
                    </svg><span>Invalid</span>
                  {/if}
                </div>
              </div>
        <div class="slug-help" data-slug-help data-tone={slugTone === '' ? undefined : slugTone}>{slugHelp}</div>
            </div>
          {/if}
        </div>

      </aside>

      <section class="editor" bind:this={editorEl}>
        <header class="editor-head">
          <div class="editor-head-text">
            <div class="eyebrow auto-save">
              {#if edit}
            Editing {paste!.id}{paste!.updatedAt ? ` · last saved ${fmtMonthDayTime(paste!.updatedAt)}` : ''}
              {:else}
                Untitled paste · drafted locally
              {/if}
            </div>

            <input
              type="text"
              class="title"
              name="filename"
              placeholder="Untitled paste"
              value={paste ? paste.filename : ''}
              autocomplete="off"
            />

            <div class="slug-preview-m" data-slug-preview>
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path
                  d="M6.5 9.5l3-3M7 5.5h2a2.5 2.5 0 0 1 0 5H7M9 10.5H7a2.5 2.5 0 0 1 0-5h2"
                ></path>
              </svg>

              <span class="host">{base.publicHost}/</span><span class="slug" data-slug-preview-value>{edit ? paste!.id : slugPreview}</span>
            </div>
          </div>
          <div class="editor-head-actions">
            {#if edit}
          <a class="btn small" href="/{paste!.id}" onclick={cancelClick}>Cancel</a>
          <button type="submit" class="btn primary small">
            Save changes
            <kbd class="kbd-shortcut">⌘ ↵</kbd>
          </button>
            {:else}
              <button type="button" class="btn small" id="save-draft">Save draft</button>
          <button type="submit" class="btn primary small">
            {protectionMode === 'e2ee' ? m.composer_encrypt_publish() : 'Publish'}
            <kbd class="kbd-shortcut">⌘ ↵</kbd>
          </button>
            {/if}
          </div>
        </header>

        <div class="editor-tabs" data-editor-tabs>
      <button type="button" class="mode-tab" class:active={viewMode === 'write'} data-view-mode="write" onclick={(e) => setViewMode(e, 'write')}>Write</button>
      <button type="button" class="mode-tab" class:active={viewMode === 'preview'} data-view-mode="preview" onclick={(e) => setViewMode(e, 'preview')}>Preview</button>
      <button type="button" class="mode-tab" class:active={viewMode === 'split'} data-view-mode="split" onclick={(e) => setViewMode(e, 'split')}>Split</button>
          <span class="spacer"></span>
          <span class="hint">Markdown</span>
        </div>

        <div class="editor-body" data-view-mode={viewMode}>
      <textarea class="editor-textarea" name="content"
            placeholder={'# Start writing\n\nMarkdown is supported. Attach a file below if needed.'}
        bind:this={textarea} bind:value={content} oninput={contentInput}></textarea>
          <div class="editor-preview" data-editor-preview>
            <div class="preview-banner">
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
              >
                <circle cx="8" cy="8" r="3"></circle><path
                  d="M1.5 8C3 4.5 5.5 3 8 3s5 1.5 6.5 5C13 11.5 10.5 13 8 13s-5-1.5-6.5-5z"
                ></path>
              </svg>

              <span>
                Preview — markdown is rendered exactly as it will appear on the public page.
              </span>

              <span class="spacer"></span>
              <span class="hint">↩ to edit</span>
            </div>
            <div class="markdown-body" data-preview-body>
              {#if live && !liveDisabled && previewParts.length}
                {#each previewParts as part}
              {#if 'html' in part}{@html part.html}{:else}{#key part.source}<LivePage source={part.source} previewDocument={part.document} enabled />{/key}{/if}
                {/each}
          {:else}{@html previewHTML}{/if}
            </div>
          </div>
        </div>

        {#if panelFor !== null && panelLabel}
          <div
            class="v-panel"
            role="region"
            aria-label="Video format"
            bind:this={panelEl}
            style={panelPos}
          >
            <button
              type="button"
              class="v-x"
              aria-label="Close"
              onclick={closePanel}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                aria-hidden="true"
              ><path d="M4 4l8 8M12 4l-8 8"></path></svg>
            </button>

            <div class="v-title">
              <span class="v-ic">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M8 2.2l6.2 11H1.8z"></path><path d="M8 6.5v3.2M8 11.6v.1"></path>
                </svg>
              </span>{panelLabel} may not play everywhere
            </div>

            <p class="v-muted">
              Some browsers, Firefox for one, can’t play {panelLabel}: viewers there get a Download link instead of the picture.
            </p>

            {#if panelFor === NEW}
              <label class="v-switch">
                <input type="checkbox" bind:checked={convertNew} />
                Convert to H.264 when published
              </label>

              <div class="v-row">
            <span class="v-muted">{convertNew ? 'Adds an H.264 copy that plays everywhere. The original stays; both can be downloaded.' : 'Published as is: viewers whose browser can’t play it get Download.'}</span>
            <a href={checkHref(panelLabel)} target="_blank" rel="noopener">Which browsers?</a>
              </div>
            {:else if panelVideo}
              {@const c = convs[panelVideo.name]}
              {#if c && (c.status === 'queued' || c.status === 'running')}
            <div class="v-conv"><span class="v-bar"><i style="width:{Math.max(4, c.progress)}%"></i></span><span class="v-muted">{c.status === 'queued' ? 'Waiting to convert…' : `Converting… ${c.progress}%`}</span></div>
              {:else if c?.status === 'done'}
            <p class="v-done">✓ H.264 copy added: <a href="/{paste!.id}/files/{c.output.name}">{c.output.name}</a>. It plays everywhere; the original stays.</p>
              {:else}
            {#if c?.status === 'failed'}<p class="v-err">Conversion failed: {c.error}</p>{/if}
                <div class="v-row">
              <button type="button" class="btn small primary" onclick={() => convertNow(panelVideo!.name)}>{c?.status === 'failed' ? 'Try again' : 'Convert to H.264'}</button>
              <a href={panelVideo.check} target="_blank" rel="noopener">Which browsers?</a>
                  <a href="/convert">Other formats</a>
                </div>
            <p class="v-muted">Adds an H.264 copy next to the original; both can be downloaded.</p>
              {/if}
            {/if}
          </div>
        {/if}

        <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="attachments" class:dragover data-attachments bind:this={strip}
         ondragenter={dragEnter} ondragover={dragEnter} ondragleave={dragEnd} ondrop={drop}>
          <span class="label-hint">Attachments</span>
      <div class="attach-chip" data-attach-chip hidden={!attachShown}>
            <span class="att-thumb">
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path
                  d="M11 8L7 12a3 3 0 0 1-4-4L9 2a2 2 0 0 1 3 3L7 11a1 1 0 0 1-1-1"
                ></path>
              </svg>
            </span>
            <div class="att-meta">
              <div class="name" data-attach-name>{attachName}</div>
              <div class="size" data-attach-size>{attachSize}</div>
            </div>
            {#if newLabel}
              <button
                type="button"
                class="v-tag"
                class:on={convertNew}
                aria-expanded={panelFor === NEW}
                onclick={(e) => togglePanel(e, NEW)}
                title="This format may not play in every browser"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M8 2.2l6.2 11H1.8z"></path><path d="M8 6.5v3.2M8 11.6v.1"></path>
                </svg><span>{convertNew ? '+ H.264' : newLabel}</span>
              </button>
            {/if}

            <button
              type="button"
              class="att-remove"
              data-attach-remove
              title="Remove"
              onclick={clearChip}
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
              ><path d="M4 4l8 8M12 4l-8 8"></path></svg>
            </button>
          </div>
          {#each videos as v (v.name)}
            {@const c = convs[v.name]}
            <div class="attach-chip" data-video-chip={v.name}>
              <span class="att-thumb">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <rect x="1.5" y="3.5" width="9" height="9" rx="1.5"></rect><path d="M10.5 7l4-2.5v7l-4-2.5"></path>
                </svg>
              </span>

              <div class="att-meta">
                <div class="name">{v.display}</div><div class="size">{v.size}</div>
              </div>

              {#if v.label || c}
                <button
                  type="button"
                  class="v-tag"
                  class:on={c?.status === 'done'}
                  aria-expanded={panelFor === v.name}
                  onclick={(e) => togglePanel(e, v.name)}
                  title="This format may not play in every browser"
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M8 2.2l6.2 11H1.8z"></path><path d="M8 6.5v3.2M8 11.6v.1"></path>
                  </svg><span>
                    {c?.status === 'done'
                      ? '+ H.264'
                      : c && c.status !== 'failed' ? `H.264 ${c.progress}%` : v.label}
                  </span>
                </button>
              {/if}
            </div>
          {/each}

          {#if !edit}
            <input
              type="hidden"
              name="convert"
              value="h264"
              disabled={!convertNew}
            />
          {/if}

          <label
            class="attach-add"
            data-attach-add
            hidden={attachShown}
          >
            <input
              type="file"
              name="file"
              hidden
              data-attach-input
              bind:this={fileInput}
              onchange={fileChanged}
            />

            <svg
              width="11"
              height="11"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            ><path d="M6 1.5v9M1.5 6h9"></path></svg>

            <span class="attach-add-label">Drop image, paste, or browse</span>
          </label>

          <label class="m-chip m-chip-vis">
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M6.5 9.5l3-3M7 5.5h2a2.5 2.5 0 0 1 0 5H7M9 10.5H7a2.5 2.5 0 0 1 0-5h2"
              ></path>
            </svg>

            <span class="m-chip-label" data-vis-label>{visLabels[chipVis] ?? chipVis}</span>
        <select data-sync-target="visibility" aria-label="Visibility" bind:value={chipVis} onchange={chipVisChanged}>
              <option value="public">Public</option>
              <option value="unlisted">Unlisted</option>
              <option value="private">Private</option>
            </select>
          </label>
          {#if !edit}
            <label class="m-chip m-chip-pw" class:on={protectionMode !== 'none'}>
              <KeyIcon />
              <span class="m-chip-label">{protChipLabel}</span>
              <select
                aria-label={m.composer_protection_label()}
                value={protectionMode}
                onchange={(e) =>
                  pickProtection(
                    (e.currentTarget as HTMLSelectElement).value as 'none' | 'password' | 'e2ee',
                    true,
                  )}
              >
                <option value="none">{m.composer_protection_none()}</option>
                <option value="password">{m.composer_protection_password()}</option>
                <option value="e2ee">{m.composer_protection_e2ee()}</option>
              </select>
            </label>
            <label class="m-chip m-chip-burn" class:on={maxViews !== ''}>
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M8.5 1.8c.4 2.2-1.8 3.2-1.8 5.2 0 1 .7 1.7 1.6 1.7 1.1 0 1.8-.9 1.9-2.2"
                />
                <path
                  d="M10.2 6.5c1.5 1.1 2.3 2.5 2.3 4.1a4.5 4.5 0 1 1-8.5-1.1c0-2.5 1.7-4.4 4.5-7.7"
                />
              </svg>
              <span class="m-chip-label">{burnChipLabel}</span>
              <select aria-label={m.composer_view_limit_label()} bind:value={maxViews}>
                <option value="">{m.composer_view_limit_unlimited()}</option>
                <option value="1">{m.composer_view_limit_burn_short()}</option>
                <option value="5">{m.composer_view_limit_5()}</option>
                <option value="10">{m.composer_view_limit_10()}</option>
              </select>
            </label>
          {/if}
      <button type="button" class="m-chip lp-chip" aria-pressed={live} aria-disabled={liveDisabled} title={liveDisabled ? liveHelp : 'Run as a page'} onclick={() => { if (liveDisabled) toast({ title: liveHelp }); else { live = !live; toast({ tone: 'success', title: live ? 'Live page on' : 'Live page off' }); } }}><span class="m-chip-label">Live</span></button>
          <label class="m-chip m-chip-exp">
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
            >
              <circle cx="8" cy="8" r="6"></circle><path d="M8 4.5V8l2 2"></path>
            </svg>

            <span class="m-chip-label" data-exp-label>{expLabels[chipExp] ?? chipExp}</span>
        <select data-sync-target="expires_in" aria-label="Expires" bind:value={chipExp} onchange={chipExpChanged}>
              <option value="1h">1h</option>
              <option value="1d">1d</option>
              <option value="7d">7d</option>
              <option value="30d">30d</option>
              <option value="permanent">Never</option>
            </select>
          </label>
        </div>
      </section>
    </form>

    {#if fallbackReveal}
<PassphraseDialog link="{location.origin}/{fallbackReveal.id}" linkLabel="{base.publicHost}/{fallbackReveal.id}" phrase={fallbackReveal.phrase}
  href="/{fallbackReveal.id}" onclose={() => { if (fallbackReveal) window.location.href = '/' + fallbackReveal.id; }} />
    {/if}

    {#if edit}
<dialog id="dlg-unsaved" class="narrow" bind:this={unsavedDlg}>
        <div class="dialog-head">
          <div class="dialog-eyebrow">
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            ><path d="M11 2.5l2.5 2.5L6 12.5H3.5V10z"></path></svg>

            Draft
          </div>
          <h2 class="dialog-title">You have unsaved changes</h2>

          <button
            type="button"
            class="dialog-close"
            data-dialog-close
            aria-label="Close"
            onclick={() => unsavedDlg?.close()}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
            ><path d="M4 4l8 8M12 4l-8 8"></path></svg>
          </button>
        </div>
        <div class="dialog-body">
    <p>Leaving this page will drop the edits you've made since the last save. Keep editing to stay, or discard to leave.</p>
        </div>
        <div class="dialog-foot">
    <button type="button" class="btn" id="unsaved-discard" onclick={discard}>Discard changes</button>
          <span class="spacer"></span>
    <button type="button" class="btn primary" data-dialog-close onclick={() => unsavedDlg?.close()}>Keep editing</button>
        </div>
      </dialog>
    {/if}
  {/if}
</Base>
