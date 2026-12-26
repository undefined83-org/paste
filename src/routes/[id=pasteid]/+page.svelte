<script lang="ts">
  // Go: templates/view.html. Behaviour from app.js: rail collapse, copy
  // buttons, attachments chip popover, attachment lightbox (+ click-to-zoom
  // on inline markdown images), TOC scroll-spy, delete confirmation dialog.
  // The markdown body is renderMarkdown output (sanitised server-side), so
  // {@html} is the only raw-HTML sink on the page.
  // Password protection (paste#13): the owner sees a key marker and a
  // Password menu (Change / Remove / Reset, or Set / Generate), and a
  // generated passphrase is shown once in PassphraseDialog.
  import LivePage from '#lib/components/LivePage.svelte';
  import { onMount } from 'svelte';
  import { applyAction, enhance } from '$app/forms';
  import { invalidateAll, goto } from '$app/navigation';
  import { page } from '$app/state';
  import Base from '#lib/components/Base.svelte';
  import CodeViewer from '#lib/components/CodeViewer.svelte';
  import EncryptedViewer from '#lib/components/EncryptedViewer.svelte';
  import InfoTip from '#lib/components/InfoTip.svelte';
  import KeyIcon from '#lib/components/KeyIcon.svelte';
  import VideoPlayer from '#lib/components/VideoPlayer.svelte';
  import PasswordInput from '#lib/components/PasswordInput.svelte';
  import PassphraseDialog from '#lib/components/PassphraseDialog.svelte';
  import type { EncryptedPayload } from '#lib/client/e2ee.ts';
  import { toast } from '#lib/client/toast.svelte.ts';
  import { copyButton, dialogCloser, openDialog, railShell } from '#lib/client/actions.ts';
  import { loadInOrder } from '#lib/client/orderedImages.ts';
  import { fmtStamp, humanBytes, initials, pluralize } from '#lib/format.ts';
  import * as m from '#lib/paraglide/messages.js';
  import type { ActionData, PageData } from './$types';
  import type { BurnGate, PasteViewData } from './+page.server';
  let { data, form = null }: { data: PageData; form?: ActionData | null } = $props();

  let revealing = $state(false);
  const revealed = $derived(form?.revealed as PasteViewData | undefined);
  const burnGate = $derived<BurnGate | null>(revealed ? null : (data.burnGate ?? null));
  const view = $derived<PasteViewData | null>(
    revealed ?? (data.burnGate ? null : (data as PasteViewData)),
  );
  const p = $derived(view?.paste);
  const isEncrypted = $derived(!!view?.encrypted);
  const isBurned = $derived(!!view?.burnState?.burned);
  let decrypted = $state<EncryptedPayload | null>(null);
  let decryptedUrl = $state('');
  $effect(() => {
    void p?.id;
    decrypted = null;
    decryptedUrl = '';
  });
  const displayTitle = $derived.by(() => {
    if (!p) return '';
    if (isEncrypted) return decrypted?.filename || p.id;
    return p.filename ? p.filename : p.id;
  });
  const copyLinkValue = $derived(
    isEncrypted && decryptedUrl ? decryptedUrl : (view?.shortLink ?? ''),
  );
  const kindLabel = $derived.by(() => {
    if (!p || !view) return '';
    const kind = p.language ? p.language : p.kind;

    const live = view.live
      ? view.liveParts.filter((part) => 'source' in part)
      : [];

    if (!live.length) return kind;
    if (live.some((part) => part.block < 0)) return 'live page';
    return `${kind} · ${live.length} live ${pluralize(live.length, 'page', 'pages')}`;
  });
  const kindOf = (ct: string) => ct.startsWith('video/') ? 'video' : ct.startsWith('image/') ? 'image' : 'file';

  // ── Attachments chip popover (click-to-pin; :hover handled by CSS) ──
  // A disclosure, not a menu: the panel holds links, so Tab moves through them as anywhere else.
  // One state drives what shows, what Tab reaches and aria-expanded: pinned by the chip, or
  // previewed while a mouse is over it. Dismissing clears both, so hover cannot reopen it
  // until the pointer leaves and comes back.
  let popOpen = $state(false);
  let popHover = $state(false);
  const popShown = $derived(popOpen || popHover);
  let popWrap: HTMLElement | undefined = $state();
  let popChip: HTMLButtonElement | undefined = $state();
  const PHONE = '(max-width: 480px)';
  // Mouse hover previews the panel; touch and phone widths never do.
  $effect(() => {
    const wrap = popWrap;
    if (!wrap) return;

    const enter = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && !matchMedia(PHONE).matches) popHover = true;
    };

    const leave = () => popHover = false;

    wrap.addEventListener('pointerenter', enter);
    wrap.addEventListener('pointerleave', leave);
    return () => { wrap.removeEventListener('pointerenter', enter); wrap.removeEventListener('pointerleave', leave); };
  });
  function popToggle(e: MouseEvent) {
    e.preventDefault();
    // Phones hide the panel (app.css): the chip jumps to the attachments strip instead.
    if (matchMedia(PHONE).matches) {
      document.getElementById('attachments')?.scrollIntoView({ block: 'start' });
      return;
    }
    const show = !popShown;
    popOpen = show;
    if (!show) popHover = false;
  }
  function onDocClick(e: MouseEvent) {
    if (popShown && popWrap && !popWrap.contains(e.target as Node)) popOpen = popHover = false;
  }
  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && popShown) {
      // Escape from inside the panel hands focus back to the chip that opened it.
      if (popWrap?.contains(document.activeElement)) popChip?.focus();
      popOpen = popHover = false;
    }
  }

  // ── Password menu (owner) ──
  let pwOpen = $state(false);
  let pwMode = $state<'menu' | 'change'>('menu');
  let pwNew = $state('');
  let pwBusy = $state(false);
  let pwBtn: HTMLButtonElement | undefined = $state();
  let pwDlg: HTMLDialogElement | undefined = $state();
  // Where the menu sits: just under the Password button, as a modal <dialog> (paste#66), so the
  // browser moves focus in, keeps Tab inside, makes the page inert and returns focus on close.
  let pwAt = $state({ top: 0, left: 0 });
  function pwPlace() {
    const r = pwBtn?.getBoundingClientRect();
    if (r) pwAt = { top: Math.round(r.bottom + 8), left: Math.round(r.left) };
  }
  $effect(() => {
    if (!pwDlg) return;
    if (pwOpen && !pwDlg.open) {
      pwPlace();
      pwDlg.showModal();
    }
    if (!pwOpen && pwDlg.open) pwDlg.close();
  });
  $effect(() => {
    if (!pwOpen) return;
    addEventListener('resize', pwPlace);
    addEventListener('scroll', pwPlace, true);
    return () => {
      removeEventListener('resize', pwPlace);
      removeEventListener('scroll', pwPlace, true);
    };
  });
  // The one-time passphrase reveal: set from a Reset/Generate response, or
  // handed over by the create form (sessionStorage, read once and removed).
  let revealPhrase = $state('');

  async function pwPatch(body: Record<string, unknown>, failTitle: string): Promise<Record<string, unknown> | null> {
    if (!p) return null;
    pwBusy = true;
    try {
      const res = await fetch('/api/pastes/' + encodeURIComponent(p.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const raw = await res.text();
      let j: Record<string, unknown> = {};
      try {
        j = JSON.parse(raw);
      } catch {
        /* not JSON */
      }
      if (!res.ok) {
        toast({ tone: 'error', title: failTitle, body: typeof j.error === 'string' ? j.error : res.statusText });
        return null;
      }
      return j;
    } catch (err) {
      toast({ tone: 'error', title: 'Network error', body: String((err as Error)?.message ?? err) });
      return null;
    } finally {
      pwBusy = false;
    }
  }
  function pwToggle(e: MouseEvent) {
    e.preventDefault();
    pwOpen = !pwOpen;
    pwMode = 'menu';
    pwNew = '';
  }
  async function pwSave(e: SubmitEvent) {
    e.preventDefault();
    if (pwNew.trim() === '' || pwBusy || !view) return;
    const was = view.protected;
    const j = await pwPatch({ password: pwNew }, was ? "Couldn't change the password" : "Couldn't set the password");
    if (!j) return;
    pwNew = '';
    pwOpen = false;
    pwMode = 'menu';
    toast({
      tone: 'success',
      title: was ? 'Password changed' : 'Password set',
      body: was ? 'Visitors need the new password; browsers unlocked with the old one must unlock again.' : 'Visitors now need the password to open this paste.',
    });
    await invalidateAll();
  }
  async function pwRemove() {
    if (pwBusy) return;
    const j = await pwPatch({ password: '' }, "Couldn't remove the password");
    if (!j) return;
    pwOpen = false;
    toast({ tone: 'success', title: 'Password removed', body: 'Anyone who can see this paste can open it without a password.' });
    await invalidateAll();
  }
  async function pwGenerate() {
    if (pwBusy) return;
    const j = await pwPatch({ generate_password: true }, "Couldn't generate a passphrase");
    if (!j) return;
    pwOpen = false;
    revealPhrase = typeof j.password === 'string' ? j.password : '';
    await invalidateAll();
  }
  function pwOwn() {
    // After this click finishes bubbling, or the outside-click handler
    // would close the menu straight away.
    setTimeout(() => {
      pwOpen = true;
      pwMode = 'change';
    });
  }
  onMount(() => {
    if (!view?.canEdit || !p) return;
    const key = 'paste-reveal:' + p.id;
    try {
      const v = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      if (v) revealPhrase = v;
    } catch {
      /* storage blocked: nothing was handed over */
    }
  });

  // ── Lightbox ──
  let viewerDlg: HTMLDialogElement | undefined = $state();
  type ViewerItem = {
    kind: string;
    src: string;
    name: string;
    type: string;
    media?: PasteViewData['attachments'][number]['media'];
    copy?: string;
  };
  let viewer = $state<ViewerItem | null>(null);
  // The paste's images and videos in page order (paste#14, operator 2026-10-09: a viewer that
  // pages through them, with a filmstrip of all of them at the bottom). `at` is the shown one's
  // place in it, null for an image that is not an attachment.
  const media = $derived<ViewerItem[]>(
    (view?.attachments ?? [])
      .filter((a) => a.contentType.startsWith('image/') || a.contentType.startsWith('video/'))
      .map((a) => ({ kind: a.contentType.startsWith('video/') ? 'video' : 'image', src: `/${a.pasteId}/files/${a.name}`, name: a.name, type: a.contentType, media: a.media, copy: a.copy })),
  );
  let at = $state<number | null>(null);
  const paging = $derived(at !== null && media.length > 1);
  function showAt(i: number) {
    at = (i + media.length) % media.length;
    viewer = media[at];
  }
  function step(d: number) {
    if (paging) showAt(at! + d);
  }
  let strip: HTMLElement | undefined = $state();
  $effect(() => {
    // Keep the shown image's thumbnail in view in the filmstrip.
    if (at === null || !strip) return;
    (strip.children[at] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest', inline: 'center' });
  });
  function viewerKey(e: KeyboardEvent) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  }
  // On phones the viewer must close every usual way (paste#24): the ✕, a tap
  // beside the image, Back, and a swipe down. Back closes it because opening
  // adds a shallow history entry; closing any other way takes that entry back.
  // The page underneath stays where it was.
  let viewerScroll = 0;
  function showViewer(v: ViewerItem) {
    const i = media.findIndex((m) => m.src === v.src);
    at = i >= 0 ? i : null;
    viewer = i >= 0 ? media[i] : v;
    viewerScroll = pageEl?.scrollTop ?? 0;
    document.documentElement.classList.add('viewer-open');
    openDialog(viewerDlg);
    if (!page.state.viewer) goto('', { shallow: true, state: { viewer: true } });
  }
  function viewerClosed() {
    viewer = null;
    at = null;
    document.documentElement.classList.remove('viewer-open');
    resetSwipe();
    // Closing returns focus to the opener, which can scroll the page: put it back.
    requestAnimationFrame(() => { if (pageEl) pageEl.scrollTop = viewerScroll; });
    if (page.state.viewer) history.back();
  }
  $effect(() => {
    if (!page.state.viewer && viewerDlg?.open) viewerDlg.close();
  });
  function viewerClick(e: MouseEvent) {
    const t = e.target as Element;
    if (t === viewerDlg || t.hasAttribute('data-viewer-body')) viewerDlg?.close();
  }
  let swipe: { x: number; y: number; dx: number; dy: number } | null = null;
  let viewerBody: HTMLElement | undefined = $state();
  function resetSwipe() {
    swipe = null;
    if (viewerBody) viewerBody.style.transform = viewerBody.style.opacity = '';
  }
  function swipeStart(e: TouchEvent) {
    // One finger, not zoomed in, and not on the video's own controls.
    const zoomed = (window.visualViewport?.scale ?? 1) > 1.01;
    if (e.touches.length !== 1 || zoomed || (e.target as Element).closest('video')) return resetSwipe();
    swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, dy: 0 };
  }
  function swipeMove(e: TouchEvent) {
    if (!swipe || !viewerBody) return;
    if (e.touches.length !== 1) return resetSwipe();
    const dx = e.touches[0].clientX - swipe.x;
    swipe.dx = dx;
    swipe.dy = Math.max(0, e.touches[0].clientY - swipe.y);
    // Sideways is paging (handled at the end); only a downward drag moves the image.
    if (Math.abs(dx) > swipe.dy + 10) {
      viewerBody.style.transform = viewerBody.style.opacity = '';
      return;
    }
    viewerBody.style.transform = `translateY(${swipe.dy}px)`;
    viewerBody.style.opacity = String(Math.max(0.4, 1 - swipe.dy / 400));
  }
  function swipeEnd() {
    if (swipe && Math.abs(swipe.dx) > 40 && Math.abs(swipe.dx) > swipe.dy + 10) {
      const d = swipe.dx < 0 ? 1 : -1;
      resetSwipe();
      step(d);
      return;
    }
    if (swipe && swipe.dy > 90) viewerDlg?.close();
    else resetSwipe();
  }
  function openAttachment(e: MouseEvent) {
    // Let Cmd/Ctrl/Shift/middle-click open the file URL directly.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    const d = (e.currentTarget as HTMLElement).dataset;
    if (!d.attachmentSrc) return;
    popOpen = popHover = false;
    showViewer({ kind: d.attachmentKind ?? '', src: d.attachmentSrc, name: d.attachmentName ?? '', type: d.attachmentType ?? '' });
  }

  // Click-to-zoom on inline markdown images (only where the lightbox
  // exists, i.e. the paste has attachments — same guard as app.js).
  let mdBody: HTMLElement | undefined = $state();
  $effect(() => {
    void view?.rendered;
    const body = mdBody as HTMLElement | undefined;
    if (!body || !(viewerDlg as HTMLDialogElement | undefined)) return;
    const imgs: HTMLImageElement[] = Array.from(body.querySelectorAll('img'));
    const handlers = imgs.map((img) => {
      const h = (e: MouseEvent) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        const src = img.getAttribute('src') ?? '';
        showViewer({ kind: 'image', src, name: img.alt || src.split('/').pop() || '', type: '', });
      };
      img.addEventListener('click', h);
      return h;
    });
    return () => imgs.forEach((img, i) => img.removeEventListener('click', handlers[i]));
  });

  // Inline and tile images load top to bottom, nearest the reader first (paste#14).
  let pageEl: HTMLElement | undefined = $state();
  $effect(() => {
    void view?.rendered;
    void view?.attachments;
    if (!pageEl) return;
    return loadInOrder(pageEl);
  });

  // ── TOC scroll-spy ──
  let activeToc = $state<string | null>(null);
  function tocClick(e: MouseEvent, id: string) {
    const target = document.getElementById(id);
    if (!target) return;
    e.preventDefault();
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    goto('#' + id, { shallow: true, replace: true });
  }
  $effect(() => {
    const toc = view?.toc;
    activeToc = null;
    if (!toc || !mdBody) return;
    const ids = new Set(toc.map((t) => t.id));
    const headings = Array.from(mdBody.querySelectorAll<HTMLElement>('h2[id]')).filter((h) => ids.has(h.id));
    if (!headings.length) return;
    const aboveBand = () => {
      let pick: string | null = null;
      for (const h of headings) {
        if (h.getBoundingClientRect().top < 120) pick = h.id;
        else break;
      }
      return pick;
    };
    if (typeof IntersectionObserver !== 'undefined') {
      const visible = new Map<string, boolean>();
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((en) => visible.set(en.target.id, en.isIntersecting));
          let pick = aboveBand();
          if (!pick) pick = headings.find((h) => visible.get(h.id))?.id ?? null;
          activeToc = pick;
        },
        { rootMargin: '-100px 0px -55% 0px', threshold: [0, 1] },
      );
      headings.forEach((h) => io.observe(h));
      return () => io.disconnect();
    }
    const onScroll = () => activeToc = aboveBand() || headings[0].id;
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  });

  let deleteDlg: HTMLDialogElement | undefined = $state();
  function openDelete(e: MouseEvent) {
    e.preventDefault();
    openDialog(deleteDlg);
  }
