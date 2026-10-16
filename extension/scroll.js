/*
 * scroll.js - "Scroll to load, then send": scrolls the page (or its main
 * scrolling panel, as on Discord or Gmail) step by step so infinite lists
 * and lazy content load, until nothing new appears. Generic for any site;
 * any loading is done by the page's own code reacting to the scroll.
 *
 * Caps: 40 steps, 60 s; Esc (or a cancel flag) stops early. It stops when
 * the bottom is reached and the content stopped growing for two waits.
 *
 * scrollToLoad(doc, options) -> Promise<{ steps, stopped, grewBy, target }>
 * Runs in the page (global STCScroll) and in the Node tests.
 */
(function (root) {
  "use strict";

  const Expand =
    typeof module !== "undefined" && module.exports ? require("./expand.js") : root.STCExpand;

  const DEFAULTS = {
    maxSteps: 40,
    maxMs: 60000,
    stepFraction: 0.9, // of the visible height per step
    idleMs: 500, // settled after this long without DOM changes
    settleMaxMs: 3000, // at most this long per step
    stableAtBottom: 2, // waits at the bottom without growth before stopping
  };

  function styleOf(el) {
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    return win && win.getComputedStyle ? win.getComputedStyle(el) : null;
  }

  function scrollRange(el) {
    return Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0));
  }

  function canScrollY(el) {
    const cs = styleOf(el);
    const oy = cs ? cs.overflowY : "";
    return (oy === "auto" || oy === "scroll" || oy === "overlay") && scrollRange(el) > 50 && (el.clientHeight || 0) > 100;
  }

  function describe(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = (el.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += "." + cls.join(".");
    return s;
  }

  /**
   * What to scroll: the window when the page itself scrolls by at least
   * half a screen, else the largest visible scrolling element.
   * -> { el, isWindow, label } or null.
   */
  function findScroller(doc) {
    const win = doc.defaultView;
    const se = doc.scrollingElement || doc.documentElement;
    const viewH = (win && win.innerHeight) || se.clientHeight || 0;
    if (scrollRange(se) > viewH / 2) return { el: se, isWindow: true, label: "page" };
    let best = null;
    let bestArea = 0;
    for (const el of doc.querySelectorAll("body *")) {
      if (!canScrollY(el)) continue;
      const area = (el.clientWidth || 0) * (el.clientHeight || 0);
      if (area > bestArea) {
        best = el;
        bestArea = area;
      }
    }
    if (best) return { el: best, isWindow: false, label: describe(best) };
    if (scrollRange(se) > 0) return { el: se, isWindow: true, label: "page" };
    return null;
  }

  function atBottom(el) {
    return (el.scrollTop || 0) + (el.clientHeight || 0) >= (el.scrollHeight || 0) - 2;
  }

  async function scrollToLoad(doc, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const target = findScroller(doc);
    const stats = { steps: 0, stopped: "end", grewBy: 0, target: target ? target.label : null };
    if (!target) {
      stats.stopped = "nothing-to-scroll";
      return stats;
    }
    const el = target.el;
    const win = doc.defaultView;
    let escaped = false;
    const onKey = (e) => {
      if (e.key === "Escape") escaped = true;
    };
    if (win) win.addEventListener("keydown", onKey, true);
    const start = Date.now();
    const startHeight = el.scrollHeight || 0;
    const cancelled = () => escaped || (o.isCancelled ? !!o.isCancelled() : false);
    const outOfTime = () => Date.now() - start >= o.maxMs;
    let stable = 0;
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
        if (stats.steps >= o.maxSteps) {
          stats.stopped = "step-limit";
          break;
        }
        const before = el.scrollHeight || 0;
        const step = Math.max(100, Math.floor((el.clientHeight || 600) * o.stepFraction));
        el.scrollTop = (el.scrollTop || 0) + step;
        stats.steps++;
        if (o.onProgress) {
          try {
            o.onProgress(stats.steps);
          } catch (_) {
            /* best effort */
          }
        }
        const remaining = o.maxMs - (Date.now() - start);
        if (remaining > 0) await Expand.waitForIdle(doc, o.idleMs, Math.min(o.settleMaxMs, remaining), () => cancelled());
        const after = el.scrollHeight || 0;
        if (atBottom(el) && after <= before) {
          stable++;
          if (stable >= o.stableAtBottom) {
            stats.stopped = "end";
            break;
          }
        } else {
          stable = 0;
        }
      }
    } finally {
      if (win) win.removeEventListener("keydown", onKey, true);
    }
    stats.grewBy = Math.max(0, (el.scrollHeight || 0) - startHeight);
    return stats;
  }

  function describeStats(stats) {
    if (!stats) return "";
    if (stats.stopped === "nothing-to-scroll") return "scrolled: nothing to scroll";
    let s = "scrolled: " + stats.steps + (stats.steps === 1 ? " step" : " steps") + " in " + stats.target + ", content grew " + stats.grewBy + " px";
    if (stats.stopped !== "end") s += " (stopped: " + stats.stopped + ")";
    return s;
  }

  const api = { DEFAULTS, findScroller, scrollToLoad, describeStats, atBottom };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCScroll = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
