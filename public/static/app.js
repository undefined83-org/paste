// app.js — small client-side UX behaviours that don't change what the
// server does. Everything degrades gracefully without JS: forms still
// submit, rails stay collapsed/open in their default state, etc.

(function () {
  // ── Toast stack ──────────────────────────────────────────────────
  // Bottom-right floating notifications used in place of window.alert()
  // for PATCH/POST feedback. Success/info auto-dismiss after 6 s; error
  // is sticky until the user closes it, and may carry a Retry button
  // that re-runs the original action via a callback.
  function ensureStack() {
    let s = document.querySelector(".toast-stack");
    if (!s) {
      s = document.createElement("div");
      s.className = "toast-stack";
      document.body.appendChild(s);
    }
    return s;
  }
  function toast(opts) {
    const tone = opts.tone || "info";
    const stack = ensureStack();
    const t = document.createElement("div");
    t.className = "toast " + tone;
    const iconSvg =
      tone === "success"
        ? '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3 3 7-7"/></svg>'
        : tone === "error"
        ? '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6"/><circle cx="8" cy="5.5" r="0.8" fill="currentColor"/><path d="M8 8v3.5"/></svg>';
    const actionHTML = opts.action
      ? `<div class="actions"><button type="button" data-toast-retry>
           <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3 8a5 5 0 1 0 1.5-3.5M3 3v2.5h2.5"/></svg>
           ${opts.action}
         </button></div>`
      : "";
    t.innerHTML = `
      <div class="stripe"></div>
      <div class="body">
        <div class="head">
          <span class="icon">${iconSvg}</span>
          <span class="title"></span>
          <button type="button" class="close" data-toast-close aria-label="Dismiss">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>
          </button>
        </div>
        <div class="desc"></div>
        ${actionHTML}
      </div>`;
    // Set title/body as textContent / innerHTML so callers can pass plain
    // strings without worrying about XSS in the title, and an HTML
    // fragment in the body when they actually need code spans etc.
    t.querySelector(".title").textContent = opts.title || "";
    const desc = t.querySelector(".desc");
    if (typeof opts.body === "string") desc.textContent = opts.body;
    else if (opts.body instanceof Node) desc.appendChild(opts.body);
    else if (opts.bodyHTML) desc.innerHTML = opts.bodyHTML;
    stack.appendChild(t);
    const close = () => { t.remove(); };
    t.querySelector("[data-toast-close]").addEventListener("click", close);
    if (opts.action && opts.onRetry) {
      t.querySelector("[data-toast-retry]").addEventListener("click", () => {
        close();
        opts.onRetry();
      });
    }
    if (tone !== "error") setTimeout(close, opts.duration || 6000);
    return close;
  }
  // Expose so other code in this IIFE (and inline scripts) can call it.
  window.pasteToast = toast;

  // ── Theme toggle ─────────────────────────────────────────────────
  // The pre-paint bootstrap in base.html reads localStorage and sets
  // data-theme already. The button just flips between light/dark and
  // persists the choice. "system" (no attribute) is reached by visiting
  // the page with no saved preference; we don't expose a manual reset
  // from the toggle because three states + one button is confusing.
  const toggle = document.getElementById("theme-toggle");
  if (toggle) {
    toggle.addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      let next;
      if (cur === "dark") next = "light";
      else if (cur === "light") next = "dark";
      else {
        // Currently following system. Flip to the opposite of system so
        // the click visibly does something.
        const sysDark = window.matchMedia &&
          window.matchMedia("(prefers-color-scheme: dark)").matches;
        next = sysDark ? "light" : "dark";
      }
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("paste-theme", next); } catch { /* storage unavailable in private mode */ }
    });
  }

  // ── Settings rail (avatar drawer) ────────────────────────────────
  // The topbar avatar is a button — clicking it toggles the right-side
  // settings rail instead of navigating to /account directly. On the
  // /account page itself, body[data-settings-rail="persistent"] keeps
  // the rail pinned open and the toggle becomes a no-op (the rail is
  // the page chrome there, so it shouldn't slide away).
  //
  // The rail closes on Esc, on scrim click, and on clicks of any
  // [data-settings-close] element (e.g. when an inner link wants to
  // close before navigating).
  const settingsRail = document.getElementById("settings-rail");
  const avatarBtn = document.getElementById("avatar-toggle");
  if (settingsRail && avatarBtn) {
    const persistent = document.body.dataset.settingsRail === "persistent";
    const openSettings = () => {
      if (persistent) return;
      settingsRail.setAttribute("aria-hidden", "false");
      avatarBtn.setAttribute("aria-expanded", "true");
    };
    const closeSettings = () => {
      if (persistent) return;
      settingsRail.setAttribute("aria-hidden", "true");
      avatarBtn.setAttribute("aria-expanded", "false");
    };
    avatarBtn.addEventListener("click", (e) => {
      e.preventDefault();
      if (persistent) return; // /account: rail is always visible
      const open = settingsRail.getAttribute("aria-hidden") === "false";
      open ? closeSettings() : openSettings();
    });
    // Close on Esc.
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && settingsRail.getAttribute("aria-hidden") === "false") {
        closeSettings();
      }
    });
    // Close on scrim / explicit close affordances.
    document.querySelectorAll("[data-settings-close]").forEach((el) => {
      el.addEventListener("click", closeSettings);
    });
  }

  // ── Rail collapse / expand ───────────────────────────────────────
  // Shell elements wear `.shell.rail-collapsed` when in narrow mode.
  // Each rail has two children — the collapsed strip and the expanded
  // body — with `hidden` on whichever the current state hides. The
  // toggle buttons (any with [data-rail-toggle]) flip both.
  const shells = document.querySelectorAll(".shell");
  shells.forEach((shell) => {
    const railID = shell.querySelector(".rail")?.id;
    // Persist the open/collapsed state per shell so a user's preference
    // sticks between visits.
    const key = railID ? "paste-rail-" + railID : null;
    if (key) {
      try {
        const saved = localStorage.getItem(key);
        if (saved === "open") shell.classList.remove("rail-collapsed");
        else if (saved === "collapsed") shell.classList.add("rail-collapsed");
      } catch { /* storage unavailable in private mode */ }
    }
    syncRail(shell);
    // The transition on .shell's grid-template-columns is gated behind
    // a .ready class so the very first frame (with persisted-collapsed
    // state already applied) doesn't animate from the server default
    // open → closed. After one rAF the class lands and future user
    // toggles animate normally.
    //
    // We also drop the `rail-prepaint` class on <html> here. The head
    // injects a <style> with rules scoped under that class that pin
    // the .shell's column + strip/body visibility to the persisted
    // state before first paint. Once JS has applied the .rail-collapsed
    // class to the shell itself (above) and synced the [hidden]
    // attributes (syncRail), the pre-paint stylesheet is redundant —
    // and would otherwise lock the state against user toggles, since
    // its `:has()` selector outranks `.shell.rail-collapsed`.
    requestAnimationFrame(() => {
      shell.classList.add("ready");
      document.documentElement.classList.remove("rail-prepaint");
    });
    shell.querySelectorAll("[data-rail-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        shell.classList.toggle("rail-collapsed");
        syncRail(shell);
        if (key) {
          try {
            localStorage.setItem(
              key,
              shell.classList.contains("rail-collapsed") ? "collapsed" : "open",
            );
          } catch { /* storage unavailable in private mode */ }
        }
      });
    });
  });

  function syncRail(shell) {
    // The new layered-cross-fade design (whFcftrAElgrQERskmIU9g)
    // renders both .rail-collapsed-strip and .rail-body simultaneously
    // and drives visibility from CSS based on the .shell.rail-collapsed
    // class — no [hidden] attribute toggling needed. We only need to
    // keep the persistent toggle's aria/title in sync with state.
    const collapsed = shell.classList.contains("rail-collapsed");
    shell.querySelectorAll(".rail-toggle-btn").forEach((btn) => {
      btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      btn.setAttribute("title", collapsed ? "Expand panel" : "Collapse panel");
    });
  }

  // ── Visibility radios — keep the .active styling in sync ─────────
  // The radios drive the actual form value; the `.active` class is just
  // a visual indicator (checkmark, accent border). Without this the
  // user can click Public/Private but the styling stays on Unlisted.
  document.querySelectorAll('input[type="radio"][name="visibility"]').forEach((input) => {
    input.addEventListener("change", () => {
      const list = input.closest(".vis-list");
      if (!list) return;
      list.querySelectorAll(".vis-row").forEach((row) => {
        const r = row.querySelector('input[type="radio"]');
        row.classList.toggle("active", !!r && r.checked);
      });
    });
  });

  // ── Short-link Auto/Custom segmented switch + live availability ──
  document.querySelectorAll("[data-short-link]").forEach((root) => {
    const buttons = root.querySelectorAll(".segmented button");
    const autoView = root.querySelector("[data-auto]");
    const slugInput = root.querySelector("[data-slug]");
    const slugField = root.querySelector("[data-slug-field]");
    const slugState = root.querySelector("[data-slug-state]");
    const help = root.querySelector("[data-slug-help]");

    const helpDefault = {
      auto: "5-char base32 · collision-resistant up to ~33M pastes",
      custom: "Lowercase, digits, hyphens · 3–40 chars",
    };

    function setState(state, message) {
      if (slugField) {
        slugField.classList.remove("state-taken", "state-invalid", "state-available");
        if (state === "taken")     slugField.classList.add("state-taken");
        if (state === "invalid")   slugField.classList.add("state-invalid");
        if (state === "available") slugField.classList.add("state-available");
      }
      if (!slugState) return;
      slugState.hidden = !state || state === "idle";
      slugState.dataset.state = state || "";
      slugState.innerHTML = "";
      const span = (txt, prefix) => {
        if (prefix) slugState.appendChild(prefix);
        const s = document.createElement("span");
        s.textContent = txt;
        slugState.appendChild(s);
      };
      if (state === "checking") {
        const sp = document.createElement("span"); sp.className = "slug-spinner";
        span("Checking…", sp);
      } else if (state === "available") {
        const i = mkIcon('<path d="M3 8.5l3 3 7-7"/>', 12, 1.6);
        span("Available", i);
      } else if (state === "taken") {
        const i = mkIcon('<path d="M4 4l8 8M12 4l-8 8"/>', 11, 1.6);
        span("Taken", i);
      } else if (state === "invalid") {
        const i = mkIcon('<path d="M8 2L1.5 13.5h13zM8 6.5v4M8 12.2v0.3"/>', 11, 1.4);
        span("Invalid", i);
      }
      if (help) {
        help.textContent = message || helpDefault[
          slugInput && !slugInput.hidden ? "custom" : "auto"
        ];
        help.dataset.tone =
          state === "available" ? "success" :
          (state === "taken" || state === "invalid") ? "error" : "";
      }
    }
    function mkIcon(d, size, stroke) {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("width", size); svg.setAttribute("height", size);
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", String(stroke));
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      svg.innerHTML = d;
      return svg;
    }

    buttons.forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        buttons.forEach((b) => b.classList.toggle("active", b === btn));
        const mode = btn.dataset.mode;
        if (autoView) autoView.hidden = mode !== "auto";
        if (slugInput) {
          slugInput.hidden = mode !== "custom";
          if (mode === "custom") slugInput.focus();
          else { slugInput.value = ""; setState("idle"); }
        }
        if (help) {
          help.textContent = helpDefault[mode] || helpDefault.auto;
          help.dataset.tone = "";
        }
      });
    });

    if (slugInput) {
      let timer = null;
      let inFlight = null;
      const SLUG_RE = /^[a-z0-9-]{3,40}$/;
      slugInput.addEventListener("input", () => {
        const v = slugInput.value.trim();
        if (timer) clearTimeout(timer);
        if (inFlight) inFlight.abort();
        if (v === "") { setState("idle"); return; }
        if (!SLUG_RE.test(v)) {
          setState("invalid", "Lowercase letters, digits, and hyphens only (3–40 chars).");
          return;
        }
        setState("checking");
        timer = setTimeout(async () => {
          inFlight = new AbortController();
          try {
            const res = await fetch("/api/slug/" + encodeURIComponent(v), {
              method: "HEAD",
              signal: inFlight.signal,
            });
            if (res.status === 200) {
              setState("available", "Available. Reserved on publish.");
            } else if (res.status === 409) {
              setState("taken", "Taken. Try a longer or more specific slug.");
            } else if (res.status === 400) {
              setState("invalid",
                res.headers.get("X-Slug-Reason") ||
                "Invalid. Lowercase letters, digits, hyphens only.");
            } else {
              setState("idle", helpDefault.custom);
            }
          } catch (err) {
            if (err.name !== "AbortError") setState("idle", helpDefault.custom);
          }
        }, 350);
      });
    }
  });

  // ── Dialog framework ─────────────────────────────────────────────
  // Native <dialog>.showModal() handles ESC + focus trap + ::backdrop.
  // We just wire open/close buttons.
  function openDialog(sel) {
    const dlg = typeof sel === "string" ? document.querySelector(sel) : sel;
    if (!dlg || typeof dlg.showModal !== "function") return;
    dlg.showModal();
  }
  function closeDialog(dlg) {
    if (dlg && typeof dlg.close === "function") dlg.close();
  }
  // [data-open-dialog="#dlg-id"] opens the matching dialog.
  document.querySelectorAll("[data-open-dialog]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      openDialog(btn.dataset.openDialog);
    });
  });
  // [data-dialog-close] closes its containing <dialog>.
  document.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const dlg = btn.closest("dialog");
      closeDialog(dlg);
    });
  });
  // Auto-show the token-reveal dialog on page load when its parent
  // page rendered one (i.e. ?new=<token> path on /account). Scrub
  // ?new= from the address bar immediately so refreshes don't re-show
  // the token and the secret doesn't sit in browser history.
  document.querySelectorAll("dialog[data-autoshow]").forEach((d) => {
    openDialog(d);
    if (location.search.includes("new=") && window.history && history.replaceState) {
      const url = new URL(location.href);
      url.searchParams.delete("new");
      history.replaceState(null, "", url.pathname + (url.search || "") + url.hash);
    }
  });

  // ── Attachments chip popover ─────────────────────────────────────
  // Clicking the chip toggles the popover open (data-open attribute
  // on the wrap). CSS keeps the :hover-open path working for mouse
  // users; this just handles the click-to-pin case. Click outside
  // closes; Esc closes; the popover's footer link is what actually
  // jumps to #attachments.
  document.querySelectorAll("[data-attachments-chip]").forEach((chip) => {
    const wrap = chip.closest("[data-attachments-wrap]");
    if (!wrap) return;
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      const open = wrap.hasAttribute("data-open");
      if (open) {
        wrap.removeAttribute("data-open");
        chip.setAttribute("aria-expanded", "false");
      } else {
        wrap.setAttribute("data-open", "");
        chip.setAttribute("aria-expanded", "true");
      }
    });
  });
  // Outside-click closes any pinned popover.
  document.addEventListener("click", (e) => {
    document.querySelectorAll("[data-attachments-wrap][data-open]").forEach((wrap) => {
      if (!wrap.contains(e.target)) {
        wrap.removeAttribute("data-open");
        const chip = wrap.querySelector("[data-attachments-chip]");
        if (chip) chip.setAttribute("aria-expanded", "false");
      }
    });
  });
  // Esc closes.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    document.querySelectorAll("[data-attachments-wrap][data-open]").forEach((wrap) => {
      wrap.removeAttribute("data-open");
      const chip = wrap.querySelector("[data-attachments-chip]");
      if (chip) chip.setAttribute("aria-expanded", "false");
    });
  });
  // Clicking any link inside an open popover (an attachment row or
  // the "Jump to attachments" footer) closes it after the click —
  // the navigation/lightbox-open still happens; the popover just
  // stops covering the page.
  document.querySelectorAll("[data-attachments-wrap] a").forEach((link) => {
    link.addEventListener("click", () => {
      const wrap = link.closest("[data-attachments-wrap]");
      if (!wrap) return;
      wrap.removeAttribute("data-open");
      const chip = wrap.querySelector("[data-attachments-chip]");
      if (chip) chip.setAttribute("aria-expanded", "false");
    });
  });

  // ── Attachment lightbox ──────────────────────────────────────────
  // Tiles with [data-open-attachment] in the View page's attachments
  // strip open a shared <dialog id="dlg-attachment"> with a full-size
  // player/image. On close we clear the body so a paused video stops
  // buffering. Ctrl/Cmd+click still falls through to the href for
  // "open in new tab" — we only intercept the plain click.
  const viewerDlg = document.getElementById("dlg-attachment");
  if (viewerDlg) {
    const viewerBody = viewerDlg.querySelector("[data-viewer-body]");
    const viewerName = viewerDlg.querySelector("[data-viewer-name]");
    const viewerDl   = viewerDlg.querySelector("[data-viewer-download]");
    document.querySelectorAll("[data-open-attachment]").forEach((tile) => {
      tile.addEventListener("click", (e) => {
        // Let Cmd/Ctrl/Shift/middle-click open the raw URL directly.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        e.preventDefault();
        const kind = tile.dataset.attachmentKind;
        const src  = tile.dataset.attachmentSrc;
        const name = tile.dataset.attachmentName;
        const type = tile.dataset.attachmentType;
        if (!src) return;
        viewerName.textContent = name || "";
        viewerDl.href = src;
        viewerDl.setAttribute("download", name || "");
        viewerBody.innerHTML = "";
        if (kind === "video") {
          const v = document.createElement("video");
          v.controls = true;
          v.autoplay = true;
          v.playsInline = true;
          v.setAttribute("preload", "auto");
          const s = document.createElement("source");
          s.src = src;
          if (type) s.type = type;
          v.appendChild(s);
          viewerBody.appendChild(v);
        } else {
          const img = document.createElement("img");
          img.src = src;
          img.alt = name || "";
          viewerBody.appendChild(img);
        }
        openDialog(viewerDlg);
      });
    });
    // Clear the body on close so the video stops + memory frees.
    viewerDlg.addEventListener("close", () => {
      viewerBody.innerHTML = "";
    });
    // Click the ::backdrop (i.e. any click whose target IS the
    // dialog itself, not a child) closes — matches the existing UX
    // pattern for other dialogs.
    viewerDlg.addEventListener("click", (e) => {
      if (e.target === viewerDlg) closeDialog(viewerDlg);
    });

    // Click-to-zoom on inline markdown images. Standard CommonMark
    // images render at natural aspect ratio (.markdown-body img CSS
    // keeps them at max-width:100%) which can be tall for phone
    // screenshots — clicking opens the same lightbox the attachment
    // tiles use so the full image is visible without taking over
    // the article column. Cmd/Ctrl-click falls through to the
    // default (no-op for <img>, but matches user expectation).
    document.querySelectorAll(".markdown-body img").forEach((img) => {
      img.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        viewerName.textContent = img.alt || img.src.split("/").pop() || "";
        viewerDl.href = img.src;
        viewerDl.setAttribute("download", img.alt || "");
        viewerBody.innerHTML = "";
        const big = document.createElement("img");
        big.src = img.src;
        big.alt = img.alt || "";
        viewerBody.appendChild(big);
        openDialog(viewerDlg);
      });
    });
  }

  // Revoke-token: populate the shared dialog from the row that opened
  // it, then call .showModal().
  document.querySelectorAll("[data-revoke-token]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dlg = document.getElementById("dlg-revoke-token");
      if (!dlg) return;
      const form = dlg.querySelector("#revoke-token-form");
      if (form) form.action = "/account/tokens/" + btn.dataset.hash + "/delete";
      const name = dlg.querySelector("[data-revoke-name]");
      const meta = dlg.querySelector("[data-revoke-meta]");
      if (name) name.textContent = btn.dataset.name || "—";
      if (meta) meta.textContent = btn.dataset.meta || "—";
      openDialog(dlg);
    });
  });

  // ── Copy-to-clipboard ────────────────────────────────────────────
  document.querySelectorAll("[data-copy-link],[data-copy-from]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      let value = btn.dataset.copyValue || "";
      if (!value && btn.dataset.copyFrom) {
        const src = document.querySelector(btn.dataset.copyFrom);
        if (src) value = (src.textContent || src.value || "").trim();
      }
      if (!value) value = location.origin + location.pathname;
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(value).then(() => {
        // Find a text label inside the button to flip to "Copied"; if
        // none, just briefly tint via .copied.
        const labels = btn.querySelectorAll("span");
        const label = labels[labels.length - 1];
        if (label && label.textContent && !label.querySelector("svg")) {
          const orig = label.textContent;
          label.textContent = "Copied";
          setTimeout(() => { label.textContent = orig; }, 1200);
        } else {
          btn.classList.add("copied");
          setTimeout(() => btn.classList.remove("copied"), 1200);
        }
      });
    });
  });

  // ── Mobile setting chips ─────────────────────────────────────────
  // Each [data-sync-target=NAME] is a <select> styled as a pill chip
  // (visible only at ≤480 px). On change, write the value back to the
  // rail's actual form control (radios for visibility, native select
  // for expires_in) so form submission keeps using the rail values.
  // Also keep the chip's visible label in sync.
  document.querySelectorAll("[data-sync-target]").forEach((sel) => {
    const target = sel.dataset.syncTarget;
    const labelEl = sel.parentElement.querySelector(".m-chip-label");
    function applyToRail(v) {
      // Visibility: radios share the name; check the matching value.
      const radios = document.querySelectorAll(`input[type="radio"][name="${target}"]`);
      if (radios.length) {
        radios.forEach((r) => {
          r.checked = r.value === v;
          r.dispatchEvent(new Event("change", { bubbles: true }));
        });
        return;
      }
      const railSelect = Array.from(
        document.querySelectorAll(`select[name="${target}"]`),
      ).find((s) => s !== sel);
      if (railSelect) railSelect.value = v;
    }
    // Initial pull: chip mirrors whatever the rail currently has.
    const initialRadio = document.querySelector(
      `input[type="radio"][name="${target}"]:checked`,
    );
    const initialSelect = Array.from(
      document.querySelectorAll(`select[name="${target}"]`),
    ).find((s) => s !== sel);
    const initial =
      (initialRadio && initialRadio.value) ||
      (initialSelect && initialSelect.value) ||
      sel.value;
    if (initial) sel.value = initial;
    if (labelEl) labelEl.textContent = humanLabelFor(target, sel.value);
    sel.addEventListener("change", () => {
      applyToRail(sel.value);
      if (labelEl) labelEl.textContent = humanLabelFor(target, sel.value);
    });
  });
  function humanLabelFor(target, value) {
    if (target === "visibility") {
      return { public: "Public", unlisted: "Unlisted", private: "Private" }[value] || value;
    }
    if (target === "expires_in") {
      return { "1h": "1h", "1d": "1d", "7d": "7d", "30d": "30d", permanent: "Never" }[value] || value;
    }
    return value;
  }

  // ── Mobile slug preview ──────────────────────────────────────────
  // Show the current slug (auto / typed value) inline under the title
  // on mobile. Mirrors paste-mobile.jsx::PasteCreateMobile lines 72-80.
  (function () {
    const preview = document.querySelector("[data-slug-preview-value]");
    const input = document.querySelector("[data-slug]");
    const buttons = document.querySelectorAll("[data-short-link] .segmented button");
    if (!preview) return;
    function refresh() {
      if (!input) return;
      const customActive = !input.hidden && input.value.trim() !== "";
      preview.textContent = customActive ? input.value.trim() : "auto";
    }
    if (input) input.addEventListener("input", refresh);
    buttons.forEach((b) => b.addEventListener("click", () => setTimeout(refresh, 0)));
    refresh();
  })();

  // ── Attachments: drag-and-drop, paste-from-clipboard, chip ──────
  // Renders a chip with name + size when a file is selected (via the
  // file input, drop, or ⌘V image paste) and lets the user remove it.
  // Drag-hover highlights the whole .attachments strip.
  (function () {
    const strip = document.querySelector("[data-attachments]");
    if (!strip) return;
    const input = strip.querySelector("[data-attach-input]");
    const chip = strip.querySelector("[data-attach-chip]");
    const adder = strip.querySelector("[data-attach-add]");
    const nameEl = strip.querySelector("[data-attach-name]");
    const sizeEl = strip.querySelector("[data-attach-size]");
    const removeBtn = strip.querySelector("[data-attach-remove]");
    if (!input || !chip || !adder) return;

    function humanBytes(n) {
      if (n < 1024) return n + " B";
      const k = n / 1024;
      if (k < 1024) return k.toFixed(1) + " KiB";
      return (k / 1024).toFixed(1) + " MiB";
    }
    function showChip(file) {
      nameEl.textContent = file.name;
      sizeEl.textContent = humanBytes(file.size) +
        (file.type ? " · " + file.type.split("/")[1] : "");
      chip.hidden = false;
      adder.hidden = true;
    }
    function clearChip() {
      input.value = "";
      chip.hidden = true;
      adder.hidden = false;
    }
    function takeFile(file) {
      // Wire the file into the <input> so the form submits it. Native
      // DataTransfer lets us set FileList contents programmatically.
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      showChip(file);
    }
    input.addEventListener("change", () => {
      if (input.files && input.files[0]) showChip(input.files[0]);
    });
    if (removeBtn) {
      removeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        clearChip();
      });
    }

    // Drag and drop. preventDefault on dragover/drop is required so
    // the browser doesn't open the file as the new tab content.
    ["dragenter", "dragover"].forEach((evt) => {
      strip.addEventListener(evt, (e) => {
        e.preventDefault();
        strip.classList.add("dragover");
      });
    });
    ["dragleave", "drop"].forEach((evt) => {
      strip.addEventListener(evt, (e) => {
        if (evt === "dragleave" && e.target !== strip) return;
        e.preventDefault();
        strip.classList.remove("dragover");
      });
    });
    strip.addEventListener("drop", (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files[0]) takeFile(files[0]);
    });

    // Paste-from-clipboard: image paste anywhere in the editor body
    // counts as an attachment intent. We only swallow the event when
    // an image is actually on the clipboard so plain-text paste keeps
    // working in the textarea.
    document.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            // Pasted images don't carry a filename; synthesise one.
            const ext = (item.type.split("/")[1] || "png").toLowerCase();
            const renamed = new File(
              [file],
              "pasted-" + Date.now() + "." + ext,
              { type: item.type },
            );
            takeFile(renamed);
            return;
          }
        }
      }
    });
  })();

  // ── TOC scroll-spy ───────────────────────────────────────────────
  // The view rail's "Contents" block lists every H2 anchor in the
  // rendered markdown. Active state is owned here: an
  // IntersectionObserver watches the article's H2s and flips
  // `.toc-item.active` to whichever heading the reader's caret is
  // currently inside. Mirrors paste-view.jsx::TocItem from the
  // E8Hh_5uQ design bundle. Element-guarded so it's a no-op on pages
  // without a TOC (raw view, non-markdown pastes, fewer than 2 H2s).
  (function () {
    const tocItems = document.querySelectorAll(".toc-list .toc-item");
    if (!tocItems.length) return;
    const article = document.querySelector(".markdown-body");
    if (!article) return;
    // Anchor id → toc <a> for O(1) lookups during the IO callback.
    const byId = new Map();
    tocItems.forEach((a) => {
      const id = a.getAttribute("data-toc-id");
      if (id) byId.set(id, a);
    });
    const headings = [];
    article.querySelectorAll("h2[id]").forEach((h) => {
      if (byId.has(h.id)) headings.push(h);
    });
    if (!headings.length) return;
    // Smooth-scroll on click instead of the default jump — feels
    // calmer with the article column's body line-height. Falls back
    // to the native anchor behaviour if scrollIntoView's options aren't
    // supported.
    tocItems.forEach((a) => {
      a.addEventListener("click", (e) => {
        const id = a.getAttribute("data-toc-id");
        const target = id && document.getElementById(id);
        if (!target) return;
        e.preventDefault();
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        history.replaceState(null, "", "#" + id);
      });
    });
    // Active = the heading whose top edge is closest to (and above)
    // the reader's "focus zone" — a band ~80 px below the topbar.
    // rootMargin shifts the IO viewport so we activate a heading
    // before it scrolls off the top.
    let activeID = null;
    const setActive = (id) => {
      if (id === activeID) return;
      if (activeID) {
        const prev = byId.get(activeID);
        if (prev) prev.classList.remove("active");
      }
      activeID = id;
      if (id) {
        const next = byId.get(id);
        if (next) next.classList.add("active");
      }
    };
    if ("IntersectionObserver" in window) {
      // Track each heading's intersecting state in a side map; on
      // each callback pick the topmost heading whose top has crossed
      // the focus band. Simpler than chasing entry.intersectionRect.
      const visible = new Map();
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            visible.set(e.target.id, e.isIntersecting);
          });
          // Walk in document order; first heading whose top is
          // above the band's lower edge wins. Falls back to the
          // first visible one if none crossed yet.
          let pick = null;
          for (const h of headings) {
            const rect = h.getBoundingClientRect();
            if (rect.top < 120) pick = h.id; // anything above the band
            else break;
          }
          if (!pick) {
            for (const h of headings) {
              if (visible.get(h.id)) {
                pick = h.id;
                break;
              }
            }
          }
          setActive(pick);
        },
        // Negative top margin → activation happens once the
        // heading's top passes ~100 px from the viewport top. The
        // bottom margin keeps a heading active until well past the
        // viewport's lower half.
        { rootMargin: "-100px 0px -55% 0px", threshold: [0, 1] },
      );
      headings.forEach((h) => io.observe(h));
    } else {
      // No IO support (very old browsers) — fall back to a scroll
      // listener that runs the same "first heading above the band"
      // calculation. Cheap because the headings list is short.
      const onScroll = () => {
        let pick = null;
        for (const h of headings) {
          const rect = h.getBoundingClientRect();
          if (rect.top < 120) pick = h.id;
          else break;
        }
        setActive(pick || headings[0].id);
      };
      window.addEventListener("scroll", onScroll, { passive: true });
      onScroll();
    }
  })();

  // ── Markdown preview (Write / Preview / Split) ───────────────────
  // POSTs the textarea content to /api/preview (which runs the same
  // goldmark + bluemonday pipeline as the public view), debounced
  // 250 ms. The response HTML is dropped into the preview body.
  (function () {
    const tabs = document.querySelector("[data-editor-tabs]");
    const body = document.querySelector(".editor-body[data-view-mode]");
    if (!tabs || !body) return;
    const ta = body.querySelector(".editor-textarea");
    const previewBody = body.querySelector("[data-preview-body]");
    if (!ta || !previewBody) return;

    let timer = null;
    let inFlight = null;
    let lastRendered = ""; // skip re-render on no-op
    async function renderPreview() {
      const v = ta.value;
      if (v === lastRendered) return;
      if (inFlight) inFlight.abort();
      inFlight = new AbortController();
      try {
        const res = await fetch("/api/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: v }),
          signal: inFlight.signal,
        });
        if (!res.ok) {
          previewBody.innerHTML =
            '<p class="hint">Preview unavailable (server said ' + res.status + ").</p>";
          return;
        }
        const data = await res.json();
        // .html is server-sanitised — safe to inject as innerHTML.
        previewBody.innerHTML =
          data.html ||
          '<p class="hint">Nothing to preview yet.</p>';
        lastRendered = v;
      } catch (err) {
        if (err.name !== "AbortError") {
          previewBody.innerHTML = '<p class="hint">Preview failed: ' + err + "</p>";
        }
      }
    }
    function schedulePreview() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(renderPreview, 250);
    }
    function setMode(mode) {
      body.dataset.viewMode = mode;
      tabs.querySelectorAll(".mode-tab").forEach((b) => {
        b.classList.toggle("active", b.dataset.viewMode === mode);
      });
      if (mode === "preview" || mode === "split") renderPreview();
    }
    tabs.querySelectorAll(".mode-tab[data-view-mode]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.preventDefault();
        setMode(b.dataset.viewMode);
      });
    });
    ta.addEventListener("input", () => {
      if (body.dataset.viewMode === "split") schedulePreview();
    });
  })();

  // ── Unsaved-changes guard for the edit form ──────────────────────
  // Track whether any input in the form has changed; if so, intercept
  // any "Cancel" link inside the form and show the guard dialog.
  // Discard navigates anyway; Keep editing just closes the dialog.
  (function () {
    const editForm = document.getElementById("paste-form");
    if (!editForm || editForm.dataset.mode !== "edit") return;
    const dlg = document.getElementById("dlg-unsaved");
    if (!dlg) return;
    let dirty = false;
    let pendingHref = null;
    editForm.addEventListener("input", () => { dirty = true; });
    editForm.querySelectorAll("a.btn").forEach((a) => {
      // Only "Cancel" — primary submit button uses the form's own path.
      a.addEventListener("click", (e) => {
        if (!dirty) return;
        e.preventDefault();
        pendingHref = a.getAttribute("href");
        dlg.showModal();
      });
    });
    const discard = document.getElementById("unsaved-discard");
    if (discard) {
      discard.addEventListener("click", () => {
        dlg.close();
        if (pendingHref) window.location.href = pendingHref;
      });
    }
    // Browser back / tab close warning when dirty.
    window.addEventListener("beforeunload", (e) => {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = "";
    });
  })();

  // ── Paste form: intercept submit. Mode = "create" → POST /api/pastes
  //    with JSON (or multipart when a file is attached). Mode = "edit"
  //    → PATCH /api/pastes/{id} with JSON; no file attach because edit
  //    on this app is text-only by design (the URL stays the same so
  //    image/file pastes have nothing to swap to).
  const form = document.getElementById("paste-form");
  if (form) {
    const mode = form.dataset.mode || "create";
    const editTarget = form.dataset.editTarget || "";

    const submitForm = async () => {
      const fd = new FormData(form);
      const file = fd.get("file");
      const content = fd.get("content");
      try {
        let res, data;
        if (mode === "edit") {
          const body = {
            content: content || "",
            filename: fd.get("filename") || "",
            language: fd.get("language") || "",
            visibility: fd.get("visibility") || "",
            expires_in: fd.get("expires_in") || "",
          };
          res = await fetch(editTarget, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        } else if (!file || !file.name) {
          if (!content) {
            toast({ tone: "error", title: "Nothing to publish",
                    body: "Provide text content or attach a file." });
            return;
          }
          const body = {
            type: "text",
            content: content || "",
            language: fd.get("language") || "",
            filename: fd.get("filename") || "",
            visibility: fd.get("visibility") || "",
            slug: fd.get("slug") || "",
            expires_in: fd.get("expires_in") || "",
          };
          res = await fetch("/api/pastes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        } else {
          if ((!file || !file.name) && !content) {
            toast({ tone: "error", title: "Nothing to publish",
                    body: "Provide text content or attach a file." });
            return;
          }
          fd.delete("content");
          res = await fetch("/api/pastes", { method: "POST", body: fd });
        }
        if (!res.ok) {
          let serverMsg = "";
          try {
            const j = await res.json();
            serverMsg = j.error || j.message || "";
          } catch (_) {
            serverMsg = (await res.text()) || res.statusText;
          }
          toast({
            tone: "error",
            title: mode === "edit" ? "Couldn't save" : "Couldn't publish",
            body: serverMsg,
            action: "Retry",
            onRetry: submitForm,
          });
          return;
        }
        data = await res.json();
        window.location.href = "/" + data.id;
      } catch (err) {
        toast({
          tone: "error",
          title: "Network error",
          body: String(err && err.message ? err.message : err),
          action: "Retry",
          onRetry: submitForm,
        });
      }
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitForm();
    });
  }
})();