</script>

<svelte:document onclick={onDocClick} onkeydown={onKeydown}></svelte:document>

{#snippet copyIcon()}
  <svg
    width="12"
    height="12"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <rect x="5" y="5" width="9" height="9" rx="1.5"></rect><path
      d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"
    ></path>
  </svg>
{/snippet}
{#snippet trashIcon(size: number)}
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path
      d="M3 4h10M6 4V2.5h4V4M5 4l.5 9a1.5 1.5 0 0 0 1.5 1.4h2a1.5 1.5 0 0 0 1.5-1.4L11 4"
    ></path>
  </svg>
{/snippet}
<!-- Icons drawn once per attachment (rail list, attachments menu): defined once here and
     referenced, so a paste with 200 attachments doesn't carry 400 copies (paste#26). -->
{#snippet iconSprite()}
  <svg
    width="0"
    height="0"
    style="position:absolute"
    aria-hidden="true"
    focusable="false"
  >
    <symbol id="i-file" viewBox="0 0 16 16">
      <path d="M3 2.5h7l3 3v8H3z"></path><path d="M10 2.5V5.5h3"></path>
    </symbol>

    <symbol id="i-video" viewBox="0 0 16 16">
      <rect x="2" y="4" width="9" height="8" rx="1"></rect><path d="M11 7l3-1.5v5L11 9z"></path>
    </symbol>

    <symbol id="i-image" viewBox="0 0 16 16">
      <rect x="2" y="2.5" width="12" height="11" rx="1.5"></rect><circle cx="6" cy="6.5" r="1.2"></circle><path d="M2.5 11l3-3 3.5 3.5 2-2 2.5 2.5"></path>
    </symbol>

    <symbol id="i-clip" viewBox="0 0 16 16">
      <path
        d="M11 8L7 12a3 3 0 0 1-4-4L9 2a2 2 0 0 1 3 3L7 11a1 1 0 0 1-1-1"
      ></path>
    </symbol>
  </svg>
{/snippet}

{#snippet icon(name: string, size: number)}
  <svg class="ic" width={size} height={size}><use href="#i-{name}"></use></svg>
{/snippet}

{#snippet fileIcon()}
  {@render icon('file', 14)}
{/snippet}

{#snippet mobileTopbar()}
  <span class="topbar-slot left">
    <a
      class="mt-link"
      href="/pastes"
      aria-label="Back to pastes"
    >
      <svg
        width="11"
        height="14"
        viewBox="0 0 11 14"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      ><path d="M9 1L2 7l7 6"></path></svg>

      Pastes
    </a>
  </span>
  <span class="topbar-slot center">
    {#if burnGate}
      <span class="mt-title">{data.meta.title}</span>
      <span class="mt-subtitle">/{burnGate.id}</span>
    {:else if p}
      <span class="mt-title">
        {isEncrypted ? (decrypted?.filename || 'paste') : (p.filename ? p.filename : 'paste')}
      </span>
      <span class="mt-subtitle">/{p.id}</span>
    {/if}
  </span>
  <span class="topbar-slot right">
    {#if view && !isBurned}
      <button
        type="button"
        class="mt-icon-btn"
        data-copy-link
        data-copy-value={copyLinkValue}
        aria-label={isEncrypted ? m.e2ee_copy_link_key() : 'Copy short link'}
        use:copyButton
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path
            d="M11 4.5 8 1.5l-3 3M8 1.5v9M2.5 10v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3"
          ></path>
        </svg>
      </button>
    {/if}
  </span>
{/snippet}

<svelte:head>
  {#if burnGate}
    <meta name="robots" content="noindex" />
    <meta property="og:site_name" content="paste" />
    <meta property="og:title" content="Protected paste · paste" />
    <meta name="twitter:card" content="summary" />
  {:else if view && p}
    {#if p.visibility !== 'public' || isEncrypted || !!view.burnState}
      <meta name="robots" content="noindex, nofollow" />
    {/if}
    <!-- Link previews (paste#22): chat apps read these without running JavaScript. -->
    <meta property="og:site_name" content="paste" />
    <meta property="og:type" content="website" />

    <meta
      property="og:title"
      content="{view.meta.title} · paste"
    />

    <meta property="og:url" content={view.meta.url} />

    {#if view.meta.description}
      <meta name="description" content={view.meta.description} />

      <meta
        property="og:description"
        content={view.meta.description}
      />
    {/if}
    {#if view.meta.image}
      <meta property="og:image" content={view.meta.image} />
      <meta name="twitter:card" content="summary_large_image" />
    {:else}
      <meta name="twitter:card" content="summary" />
    {/if}
  {/if}
</svelte:head>

{#if burnGate}
<Base base={data.base} title={data.meta.title} {mobileTopbar}>
  <section class="pw-gate-card">
    <div class="pw-gate-icon burn-gate-icon" aria-hidden="true">
      <svg
        width="20"
        height="20"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path
          d="M8.5 1.8c.4 2.2-1.8 3.2-1.8 5.2 0 1 .7 1.7 1.6 1.7 1.1 0 1.8-.9 1.9-2.2"
        />
        <path
          d="M10.2 6.5c1.5 1.1 2.3 2.5 2.3 4.1a4.5 4.5 0 1 1-8.5-1.1c0-2.5 1.7-4.4 4.5-7.7"
        />
      </svg>
    </div>
    <div class="state-eyebrow danger">
      <span>
        {burnGate.remaining === 1
          ? m.burn_gate_eyebrow_one()
          : m.burn_gate_eyebrow_many({ count: burnGate.remaining })}
      </span>
      <InfoTip label={m.burn_gate_info_label()} text={m.burn_gate_info_body()} />
    </div>
    <h1 class="state-title">
      {burnGate.remaining === 1 ? m.burn_gate_title_once() : m.burn_gate_title_many()}
    </h1>
    <p class="state-body"><code>{burnGate.shortHost}/{burnGate.id}</code></p>
    <form
      class="pw-gate-form"
      method="post"
      action="?/reveal"
      use:enhance={() => {
        revealing = true;
        return async ({ result }) => {
          revealing = false;
          await applyAction(result);
        };
      }}
    >
      <button type="submit" class="btn danger-solid pw-unlock" disabled={revealing}>
        {burnGate.remaining === 1 ? m.burn_gate_cta_burn() : m.burn_gate_cta_reveal()}
      </button>
    </form>
  </section>
</Base>
{:else if view && p}
<Base
  base={data.base}
  title={view.meta.title}
  navActive="reader"
  navReaderHref="/{p.id}"
  mobileTopbar={mobileTopbar}
>
  {@render iconSprite()}
<div class="shell rail-collapsed" id="view-shell" use:railShell>
    <aside class="rail" id="view-rail">
      <div class="rail-toggle-wrap">
        <button
          type="button"
          class="rail-toggle-btn"
          data-rail-toggle
          title="Toggle panel"
          aria-expanded="false"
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
      <div class="rail-collapsed-label">Details</div>
    </div>

    <div class="rail-body" data-rail-body data-rail-state="open">
        <div class="rail-label">Short link</div>
        <div class="short-link-card">
          <div class="value" title={copyLinkValue}>
            <span class="host">{view.shortHost}/</span><span class="slug">{p.id}</span>
          </div>
        <button type="button" class="copy" data-copy-link data-copy-value={copyLinkValue} use:copyButton>
          {@render copyIcon()}
          Copy
        </button>
        </div>

        <div class="rail-label top">Actions</div>
        <ul class="action-list">
          {#if !isBurned}
            <li>
              <a
                class="action-row"
                href="/{p.id}/raw"
                data-sveltekit-reload
              >
                <span class="icon">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                  ><path d="M2.5 3.5h11M2.5 8h11M2.5 12.5h7"></path></svg>
                </span>

                <span class="label">View raw</span>
              </a>
            </li>

            <li>
              <a
                class="action-row"
                href="/{p.id}/dl"
                data-sveltekit-reload
              >
                <span class="icon">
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
                    <path d="M8 2v9M4.5 7.5L8 11l3.5-3.5M3 13.5h10"></path>
                  </svg>
                </span>

                <span class="label">Download</span>
            {#if view.downloadExt}<span class="row-hint">{view.downloadExt}</span>{/if}
          </a></li>
          {/if}
          {#if view.isMarkdown && !isBurned}
            {#if view.renderedView}
              <li>
                <a class="action-row" href="/{p.id}?render=raw">
                  <span class="icon">
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.4"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    ><path d="M6 4L2 8l4 4M10 4l4 4-4 4"></path></svg>
                  </span>

                  <span class="label">View source</span>
          </a></li>
            {:else}
              <li>
                <a class="action-row" href="/{p.id}">
                  <span class="icon">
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
                      <path d="M2.5 4h11v8h-11z"></path><path d="M2.5 7h11"></path>
                    </svg>
                  </span>

                  <span class="label">Render as HTML</span>
          </a></li>
            {/if}
          {/if}
          {#if view.canEdit}
            <li>
              <a class="action-row" href="/{p.id}/edit">
                <span class="icon">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  ><path d="M11 2.5l2.5 2.5L6 12.5H3.5V10z"></path></svg>
                </span>

                <span class="label">Edit</span>
                <span class="row-hint">owner</span>
        </a></li>
          {/if}
          {#if view.canDelete}
            <li>
          <button type="button" class="action-row danger" data-open-dialog="#dlg-delete-paste" onclick={openDelete}>
                <span class="icon">{@render trashIcon(13)}</span>
                <span class="label">Delete</span>
                <span class="row-hint">owner</span>
              </button>
            </li>
          {/if}
        </ul>

        {#if view.toc}
          <div class="rail-label top">Contents</div>
          <nav class="toc-list" aria-label="Contents">
            {#each view.toc as t}
        <a class="toc-item{activeToc === t.id ? ' active' : ''}" href="#{t.id}" data-toc-id={t.id} onclick={(e) => tocClick(e, t.id)}>{t.title}</a>
            {/each}
          </nav>
        {/if}

        {#if p.kind === 'image'}
          <div class="rail-label top">Attachment</div>
          <div class="meta-attachment">
        <div class="att-thumb">
          {@render fileIcon()}
        </div>
            <div style="flex:1;min-width:0">
              <div class="name">{p.filename ? p.filename : 'image'}</div>
              <div class="meta">{view.sizeHuman} · inlined</div>
            </div>
          </div>
        {/if}

        {#if view.attachments.length}
          <div class="rail-label top">Attachments · {view.attachments.length}</div>
          <div class="attachment-list">
            {#each view.attachments as a}
        <a class="attachment-row" href="/{a.pasteId}/files/{a.name}" target="_blank" rel="noopener">
          <span class="att-thumb">
            {@render fileIcon()}
          </span>
                <span class="att-meta" style="flex:1;min-width:0">
                  <span class="name">{a.name}</span>

                  <span class="meta">
                    {humanBytes(a.size)}{a.contentType ? ` · ${a.contentType}` : ''}
                  </span>
                </span>
              </a>
            {/each}
            <div class="attachment-total">{view.attachmentsTot} total</div>
          </div>
        {/if}

        <div class="rail-label top">Metadata</div>
        <ul class="meta-list">
        <li><span class="k">ID</span><span class="v mono">{p.id}</span></li>
        <li><span class="k">Bytes</span><span class="v">{view.sizeHuman}</span></li>
        {#if view.lineCount}<li><span class="k">Lines</span><span class="v">{view.lineCount}</span></li>{/if}
        {#if p.language}<li><span class="k">Syntax</span><span class="v mono">{p.language}</span></li>{/if}
        {#if p.contentType}<li><span class="k">Type</span><span class="v mono">{p.contentType}</span></li>{/if}
        <li><span class="k">Visibility</span><span class="v">{p.visibility}</span></li>
        </ul>
      </div>
    </aside>

    <section class="article-shell" bind:this={pageEl}>
      <div class="article-wrap">
        <div class="article-eyebrow">
          <span class="strong">{p.visibility ? p.visibility : 'unlisted'}</span>
          <span class="sep">·</span>
          {#if view.protected}
            <!-- Everyone who can see the page sees the key (an unlocked visitor included);
               only the owner learns whether it is a generated passphrase. -->
          <span class="pw-marker" title="Password protected">
            <KeyIcon /> {view.canEdit && view.passwordGenerated ? 'Passphrase' : 'Password'}
          </span>
            <span class="sep">·</span>
          {/if}
          {#if isEncrypted}
            <span class="eyebrow-e2ee">{m.e2ee_eyebrow_label()}</span>
            <InfoTip label={m.e2ee_eyebrow_info_label()} text={m.e2ee_eyebrow_info_body()} />
            <span class="sep">·</span>
          {/if}
          {#if view.burnState}
            {#if view.burnState.burned}
              <span class="burn-marker">{m.burn_burned_label()}</span>
              <InfoTip label={m.burn_burned_info_label()} text={m.burn_burned_info_body()} />
            {:else}
              <span class="burn-marker">
                {m.burn_remaining_label({
                  remaining: view.burnState.remaining,
                  max: view.burnState.maxViews,
                })}
              </span>
              <InfoTip label={m.burn_remaining_info_label()} text={m.burn_remaining_info_body()} />
            {/if}
            <span class="sep">·</span>
          {/if}
          <span>{kindLabel}</span>
          {#if view.readingTime}
            <span class="sep">·</span>
            <span>{view.readingTime}</span>
          {/if}
          {#if view.attachments.length}
            <span class="eyebrow-spacer"></span>

            <span
              class="attachments-chip-wrap"
              data-attachments-wrap
              data-open={popShown ? '' : undefined}
              bind:this={popWrap}
            >
              <button
                type="button"
                class="attachments-chip"
                data-attachments-chip
                aria-expanded={popShown ? 'true' : 'false'}
                title="Show attachments"
                bind:this={popChip}
                onclick={popToggle}
              >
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
                    d="M11 8L7 12a3 3 0 0 1-4-4L9 2a2 2 0 0 1 3 3L7 11a1 1 0 0 1-1-1"
                  ></path>
                </svg>

                <span>{view.attachments.length}</span>

                <svg
                  width="8"
                  height="8"
                  viewBox="0 0 8 8"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  class="chevron"
                ><path d="M2 3l2 2 2-2"></path></svg>
              </button>
              <div class="attachments-pop" inert={!popShown}>
                <div class="attachments-pop-head">
                  <span class="attachments-pop-title">Attachments</span>
                  <span class="attachments-pop-meta">{view.attachments.length} · {view.attachmentsTot}</span>
                </div>
                <div class="attachments-pop-list">
                  {#each view.attachments as a}
                <a class="attachments-pop-row" href="/{a.pasteId}/files/{a.name}"
                      data-open-attachment
                      data-attachment-kind={kindOf(a.contentType)}
                      data-attachment-name={a.name}
                      data-attachment-src="/{a.pasteId}/files/{a.name}"
                      data-attachment-type={a.contentType}
                   onclick={openAttachment}>
                      <span class="pop-icon">
                    {@render icon(a.contentType.startsWith('video/') ? 'video' : a.contentType.startsWith('image/') ? 'image' : 'clip', 13)}
                      </span>
                      <span class="pop-text">
                        <span class="pop-name">{a.name}</span>

                        <span class="pop-meta">
                          {humanBytes(a.size)}{a.contentType ? ` · ${a.contentType}` : ''}
                        </span>
                      </span>
                    </a>
                  {/each}
                </div>

                <a
                  class="attachments-pop-foot"
                  href="#attachments"
                  onclick={() => popOpen = popHover = false}
                >
                  <span class="pop-foot-lead">
                    Jump to attachments

                    <svg
                      width="9"
                      height="9"
                      viewBox="0 0 9 9"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    ><path d="M4.5 1.5v6M2 5l2.5 2.5L7 5"></path></svg>
                  </span>
                </a>
              </div>
            </span>
          {/if}
        </div>

        <h1 class="article-title">{displayTitle}</h1>

        {#if !isBurned}
          <div class="short-link-card mobile-inline">
            <div class="value" title={copyLinkValue}>
              <span class="host">{view.shortHost}/</span><span class="slug">{p.id}</span>
            </div>
            <button type="button" class="copy" data-copy-link data-copy-value={copyLinkValue} use:copyButton>
              {@render copyIcon()}
              Copy
            </button>
          </div>
        {/if}

        <div class="article-author-row">
          {#if p.ownerName}
            <div class="who">
              <span class="avatar sm">{initials(p.ownerName)}</span>
              <span>{p.ownerName}</span>
            </div>
            <span class="sep">·</span>
          {/if}
          <span title={fmtStamp(p.createdAt)}>Published {view.publishedAgo}</span>
          {#if p.expiresAt}
            <span class="sep">·</span>
            <span title={fmtStamp(p.expiresAt)}>Expires {view.expiresHuman}</span>
          {/if}
        </div>

        {#if !isBurned}
        <div class="article-actions">
          <button
            type="button"
            class="btn primary"
            data-copy-link
            data-copy-value={copyLinkValue}
            use:copyButton
          >{@render copyIcon()} <span>{isEncrypted ? m.e2ee_copy_link_key() : 'Copy short link'}</span></button>

          <a
            class="btn ghost"
            href="/{p.id}/raw"
            data-sveltekit-reload
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
            ><path d="M2.5 3.5h11M2.5 8h11M2.5 12.5h7"></path></svg>

            Raw
          </a>

          <a
            class="btn ghost"
            href="/{p.id}/dl"
            data-sveltekit-reload
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M8 2v9M4.5 7.5L8 11l3.5-3.5M3 13.5h10"></path>
            </svg>

            Download
          </a>
          {#if view.isMarkdown}
            {#if view.renderedView}
              <a class="btn ghost" href="/{p.id}?render=raw">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                ><path d="M6 4L2 8l4 4M10 4l4 4-4 4"></path></svg>

                Source
              </a>
            {:else}
              <a class="btn ghost" href="/{p.id}">
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M2.5 4h11v8h-11z"></path><path d="M2.5 7h11"></path>
                </svg>

                Render
              </a>
            {/if}
          {/if}
          {#if view.canEdit}
            <div class="pw-pop-anchor">
              <button
                type="button"
                class="btn ghost"
                class:pw-on={view.protected}
                aria-haspopup="dialog"
                aria-expanded={pwOpen ? 'true' : 'false'}
                bind:this={pwBtn}
                onclick={pwToggle}
              ><KeyIcon size={12} /> Password</button>

              <dialog
                class="pw-pop"
                aria-label="Password"
                bind:this={pwDlg}
                style:top="{pwAt.top}px"
                style:left="{pwAt.left}px"
                oncancel={(e) => {
                  e.preventDefault();
                  pwOpen = false;
                }}
                onclose={() => pwOpen = false}
                onclick={(e) => {
                  if (e.target === pwDlg) pwOpen = false;
                }}
              >
                {#if pwOpen}
                  {#if pwMode === 'change'}
                    <form class="pw-pop-form" onsubmit={pwSave}>
                <span class="pw-pop-title">{view.protected ? 'Change password' : 'Set a password'}</span>
                <PasswordInput bind:value={pwNew} label="New password" placeholder="New password" autofocus />
                <span class="pw-pop-body">
                  {view.protected
                    ? 'Anyone already unlocked has to enter the new one.'
                    : 'Visitors will need it to open this paste.'}
                </span>
                      <span class="pw-pop-actions">
                        <button
                          type="submit"
                          class="btn small primary"
                          disabled={pwBusy || pwNew.trim() === ''}
                        >Save</button>

                        <button
                          type="button"
                          class="btn small"
                          onclick={() => pwMode = 'menu'}
                        >Cancel</button>
                      </span>
                    </form>
                  {:else if view.protected}
                    <span class="pw-pop-title">Password protected</span>
              <span class="pw-pop-body">
                Visitors need the {view.passwordGenerated ? 'passphrase' : 'password'}.
                You can open it without one while signed in.
              </span>
                    <span class="pw-pop-actions">
                      <button
                        type="button"
                        class="btn small"
                        onclick={() => pwMode = 'change'}
                      >Change</button>

                      {#if view.passwordGenerated}
                <button type="button" class="btn small" disabled={pwBusy} onclick={pwGenerate}>Reset</button>
                      {/if}
                <button type="button" class="btn small danger" disabled={pwBusy} onclick={pwRemove}>Remove</button>
                    </span>
                  {:else}
                    <span class="pw-pop-title">No password</span>
              <span class="pw-pop-body">Anyone who can see this paste can open it. Add a password and visitors will need it too.</span>
                    <span class="pw-pop-actions">
                      <button
                        type="button"
                        class="btn small"
                        onclick={() => pwMode = 'change'}
                      >Set password</button>

                      <button
                        type="button"
                        class="btn small"
                        disabled={pwBusy}
                        onclick={pwGenerate}
                      >Generate</button>
                    </span>
                  {/if}
                {/if}
              </dialog>
            </div>
            <a class="btn ghost" href="/{p.id}/edit">
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              ><path d="M11 2.5l2.5 2.5L6 12.5H3.5V10z"></path></svg>

              Edit
            </a>
          {/if}
          {#if view.canDelete}
        <button type="button" class="btn ghost danger" data-open-dialog="#dlg-delete-paste" onclick={openDelete}>
          {@render trashIcon(12)}
          Delete
        </button>
          {/if}
        </div>
        {/if}

      </div>

      <article class="article-body">
        {#if isEncrypted}
          <EncryptedViewer
            envelope={view.body}
            pasteId={p.id}
            shortLink={view.shortLink}
            shortHost={view.shortHost}
            onDecrypted={(payload, fullUrl) => {
              decrypted = payload;
              decryptedUrl = fullUrl;
            }}
          />
        {:else if p.kind === 'image'}
          <figure class="image"><img src={view.inlineImageSrc ?? `/${p.id}/raw`} alt={p.filename} /></figure>
        {:else if p.kind === 'video'}
          <figure class="video">
          <VideoPlayer
            src="/{p.id}/raw"
            type={p.contentType}
            media={view.media}
            copy={view.copy ?? null}
            downloadHref="/{p.id}/dl"
          />
          </figure>
        {:else if p.kind === 'text'}
          {#if view.liveParts.length}
          <div class:markdown-body={view.renderedView} bind:this={mdBody}>
              {#each view.liveParts as part}
              {#if 'html' in part}{@html part.html}{:else}
                {#key part.source}
                  <LivePage
                    source={part.source}
                    src={`/${p.id}/page${part.block < 0 ? '' : `?block=${part.block}`}`}
                    enabled={view.live}
                    canEnable={view.canEnableLive}
                    onenable={async () => {
                      const r = await fetch(`/api/pastes/${p.id}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ live: true }),
                      });
                      if (r.ok) {
                        await invalidateAll();
                        toast({ tone: 'success', title: 'Live page on' });
                      } else {
                        toast({ tone: 'error', title: "Couldn't turn on" });
                      }
                    }}
                  />
                {/key}
                {/if}
              {/each}
            </div>
          {:else if view.renderedView}
            <div class="markdown-body" bind:this={mdBody}>{@html view.rendered}</div>
          {:else}
            <CodeViewer body={view.body} language={p.language} filename={p.filename} shortLink={view.shortLink} />
          {/if}
        {:else}
        <p class="binary">Binary file — <a href="/{p.id}/dl" data-sveltekit-reload>download</a> to view.</p>
        {/if}
      </article>

      {#if view.attachments.length}
        <section class="attachments-strip" id="attachments">
          <div class="attachments-strip-head">
            <span class="attachments-strip-label">Attachments · {view.attachments.length}</span>
            <span class="attachments-strip-total">{view.attachmentsTot} total</span>
          </div>
          <div class="attachments-strip-grid">
            {#each view.attachments as a}
              {@const isVideo = a.contentType.startsWith('video/')}
              {@const isImage = a.contentType.startsWith('image/')}
              {#snippet tile()}
                <div class="tile-preview">
                  {#if isVideo}
                    <video
                      class="tile-media"
                      muted
                      preload="metadata"
                      playsinline
                    >
                      <source
                        src="/{a.pasteId}/files/{a.name}#t=0.1"
                        type={a.contentType}
                      />
                    </video>
                    <span class="tile-play">
                      <svg
                        width="11"
                        height="13"
                        viewBox="0 0 11 13"
                        fill="currentColor"
                      ><path d="M0 0v13l11-6.5z"></path></svg>
                    </span>
                  {:else if isImage}
                    <img
                      class="tile-media"
                      src="/{a.pasteId}/files/{a.name}"
                      alt={a.name}
                      loading="lazy"
                      decoding="async"
                    />
                  {:else}
                    <div class="tile-file">
                      <svg
                        width="20"
                        height="20"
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

                      <span class="tile-ext">{a.contentType ? a.contentType : 'file'}</span>
                    </div>
                  {/if}
                </div>
                <div class="tile-meta">
                  <span class="tile-name" title={a.name}>{a.name}</span>
                  <span class="tile-size">{humanBytes(a.size)}</span>
                </div>
              {/snippet}
              {#if isVideo || isImage}
          <a class="attachments-tile{isVideo ? ' kind-video' : ' kind-image'}"
                  href="/{a.pasteId}/files/{a.name}"
                  data-open-attachment
                  data-attachment-kind={isVideo ? 'video' : 'image'}
                  data-attachment-name={a.name}
                  data-attachment-src="/{a.pasteId}/files/{a.name}"
                  data-attachment-type={a.contentType}
             onclick={openAttachment}>{@render tile()}</a>
              {:else}
          <a class="attachments-tile kind-file"
                  href="/{a.pasteId}/files/{a.name}"
             target="_blank" rel="noopener">{@render tile()}</a>
              {/if}
            {/each}
          </div>
        </section>

        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->

        <dialog
          id="dlg-attachment"
          class="attachment-viewer"
          bind:this={viewerDlg}
          use:dialogCloser
          onclose={viewerClosed}
          onclick={viewerClick}
          onkeydown={viewerKey}
          ontouchstart={swipeStart}
          ontouchmove={swipeMove}
          ontouchend={swipeEnd}
          ontouchcancel={resetSwipe}
        >
          <button
            type="button"
            class="dialog-close"
            data-dialog-close
            aria-label="Close"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
            ><path d="M4 4l8 8M12 4l-8 8"></path></svg>
          </button>
      <div class="viewer-body" data-viewer-body bind:this={viewerBody}>
            {#if viewer && viewer.kind === 'video'}
              <!-- svelte-ignore a11y_media_has_caption -->
          {#key viewer.src}<VideoPlayer src={viewer.src} type={viewer.type} media={viewer.media ?? null} copy={viewer.copy ?? null} downloadHref="{viewer.src}/dl" autoplay preload="auto" />{/key}
            {:else if viewer}
              <img
                src={viewer.src}
                alt={viewer.name}
                draggable="false"
              />
            {/if}
            {#if paging}
          <button type="button" class="v-nav v-prev" aria-label="Previous" onclick={() => step(-1)}>‹</button>
          <button type="button" class="v-nav v-next" aria-label="Next" onclick={() => step(1)}>›</button>
            {/if}
          </div>
          {#if paging && viewer}
        <div class="v-strip" role="group" aria-label="All images and videos" bind:this={strip}>
              {#each media as m, i (m.src)}
                <button
                  type="button"
                  class="v-thumb"
                  class:on={i === at}
                  aria-current={i === at ? 'true' : undefined}
                  aria-label={m.name}
                  onclick={() => showAt(i)}
                >
                  {#if m.kind === 'video'}
                    <span class="v-thumb-video" aria-hidden="true">▶</span>
                  {:else}
                    <img alt="" loading="lazy" decoding="async" src={m.src} />
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
          <div class="viewer-foot">
        {#if paging}<span class="v-count" aria-live="polite">{at! + 1} / {media.length}</span>{/if}
            <span class="viewer-name" data-viewer-name>{viewer?.name ?? ''}</span>

            <a
              class="btn small"
              data-viewer-download
              download={viewer ? viewer.name : ''}
              href={viewer?.src}
              data-sveltekit-reload
            >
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
                <path d="M8 2v9M4.5 7.5L8 11l3.5-3.5M3 13.5h10"></path>
              </svg>

              Download
            </a>
          </div>
        </dialog>
      {/if}
    </section>
  </div>
  {#if view.canEdit}
    <PassphraseDialog
      link={view.shortLink}
      linkLabel="{view.shortHost}/{p.id}"
      phrase={revealPhrase}
      onOwn={pwOwn}
      onclose={() => revealPhrase = ''}
    />
  {/if}
  {#if view.canDelete}
<dialog id="dlg-delete-paste" class="narrow" bind:this={deleteDlg} use:dialogCloser>
      <form method="post" action="/{p.id}/delete">
        <div class="dialog-head">
          <div class="dialog-eyebrow danger">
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
                d="M3 4h10M6 4V2.5h4V4M5 4l.5 9a1.5 1.5 0 0 0 1.5 1.4h2a1.5 1.5 0 0 0 1.5-1.4L11 4"
              ></path>
            </svg>

            Permanent
          </div>
          <h2 class="dialog-title">Delete this paste?</h2>

          <button
            type="button"
            class="dialog-close"
            data-dialog-close
            aria-label="Close"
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
      <p>The short link will return <code>410 Gone</code>. The paste's blob is removed from storage; old references won't recover it.</p>
          <div class="token-mini">
            <div style="flex:1">
              <div class="name">{displayTitle}</div>
              <div class="meta">{view.shortHost}/{p.id} · {view.sizeHuman}</div>
            </div>
          </div>
        </div>
        <div class="dialog-foot">
          <span class="spacer"></span>
          <button type="button" class="btn" data-dialog-close>Cancel</button>
          <button type="submit" class="btn danger">Delete paste</button>
        </div>
      </form>
    </dialog>
  {/if}
</Base>
{/if}
