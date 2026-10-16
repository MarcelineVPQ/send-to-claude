"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const SC = require("../extension/scroll.js");
const X = require("../extension/extract.js");

const FAST = { idleMs: 15, settleMaxMs: 200 };

/**
 * A fake scrolling element (jsdom has no layout): scrollHeight grows by
 * `perLoad` px each time the user scrolls near the bottom, `loads` times,
 * appending items like an infinite list would.
 */
function feed(win, el, opts) {
  const o = Object.assign({ client: 600, height: 1200, loads: 3, perLoad: 600, delay: 5 }, opts);
  let top = 0;
  let height = o.height;
  let loads = 0;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => o.client });
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v) => {
      top = Math.max(0, Math.min(v, height - o.client));
      if (top + o.client >= height - 2 && loads < o.loads) {
        loads++;
        setTimeout(() => {
          const item = win.document.createElement("p");
          item.textContent = "loaded item " + loads;
          (el === win.document.documentElement ? win.document.body : el).appendChild(item);
          height += o.perLoad;
        }, o.delay);
      }
    },
  });
  return { get loads() { return loads; } };
}

test("findScroller: the page when it scrolls, else the largest scrolling panel", () => {
  const { window } = new JSDOM('<body><div id="side" style="overflow-y:auto"></div><div id="main" style="overflow-y:scroll"></div></body>');
  const doc = window.document;
  Object.defineProperty(window, "innerHeight", { value: 600 });
  feed(window, doc.getElementById("side"), { client: 300 });
  feed(window, doc.getElementById("main"), { client: 600 });
  Object.defineProperty(doc.documentElement, "scrollHeight", { configurable: true, value: 600 });
  Object.defineProperty(doc.documentElement, "clientHeight", { configurable: true, value: 600 });
  const t = SC.findScroller(doc);
  assert.equal(t.isWindow, false);
  assert.equal(t.label, "div#main");
  Object.defineProperty(doc.documentElement, "scrollHeight", { configurable: true, value: 5000 });
  assert.equal(SC.findScroller(doc).isWindow, true);
});

test("scrollToLoad: scrolls until the list stops growing, then the capture has the loaded items", async () => {
  const { window } = new JSDOM('<body><main id="m" style="overflow-y:auto"><p>first item</p></main></body>', { url: "https://chat.example.com/" });
  const doc = window.document;
  Object.defineProperty(window, "innerHeight", { value: 600 });
  const f = feed(window, doc.getElementById("m"), { loads: 3 });
  const progress = [];
  const stats = await SC.scrollToLoad(doc, Object.assign({}, FAST, { onProgress: (s) => progress.push(s) }));
  assert.equal(stats.stopped, "end");
  assert.equal(f.loads, 3);
  assert.equal(stats.grewBy, 1800);
  assert.equal(stats.target, "main#m");
  assert.deepEqual(progress, progress.map((_, i) => i + 1));
  const cap = X.capture(doc, { useSelection: false });
  assert.match(cap.markdown, /loaded item 3/);
  assert.match(SC.describeStats(stats), /^scrolled: \d+ steps in main#m, content grew 1800 px$/);
});

test("scrollToLoad: step cap, cancel and Esc", async () => {
  const mk = () => {
    const { window } = new JSDOM('<body><div id="m" style="overflow-y:auto"></div></body>');
    Object.defineProperty(window, "innerHeight", { value: 600 });
    feed(window, window.document.getElementById("m"), { loads: 1000 });
    return window;
  };
  const s1 = await SC.scrollToLoad(mk().document, Object.assign({}, FAST, { maxSteps: 4 }));
  assert.equal(s1.stopped, "step-limit");
  assert.equal(s1.steps, 4);
  let n = 0;
  const s2 = await SC.scrollToLoad(mk().document, Object.assign({}, FAST, { isCancelled: () => ++n > 3 }));
  assert.equal(s2.stopped, "cancelled");
  const w = mk();
  setTimeout(() => w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" })), 30);
  const s3 = await SC.scrollToLoad(w.document, FAST);
  assert.equal(s3.stopped, "cancelled");
  const s4 = await SC.scrollToLoad(mk().document, Object.assign({}, FAST, { maxMs: 60 }));
  assert.equal(s4.stopped, "time-limit");
});

test("scrollToLoad: nothing to scroll is reported, not an error", async () => {
  const { window } = new JSDOM("<body><p>short</p></body>");
  const stats = await SC.scrollToLoad(window.document, FAST);
  assert.equal(stats.stopped, "nothing-to-scroll");
  assert.equal(SC.describeStats(stats), "scrolled: nothing to scroll");
  assert.equal(SC.DEFAULTS.maxSteps, 40);
  assert.equal(SC.DEFAULTS.maxMs, 60000);
});
