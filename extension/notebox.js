/*
 * notebox.js - "Send with note…": a small box over the page asking "What do
 * you want from this?", then which capture to send it with.
 *
 * Same overlay rules as the picker: one host element on <html> with a
 * closed shadow root, in the top layer when possible, never touching the
 * page's own elements; keys typed in the box do not reach the page; removed
 * completely when done. If text is selected when the box opens, the
 * selection is read first (focusing the box would clear it) and "Send
 * selection" is offered.
 *
 *   Ctrl+Enter  send with the highlighted kind (the one used last)
 *   Esc         cancel
 *
 * The result comes back through options.onDone(kind, note, selection).
 * Runs in the page (global STCNoteBox) and in the Node tests.
 */
(function (root) {
  "use strict";

  const HOST_TAG = "stc-notebox-host";

  // Capture kinds offered in the box, in button order.
  const KINDS = [
    ["page", "Send page"],
    ["shot-visible", "Screenshot"],
    ["shot-full", "Full-page screenshot"],
    ["snapshot", "Single file"],
    ["pick", "Pick an area…"],
    ["scroll", "Scroll to load, then send"],
    ["expand", "Expand all, then send"],
  ];

  function normalizeKind(kind) {
    return KINDS.some(([k]) => k === kind) ? kind : "page";
  }

  /** Button list for the box: [kind, label]; "page" becomes "Send selection". */
  function buttonsFor(hasSelection, isReddit) {
    return KINDS.filter(([k]) => k !== "expand" || isReddit).map(([k, label]) => [
      k,
      k === "page" && hasSelection ? "Send selection" : label,
    ]);
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      --bg: #ffffff; --fg: #1a1a1a; --muted: #5b6168; --line: #c4c9d0; --btn: #f2f4f7;
      --accent: #1565c0; --accent-fg: #ffffff; --shade: rgba(0, 0, 0, 0.25);
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      position: fixed; inset: 0; display: flex; align-items: flex-start; justify-content: center;
      padding-top: 12vh; background: var(--shade); pointer-events: auto;
    }
    @media (prefers-color-scheme: dark) {
      .root { --bg: #23262b; --fg: #eceff1; --muted: #a3abb3; --line: #444a52; --btn: #2f343a;
        --accent: #64b5f6; --accent-fg: #0d1b2a; --shade: rgba(0, 0, 0, 0.45); }
    }
    .box { width: min(560px, calc(100vw - 32px)); background: var(--bg); color: var(--fg);
      border: 1px solid var(--line); border-radius: 8px; padding: 12px; box-shadow: 0 8px 32px rgba(0,0,0,.3); }
    label { display: block; font-weight: 600; margin-bottom: 6px; }
    textarea { width: 100%; min-height: 96px; resize: vertical; font: inherit; color: var(--fg);
      background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; }
    textarea:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
    .sel { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
    .kinds { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    button { font: inherit; color: var(--fg); background: var(--btn); border: 1px solid var(--line);
      border-radius: 4px; padding: 4px 10px; cursor: pointer; }
    button:hover, button:focus-visible { border-color: var(--accent); }
    button.default { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
    .hint { color: var(--muted); font-size: 12px; margin-top: 8px; }
  `;

  const KEY_EVENTS = ["keydown", "keyup", "keypress", "input", "beforeinput", "paste", "copy", "cut"];

  /**
   * Show the box. options:
   *   lastKind: highlighted kind; isReddit: offer "Expand all"
   *   readSelection(): called before the box takes focus; returns a capture
   *     of the selection or null
   *   onDone(kind, note, selection): kind is "cancel" or a capture kind;
   *     called once, after the box is gone.
   * Returns { cancel(), host, _send(kind) }.
   */
  function start(doc, options) {
    const opts = options || {};
    const win = doc.defaultView;
    let selection = null;
    try {
      selection = typeof opts.readSelection === "function" ? opts.readSelection() : null;
    } catch (_) {
      selection = null;
    }
    const buttons = buttonsFor(!!selection, !!opts.isReddit);
    let defaultKind = normalizeKind(opts.lastKind);
    if (!buttons.some(([k]) => k === defaultKind)) defaultKind = "page";

    const host = doc.createElement(HOST_TAG);
    host.setAttribute("style", "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; display: block !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important;");
    const shadow = host.attachShadow({ mode: "closed" });
    const style = doc.createElement("style");
    style.textContent = CSS;
    const ui = doc.createElement("div");
    ui.className = "root";
    const box = doc.createElement("div");
    box.className = "box";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Send to Claude with a note");
    const label = doc.createElement("label");
    label.textContent = "What do you want from this?";
    const ta = doc.createElement("textarea");
    ta.id = "stc-note";
    label.htmlFor = "stc-note";
    ta.placeholder = "e.g. Summarise the main arguments; check the code for bugs; compare with …";
    box.append(label, ta);
    if (selection) {
      const p = doc.createElement("p");
      p.className = "sel";
      const chars = (selection.markdown || "").length;
      p.textContent = "Selected text is kept (" + chars + " characters).";
      box.append(p);
    }
    const kinds = doc.createElement("div");
    kinds.className = "kinds";
    for (const [k, text] of buttons) {
      const b = doc.createElement("button");
      b.type = "button";
      b.dataset.kind = k;
      b.textContent = text;
      if (k === defaultKind) b.className = "default";
      kinds.append(b);
    }
    const cancel = doc.createElement("button");
    cancel.type = "button";
    cancel.dataset.kind = "cancel";
    cancel.textContent = "Cancel";
    kinds.append(cancel);
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = "Ctrl+Enter sends with the highlighted button · Esc cancels";
    box.append(kinds, hint);
    ui.append(box);
    shadow.append(style, ui);

    let done = false;
    function finish(kind) {
      if (done) return;
      done = true;
      const note = ta.value;
      win.removeEventListener("keydown", onWinKey, true);
      win.removeEventListener("pagehide", onHide, true);
      try {
        if (host.hidePopover && host.matches(":popover-open")) host.hidePopover();
      } catch (_) {
        /* not in the top layer */
      }
      host.remove();
      if (root.STCNoteBoxActive === controller) root.STCNoteBoxActive = null;
      if (typeof opts.onDone === "function") opts.onDone(kind, kind === "cancel" ? "" : note, kind === "page" ? selection : null);
    }

    function onKey(e) {
      // Keys typed in the box stay in the box (Gmail, Discord, ... shortcuts).
      e.stopPropagation();
      if (e.type !== "keydown") return;
      if (e.key === "Escape") {
        e.preventDefault();
        finish("cancel");
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finish(defaultKind);
      }
    }
    function onWinKey(e) {
      if (e.key === "Escape" && !done) {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish("cancel");
      }
    }
    const onHide = () => finish("cancel");
    for (const t of KEY_EVENTS) host.addEventListener(t, onKey);
    kinds.addEventListener("click", (e) => {
      const b = e.target && e.target.closest ? e.target.closest("button") : null;
      if (b) finish(b.dataset.kind);
    });
    // A click on the shaded area outside the box cancels.
    ui.addEventListener("mousedown", (e) => {
      if (e.target === ui) finish("cancel");
    });
    win.addEventListener("keydown", onWinKey, true);
    win.addEventListener("pagehide", onHide, true);

    doc.documentElement.appendChild(host);
    try {
      host.setAttribute("popover", "manual");
      if (host.showPopover) host.showPopover();
    } catch (_) {
      /* the z-index fallback applies */
    }
    ta.focus();

    const controller = { host, cancel: () => finish("cancel"), _send: finish, _textarea: ta };
    root.STCNoteBoxActive = controller;
    return controller;
  }

  const api = { HOST_TAG, KINDS, normalizeKind, buttonsFor, start };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCNoteBox = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
