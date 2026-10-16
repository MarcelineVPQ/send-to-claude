/*
 * picker.js - "Pick an area to send": an element picker overlay, in the
 * spirit of uBlock Origin's.
 *
 *   hover        highlights the element under the cursor (outline, fill, label)
 *   wheel, ↑/↓   parent / child
 *   click, Enter select; then a small bar: Send text / screenshot / both / Cancel
 *   Esc          cancel
 *
 * The overlay lives in a closed shadow root on one host element appended to
 * <html> (in the top layer when the browser supports popovers, else at the
 * highest z-index). It never touches the page's own elements, styles or
 * focus, swallows the mouse events it uses so the page does not react, and is
 * removed completely when done. The pure helpers below are exported for the
 * Node tests; start() is the runtime part, injected by background.js.
 *
 * No browser extension APIs are used here: the caller gets the result
 * through options.onDone(action, element).
 */
(function (root) {
  "use strict";

  const HOST_TAG = "stc-picker-host";
  const ACTIONS = ["text", "shot", "both"];

  /* ---------- pure helpers ---------- */

  /** Parent element, stepping out of (open) shadow roots to their host. */
  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const r = el.getRootNode ? el.getRootNode() : null;
    return r && r.host ? r.host : null;
  }

  /** [el, parent, ..., body]. Never includes <html>; stops at <body>. */
  function ancestorChain(el, doc) {
    const out = [];
    for (let n = el; n && n.nodeType === 1; n = parentOf(n)) {
      if (n === doc.documentElement) break;
      out.push(n);
      if (n === doc.body) break;
    }
    if (!out.length && doc.body) out.push(doc.body);
    return out;
  }

  /**
   * The selection path. up() goes to the parent, down() back towards the
   * hovered element and, past it, into the first child that has a box.
   * hasBox(el) and isOwn(el) are injected so the tests need no layout.
   */
  function createPath(el, doc, hasBox, isOwn) {
    const chain = ancestorChain(el, doc);
    let i = 0;
    const own = isOwn || (() => false);
    return {
      origin: el,
      current: () => chain[i] || null,
      up() {
        if (i < chain.length - 1) i++;
        return chain[i];
      },
      down() {
        if (i > 0) {
          i--;
          return chain[i];
        }
        const base = chain[0];
        const kids = base.shadowRoot ? Array.from(base.shadowRoot.children).concat(Array.from(base.children)) : Array.from(base.children);
        const child = kids.find((c) => !own(c) && hasBox(c));
        if (child) chain.unshift(child);
        return chain[0];
      },
      depth: () => i,
    };
  }

  /** "div#main.post.card 640×1200" */
  function describeElement(el, rect) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = (typeof el.className === "string" ? el.className : el.getAttribute("class") || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2);
    if (cls.length) s += "." + cls.join(".");
    if (s.length > 60) s = s.slice(0, 59) + "…";
    if (rect) s += " " + Math.round(rect.width) + "×" + Math.round(rect.height);
    return s;
  }

  /**
   * The page element at a viewport point, skipping our own overlay and
   * diving into open shadow roots (Reddit's shreddit-* elements, etc.).
   */
  function elementAt(doc, x, y, isOwn) {
    const list = doc.elementsFromPoint ? doc.elementsFromPoint(x, y) : [doc.elementFromPoint(x, y)];
    let el = list.find((e) => e && !isOwn(e)) || null;
    for (let guard = 0; el && el.shadowRoot && guard < 20; guard++) {
      const sr = el.shadowRoot;
      const inner = (sr.elementsFromPoint ? sr.elementsFromPoint(x, y) : []).find((e) => e && e !== el && !isOwn(e));
      if (!inner) break;
      el = inner;
    }
    if (el && el === doc.documentElement) el = doc.body;
    return el;
  }

  /**
   * Wheel to steps: -1 = parent, +1 = child, 0 = nothing yet. Accumulates
   * small trackpad deltas and allows one step per `gapMs`.
   */
  function wheelStep(state, deltaY, deltaMode, now, opts) {
    const o = Object.assign({ threshold: 40, gapMs: 80 }, opts);
    const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 800 : deltaY;
    if (state.acc && Math.sign(px) !== Math.sign(state.acc)) state.acc = 0;
    state.acc = (state.acc || 0) + px;
    if (Math.abs(state.acc) < o.threshold) return 0;
    if (state.last !== undefined && now - state.last < o.gapMs) return 0;
    const step = state.acc < 0 ? -1 : 1;
    state.acc = 0;
    state.last = now;
    return step;
  }

  /** Where the action bar goes: below the element, else above, else inside. */
  function placeBar(rect, bar, view, gap) {
    const g = gap === undefined ? 8 : gap;
    let top;
    if (rect.top + rect.height + g + bar.height <= view.height) top = rect.top + rect.height + g;
    else if (rect.top - g - bar.height >= 0) top = rect.top - g - bar.height;
    else top = Math.max(g, Math.min(view.height - bar.height - g, rect.top + g));
    const left = Math.max(g, Math.min(view.width - bar.width - g, rect.left));
    return { left: Math.round(left), top: Math.round(top) };
  }

  function normalizeAction(a) {
    return ACTIONS.includes(a) ? a : "text";
  }

  /* ---------- overlay ---------- */

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      --accent: #1565c0; --fill: rgba(21, 101, 192, 0.18);
      --label-bg: #0d47a1; --label-fg: #fff;
      --bar-bg: #ffffff; --bar-fg: #1a1a1a; --bar-border: #c4c9d0; --btn-bg: #f2f4f7;
      font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      .root {
        --accent: #64b5f6; --fill: rgba(100, 181, 246, 0.2);
        --label-bg: #1e3a5f; --label-fg: #e3f2fd;
        --bar-bg: #23262b; --bar-fg: #eceff1; --bar-border: #444a52; --btn-bg: #2f343a;
      }
    }
    .shield { position: fixed; inset: 0; cursor: crosshair; pointer-events: auto; background: transparent; }
    .box { position: fixed; display: none; pointer-events: none; outline: 2px solid var(--accent);
      outline-offset: -1px; background: var(--fill); }
    .label { position: fixed; display: none; pointer-events: none; max-width: 70vw; overflow: hidden;
      text-overflow: ellipsis; white-space: nowrap; padding: 1px 6px; border-radius: 3px;
      background: var(--label-bg); color: var(--label-fg); font-size: 12px; }
    .hint { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); pointer-events: none;
      padding: 4px 10px; border-radius: 4px; background: var(--label-bg); color: var(--label-fg);
      font-size: 12px; white-space: nowrap; opacity: 0.95; }
    .bar { position: fixed; display: none; gap: 4px; padding: 4px; pointer-events: auto; cursor: default;
      background: var(--bar-bg); color: var(--bar-fg); border: 1px solid var(--bar-border);
      border-radius: 6px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25); }
    .bar.open { display: flex; }
    button { font: inherit; color: var(--bar-fg); background: var(--btn-bg); border: 1px solid var(--bar-border);
      border-radius: 4px; padding: 3px 10px; cursor: pointer; }
    button:hover { border-color: var(--accent); }
    button.default { background: var(--accent); border-color: var(--accent); color: var(--bar-bg); }
  `;

  const BUTTONS = [
    ["text", "Send text"],
    ["shot", "Send screenshot"],
    ["both", "Send both"],
    ["cancel", "Cancel"],
  ];

  // Mouse events the page must not see while picking.
  const SWALLOW = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"];

  /**
   * Show the picker. options:
   *   lastAction: "text" | "shot" | "both" (the highlighted default)
   *   onDone(action, element): action is "text", "shot", "both" or "cancel";
   *     called once, after the overlay is gone.
   * Returns { cancel(), host }.
   */
  function start(doc, options) {
    const opts = options || {};
    const win = doc.defaultView;
    const defaultAction = normalizeAction(opts.lastAction);
    const raf = win.requestAnimationFrame ? win.requestAnimationFrame.bind(win) : (f) => win.setTimeout(f, 16);

    const host = doc.createElement(HOST_TAG);
    host.setAttribute("style", [
      "all: initial !important",
      "position: fixed !important",
      "inset: 0 !important",
      "width: 100% !important",
      "height: 100% !important",
      "max-width: none !important",
      "max-height: none !important",
      "margin: 0 !important",
      "padding: 0 !important",
      "border: 0 !important",
      "background: transparent !important",
      "overflow: visible !important",
      "z-index: 2147483647 !important",
      "pointer-events: none !important",
      "display: block !important",
    ].join("; "));
    const shadow = host.attachShadow({ mode: "closed" });
    const style = doc.createElement("style");
    style.textContent = CSS;
    const ui = doc.createElement("div");
    ui.className = "root";
    const shield = doc.createElement("div");
    shield.className = "shield";
    const box = doc.createElement("div");
    box.className = "box";
    const label = doc.createElement("div");
    label.className = "label";
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = "Pick an area: click to select · wheel or ↑/↓ for parent/child · Esc to cancel";
    const bar = doc.createElement("div");
    bar.className = "bar";
    for (const [action, text] of BUTTONS) {
      const b = doc.createElement("button");
      b.type = "button";
      b.dataset.action = action;
      b.textContent = text;
      if (action === defaultAction) b.className = "default";
      bar.appendChild(b);
    }
    ui.append(shield, box, label, hint, bar);
    shadow.append(style, ui);

    const isOwn = (el) => el === host;
    const hasBox = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    let phase = "pick"; // "pick" -> "bar"
    let path = null;
    let pending = null;
    let done = false;
    const wheel = {};

    function current() {
      return path ? path.current() : null;
    }

    function draw() {
      const el = current();
      if (!el || !el.isConnected) {
        box.style.display = "none";
        label.style.display = "none";
        return;
      }
      const r = el.getBoundingClientRect();
      Object.assign(box.style, {
        display: "block",
        left: r.left + "px",
        top: r.top + "px",
        width: r.width + "px",
        height: r.height + "px",
      });
      label.textContent = describeElement(el, r);
      label.style.display = "block";
      label.style.left = Math.max(0, r.left) + "px";
      label.style.top = (r.top >= 20 ? r.top - 20 : Math.max(0, r.top) + 2) + "px";
      if (phase === "bar") {
        const p = placeBar(r, { width: bar.offsetWidth || 360, height: bar.offsetHeight || 32 }, { width: win.innerWidth, height: win.innerHeight });
        bar.style.left = p.left + "px";
        bar.style.top = p.top + "px";
      }
    }

    function hoverAt(x, y) {
      const el = elementAt(doc, x, y, isOwn);
      if (!el) return;
      if (!path || path.origin !== el) path = createPath(el, doc, hasBox, isOwn);
      draw();
    }

    function schedule(fn) {
      if (pending) return;
      pending = raf(() => {
        pending = null;
        if (!done) fn();
      });
    }

    function select() {
      if (!current()) return;
      phase = "bar";
      hint.style.display = "none";
      bar.classList.add("open");
      draw();
    }

    function step(dir) {
      if (!path) return;
      if (dir < 0) path.up();
      else path.down();
      draw();
    }

    function finish(action) {
      if (done) return;
      done = true;
      const el = current();
      for (const [type, fn, o] of listeners) win.removeEventListener(type, fn, o);
      try {
        if (host.hidePopover && host.matches(":popover-open")) host.hidePopover();
      } catch (_) {
        /* not in the top layer */
      }
      host.remove();
      if (root.STCPickerActive === controller) root.STCPickerActive = null;
      if (typeof opts.onDone === "function") opts.onDone(action === "cancel" || !el ? "cancel" : action, el);
    }

    function block(e) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    function onMove(e) {
      if (phase !== "pick") return;
      const x = e.clientX;
      const y = e.clientY;
      schedule(() => hoverAt(x, y));
    }

    function onMouse(e) {
      block(e);
      if (e.type !== "click" || e.button !== 0) return;
      if (phase === "bar") {
        const hit = shadow.elementFromPoint ? shadow.elementFromPoint(e.clientX, e.clientY) : null;
        const btn = hit && hit.closest ? hit.closest("button") : null;
        if (btn) return finish(btn.dataset.action);
        // A click elsewhere picks again from that point.
        phase = "pick";
        bar.classList.remove("open");
      }
      hoverAt(e.clientX, e.clientY);
      select();
    }

    function onWheel(e) {
      block(e);
      const s = wheelStep(wheel, e.deltaY, e.deltaMode, Date.now());
      if (s) step(s);
    }

    function onKey(e) {
      if (e.key === "Escape") {
        block(e);
        finish("cancel");
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        block(e);
        step(e.key === "ArrowUp" ? -1 : 1);
      } else if (e.key === "Enter") {
        block(e);
        if (phase === "pick") select();
        else finish(defaultAction);
      }
    }

    const onRedraw = () => schedule(draw);
    const onHide = () => finish("cancel");

    const capture = { capture: true };
    const active = { capture: true, passive: false };
    const passive = { capture: true, passive: true };
    const listeners = [
      ["mousemove", onMove, passive],
      ["wheel", onWheel, active],
      ["keydown", onKey, capture],
      ["scroll", onRedraw, passive],
      ["resize", onRedraw, passive],
      ["pagehide", onHide, capture],
    ];
    for (const t of SWALLOW) listeners.push([t, onMouse, capture]);
    for (const [type, fn, o] of listeners) win.addEventListener(type, fn, o);

    doc.documentElement.appendChild(host);
    try {
      // Top layer: above the page's own modals and fullscreen elements.
      host.setAttribute("popover", "manual");
      if (host.showPopover) host.showPopover();
    } catch (_) {
      /* the z-index fallback applies */
    }

    const controller = { host, cancel: () => finish("cancel"), _select: select, _hoverAt: hoverAt, _current: current };
    root.STCPickerActive = controller;
    return controller;
  }

  const api = {
    HOST_TAG,
    parentOf,
    ancestorChain,
    createPath,
    describeElement,
    elementAt,
    wheelStep,
    placeBar,
    normalizeAction,
    start,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCPicker = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
