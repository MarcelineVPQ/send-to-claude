/*
 * expand.js - "Expand all, then send".
 *
 * Clicks the page's own expand controls (Reddit "more replies", "load more
 * comments", collapsed comments) in rounds, waiting for the DOM to settle
 * between rounds, like a person clicking. It makes no requests of its own:
 * any loading is done by the page's own code in response to the click.
 *
 * Hard caps: 15 rounds, 60 s total, 25 clicks per round. Speed presets:
 * "fast" (default) 80-140 ms between clicks, settled after 400 ms without
 * DOM changes and no clicked loader still loading, at most 4 s per round;
 * "normal" (1.1 timings) 150-250 ms, 800 ms, 10 s. All loaders found in a
 * round are clicked before it waits to settle. Esc (or a cancel flag set by
 * background.js) stops it early.
 *
 * expandAll(doc, options) -> Promise<{ kind, rounds, clicks, stopped }>
 * Loaded by background.js (page) and by the Node tests (module.exports).
 */
(function (root) {
  "use strict";

  const PRESETS = {
    fast: { clickDelayMin: 80, clickDelayMax: 140, idleMs: 400, settleMaxMs: 4000 },
    normal: { clickDelayMin: 150, clickDelayMax: 250, idleMs: 800, settleMaxMs: 10000 },
  };

  const DEFAULTS = Object.assign(
    {
      maxRounds: 15,
      maxMs: 60000,
      maxClicksPerRound: 25,
      // idleMs: DOM counts as settled after this long without mutations;
      // settleMaxMs: never wait longer than this for one round to settle.
    },
    PRESETS.fast
  );

  /** Options for a speed name ("fast" | "normal"); unknown names -> fast. */
  function speedOptions(speed) {
    return Object.assign({}, PRESETS[speed] || PRESETS.fast);
  }

  const LOADING_TEXT = /\bloading\b/i;

  /**
   * Is a clicked loader still loading? Old Reddit turns the "load more
   * comments" link text into "loading..."; new Reddit shows a spinner in the
   * faceplate-partial that holds the button.
   */
  function stillLoading(target) {
    if (!target || target.fallbackUncollapse) return false;
    const partial = target.closest && target.closest("faceplate-partial");
    if (partial) {
      if (!partial.isConnected) return false;
      if (partial.getAttribute("aria-busy") === "true") return true;
      return !!partial.querySelector('faceplate-loader, [aria-busy="true"], [role="progressbar"], .animate-spin');
    }
    const more = target.closest && target.closest(".morecomments");
    if (more) return more.isConnected && LOADING_TEXT.test(more.textContent || "");
    return false;
  }

  const MORE_TEXT = /\b(\d[\d,.]*k?\s+)?more\s+(repl(y|ies)|comments?)\b|\bview\s+more\s+comments\b|\bload\s+more\b/i;

  function detectKind(doc) {
    if (doc.querySelector("shreddit-comment, shreddit-comment-tree, shreddit-post")) return "shreddit";
    if (doc.querySelector(".commentarea, .thing.comment")) return "old";
    return null;
  }

  function label(el) {
    return ((el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).replace(/\s+/g, " ").trim();
  }

  function usable(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    if (el.hidden || el.closest("[hidden]")) return false;
    return true;
  }

  // Anchors must not navigate away: only script/handler links are clicked.
  function safeAnchor(a) {
    const href = (a.getAttribute("href") || "").trim();
    return !href || href === "#" || /^javascript:/i.test(href);
  }

  function shredditTargets(doc) {
    const out = [];
    const seen = new Set();
    const add = (el) => {
      if (el && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    // "N more replies" / "View more comments": loaders and buttons in the comment tree.
    const buttons = doc.querySelectorAll(
      "shreddit-comment-tree button, shreddit-comment button, faceplate-partial button"
    );
    for (const b of buttons) {
      if (b.closest('[slot="comment"], [slot="text-body"]')) continue; // never inside user content
      const inLoader = b.closest('faceplate-partial[loading="action"]');
      if (MORE_TEXT.test(label(b)) || (inLoader && inLoader.closest("shreddit-comment-tree, shreddit-comment"))) {
        add(b);
      }
    }
    // Collapsed comments: click their own toggle (light or open shadow DOM).
    for (const c of doc.querySelectorAll("shreddit-comment[collapsed]")) {
      const roots = [c.shadowRoot, c].filter(Boolean);
      let toggle = null;
      for (const r of roots) {
        for (const b of r.querySelectorAll('button[aria-expanded="false"], summary')) {
          if (b.closest("shreddit-comment") === c || r === c.shadowRoot) {
            toggle = b;
            break;
          }
        }
        if (toggle) break;
      }
      add(toggle || { fallbackUncollapse: c, isConnected: c.isConnected, getAttribute: () => null });
    }
    return out;
  }

  function oldTargets(doc) {
    const out = [];
    for (const a of doc.querySelectorAll(".morecomments a")) if (safeAnchor(a)) out.push(a);
    for (const c of doc.querySelectorAll(".comment.collapsed")) {
      const entry = c.querySelector(":scope > .entry") || c;
      const exp = entry.querySelector("a.expand");
      if (exp && safeAnchor(exp)) out.push(exp);
    }
    return out;
  }

  function findTargets(doc, kind) {
    return kind === "shreddit" ? shredditTargets(doc) : kind === "old" ? oldTargets(doc) : [];
  }

  function click(target) {
    if (target.fallbackUncollapse) {
      // No toggle found: lift the collapsed state the toggle would lift.
      target.fallbackUncollapse.removeAttribute("collapsed");
      return;
    }
    target.click();
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /**
   * Resolve once the DOM has had no childList/characterData mutations for
   * idleMs and isBusy() (optional) is false, or after maxMs, or as soon as
   * shouldStop() is true. Resolves to "idle", "timeout" or "stopped".
   */
  function waitForIdle(doc, idleMs, maxMs, shouldStop, isBusy) {
    const win = doc.defaultView;
    const MO = (win && win.MutationObserver) || root.MutationObserver;
    return new Promise((resolve) => {
      const start = Date.now();
      let last = start;
      const obs = MO ? new MO(() => (last = Date.now())) : null;
      if (obs) obs.observe(doc.documentElement, { childList: true, subtree: true, characterData: true });
      const tick = Math.max(10, Math.min(100, Math.floor(idleMs / 4)));
      const timer = setInterval(() => {
        const now = Date.now();
        let result = null;
        if (shouldStop && shouldStop()) result = "stopped";
        else if (now - last >= idleMs && !(isBusy && isBusy())) result = "idle";
        else if (now - start >= maxMs) result = "timeout";
        if (result) {
          clearInterval(timer);
          if (obs) obs.disconnect();
          resolve(result);
        }
      }, tick);
    });
  }

  async function expandAll(doc, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const kind = detectKind(doc);
    const stats = { kind, rounds: 0, clicks: 0, stopped: "done" };
    if (!kind) {
      stats.stopped = "not-supported";
      return stats;
    }

    let escaped = false;
    const win = doc.defaultView;
    const onKey = (e) => {
      if (e.key === "Escape") escaped = true;
    };
    if (win) win.addEventListener("keydown", onKey, true);

    const start = Date.now();
    const cancelled = () => escaped || (o.isCancelled ? !!o.isCancelled() : false);
    const outOfTime = () => Date.now() - start >= o.maxMs;
    const stop = () => cancelled() || outOfTime();
    const clicked = new WeakSet();
    const progress = () => {
      if (o.onProgress) {
        try {
          o.onProgress(stats.rounds, stats.clicks);
        } catch (_) {
          /* progress is best effort */
        }
      }
    };

    try {
      for (;;) {
        if (cancelled()) {
          stats.stopped = "cancelled";
          break;
        }
        if (outOfTime()) {
          stats.stopped = "time-limit";
          break;
        }
        const targets = findTargets(doc, kind).filter((t) => {
          const key = t.fallbackUncollapse || t;
          return !clicked.has(key) && (t.fallbackUncollapse ? t.isConnected : usable(t));
        });
        if (!targets.length) {
          stats.stopped = "done";
          break;
        }
        if (stats.rounds >= o.maxRounds) {
          stats.stopped = "round-limit";
          break;
        }
        stats.rounds++;
        progress();
        let n = 0;
        const roundClicked = [];
        for (const t of targets) {
          if (n >= o.maxClicksPerRound || stop()) break;
          clicked.add(t.fallbackUncollapse || t);
          roundClicked.push(t);
          try {
            click(t);
          } catch (_) {
            /* a control that throws is skipped */
          }
          n++;
          stats.clicks++;
          const span = Math.max(0, o.clickDelayMax - o.clickDelayMin);
          await sleep(o.clickDelayMin + Math.random() * span);
        }
        progress();
        const remaining = o.maxMs - (Date.now() - start);
        if (remaining <= 0) continue; // loop top reports time-limit
        const busy = () => roundClicked.some(stillLoading);
        await waitForIdle(doc, o.idleMs, Math.min(o.settleMaxMs, remaining), stop, busy);
      }
    } finally {
      if (win) win.removeEventListener("keydown", onKey, true);
    }
    return stats;
  }

  function describe(stats) {
    if (!stats || stats.stopped === "not-supported") return "";
    let s = "expanded: " + stats.rounds + (stats.rounds === 1 ? " round, " : " rounds, ") +
      stats.clicks + (stats.clicks === 1 ? " click" : " clicks");
    if (stats.stopped !== "done") s += " (stopped: " + stats.stopped + ")";
    return s;
  }

  const api = { expandAll, waitForIdle, findTargets, detectKind, describe, stillLoading, speedOptions, DEFAULTS, PRESETS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCExpand = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
