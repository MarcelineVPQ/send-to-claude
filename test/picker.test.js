"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const P = require("../extension/picker.js");
const X = require("../extension/extract.js");

function dom(html) {
  return new JSDOM("<!doctype html><html><head><title>Picker page</title></head><body>" + html + "</body></html>", {
    url: "https://app.example.com/channel/1",
  });
}

const all = () => true;

/* ---------- element walking ---------- */

test("ancestorChain: element up to body, never <html>", () => {
  const doc = dom('<main><section id="s"><p id="p"><b id="b">x</b></p></section></main>').window.document;
  const chain = P.ancestorChain(doc.getElementById("b"), doc);
  assert.deepEqual(chain.map((e) => e.tagName), ["B", "P", "SECTION", "MAIN", "BODY"]);
  assert.deepEqual(P.ancestorChain(doc.documentElement, doc).map((e) => e.tagName), ["BODY"]);
});

test("createPath: up to parents, down back to the hovered element, then into children", () => {
  const doc = dom('<div id="outer"><div id="mid"><span id="leaf"><i id="kid1"></i><em id="kid2"></em></span></div></div>').window.document;
  const leaf = doc.getElementById("leaf");
  const noBox = new Set([doc.getElementById("kid1")]);
  const path = P.createPath(leaf, doc, (el) => !noBox.has(el));
  assert.equal(path.current().id, "leaf");
  assert.equal(path.up().id, "mid");
  assert.equal(path.up().id, "outer");
  assert.equal(path.up().tagName, "BODY");
  assert.equal(path.up().tagName, "BODY", "stops at body");
  assert.equal(path.down().id, "outer");
  assert.equal(path.down().id, "mid");
  assert.equal(path.down().id, "leaf");
  // Past the hovered element: first child that has a box (kid1 has none).
  assert.equal(path.down().id, "kid2");
  assert.equal(path.down().id, "kid2", "no children left: stays");
  assert.equal(path.up().id, "leaf");
});

test("createPath: skips the picker's own elements when going down", () => {
  const doc = dom('<div id="a"><stc-picker-host></stc-picker-host><p id="p">x</p></div>').window.document;
  const own = (el) => el.tagName === "STC-PICKER-HOST";
  const path = P.createPath(doc.getElementById("a"), doc, all, own);
  assert.equal(path.down().id, "p");
});

test("parentOf / ancestorChain cross open shadow roots", () => {
  const doc = dom('<shreddit-comment id="host"></shreddit-comment>').window.document;
  const host = doc.getElementById("host");
  const sr = host.attachShadow({ mode: "open" });
  sr.innerHTML = '<div id="inner"><p id="deep">x</p></div>';
  const deep = sr.getElementById("deep");
  assert.equal(P.parentOf(sr.getElementById("inner")), host);
  assert.deepEqual(P.ancestorChain(deep, doc).map((e) => e.id || e.tagName), ["deep", "inner", "host", "BODY"]);
});

test("elementAt: ignores the overlay host, dives into open shadow roots", () => {
  const doc = dom('<div id="target">x</div><shreddit-post id="sp"></shreddit-post>').window.document;
  const overlay = doc.createElement("stc-picker-host");
  doc.documentElement.appendChild(overlay);
  const target = doc.getElementById("target");
  const isOwn = (el) => el === overlay;
  doc.elementsFromPoint = () => [overlay, target, doc.body, doc.documentElement];
  assert.equal(P.elementAt(doc, 5, 5, isOwn), target);

  const sp = doc.getElementById("sp");
  const sr = sp.attachShadow({ mode: "open" });
  sr.innerHTML = '<h1 id="t">Title</h1>';
  sr.elementsFromPoint = () => [sr.getElementById("t"), sp];
  doc.elementsFromPoint = () => [overlay, sp, doc.body];
  assert.equal(P.elementAt(doc, 5, 5, isOwn).id, "t");

  doc.elementsFromPoint = () => [overlay, doc.documentElement];
  assert.equal(P.elementAt(doc, 5, 5, isOwn), doc.body, "html maps to body");
});

test("describeElement: tag, id, first two classes, size", () => {
  const doc = dom('<div id="msg" class="message  cozy  hover">x</div>').window.document;
  assert.equal(P.describeElement(doc.getElementById("msg"), { width: 640.4, height: 72.6 }), "div#msg.message.cozy 640×73");
});

test("wheelStep: up = parent, down = child, trackpad deltas accumulate, rate-limited", () => {
  const st = {};
  assert.equal(P.wheelStep(st, -120, 0, 1000), -1);
  assert.equal(P.wheelStep(st, -120, 0, 1010), 0, "too soon");
  assert.equal(P.wheelStep(st, 3, 1, 1200), 1, "3 lines = 48 px down");
  const tp = {};
  assert.equal(P.wheelStep(tp, 10, 0, 0), 0);
  assert.equal(P.wheelStep(tp, 10, 0, 1), 0);
  assert.equal(P.wheelStep(tp, 25, 0, 2), 1);
  assert.equal(P.wheelStep(tp, -10, 0, 200), 0, "direction change resets");
});

test("placeBar: below, above, or inside; clamped to the viewport", () => {
  const view = { width: 1000, height: 800 };
  const bar = { width: 360, height: 32 };
  assert.deepEqual(P.placeBar({ left: 100, top: 100, width: 200, height: 100 }, bar, view), { left: 100, top: 208 });
  assert.deepEqual(P.placeBar({ left: 900, top: 700, width: 100, height: 90 }, bar, view), { left: 632, top: 660 });
  assert.deepEqual(P.placeBar({ left: -50, top: 0, width: 1100, height: 800 }, bar, view), { left: 8, top: 8 });
});

test("normalizeAction defaults to text", () => {
  assert.equal(P.normalizeAction("both"), "both");
  assert.equal(P.normalizeAction("rm -rf"), "text");
  assert.equal(P.normalizeAction(undefined), "text");
});

/* ---------- overlay lifecycle (jsdom) ---------- */

function setupOverlay(html) {
  const d = dom(html);
  const { window } = d;
  const doc = window.document;
  const before = doc.documentElement.outerHTML;
  const done = [];
  const pageEvents = [];
  for (const t of ["click", "mousedown", "keydown", "wheel"]) doc.addEventListener(t, () => pageEvents.push(t));
  const ctl = P.start(doc, { lastAction: "shot", onDone: (a, el) => done.push([a, el]) });
  return { window, doc, before, done, pageEvents, ctl };
}

test("overlay: closed shadow root on one host, page untouched, removed on Esc", () => {
  const { window, doc, before, done, pageEvents, ctl } = setupOverlay('<div id="a">hello</div>');
  const host = doc.querySelector(P.HOST_TAG);
  assert.ok(host, "host added");
  assert.equal(host.parentNode, doc.documentElement, "outside <body>");
  assert.equal(host.shadowRoot, null, "shadow root is closed");
  assert.match(host.getAttribute("style"), /z-index: 2147483647 !important/);
  assert.equal(doc.body.innerHTML, '<div id="a">hello</div>', "page content untouched");
  assert.equal(globalThis.STCPickerActive, ctl);

  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(done.length, 1);
  assert.equal(done[0][0], "cancel");
  assert.equal(doc.querySelector(P.HOST_TAG), null, "host removed");
  assert.equal(doc.documentElement.outerHTML, before, "document back to how it was");
  assert.deepEqual(pageEvents, [], "the page never saw the Esc");
  assert.equal(globalThis.STCPickerActive, null);
});

test("overlay: click selects the hovered element, swallows the click, arrows walk, Enter sends the default", async () => {
  const { window, doc, done, pageEvents } = setupOverlay('<section id="s"><p id="p">text <b id="b">bold</b></p></section>');
  const host = doc.querySelector(P.HOST_TAG);
  const b = doc.getElementById("b");
  doc.elementsFromPoint = () => [host, b, doc.getElementById("p"), doc.body];
  for (const el of [b, doc.getElementById("p"), doc.getElementById("s")]) {
    el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 20, right: 110, bottom: 30, x: 10, y: 10 });
  }
  host.dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 15, clientY: 15, button: 0 }));
  assert.deepEqual(pageEvents, [], "page did not get the click");
  assert.equal(done.length, 0, "bar is open, nothing sent yet");

  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.equal(done.length, 1);
  assert.equal(done[0][0], "shot", "Enter runs the remembered default");
  assert.equal(done[0][1].id, "p", "up, up, down = the parent <p>");
  assert.equal(doc.querySelector(P.HOST_TAG), null);
  assert.deepEqual(pageEvents, []);
});

test("overlay: other keys still reach the page; a second start replaces nothing on the page", () => {
  const { window, doc, pageEvents, ctl } = setupOverlay("<p>x</p>");
  doc.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  assert.deepEqual(pageEvents, ["keydown"]);
  ctl.cancel();
  assert.equal(doc.querySelectorAll(P.HOST_TAG).length, 0);
});

/* ---------- text from the picked element ---------- */

test("captureElement: Markdown of the picked element, extractor 'picker'", () => {
  const doc = dom(
    '<nav>menu</nav><div id="msg"><h3>Marcy</h3><p>Look at <a href="/x">this</a>, <b>now</b>.</p>' +
      '<ul><li>one</li><li>two</li></ul><span hidden>secret</span><nav>inner nav kept</nav></div>'
  ).window.document;
  const cap = X.captureElement(doc, doc.getElementById("msg"), { element: "div#msg 300×80" });
  assert.equal(cap.extractor, "picker");
  assert.equal(cap.title, "Picker page");
  assert.equal(cap.url, "https://app.example.com/channel/1");
  assert.equal(cap.meta.element, "div#msg 300×80");
  assert.match(cap.markdown, /^### Marcy/);
  assert.match(cap.markdown, /Look at \[this\]\(https:\/\/app\.example\.com\/x\), \*\*now\*\*\./);
  assert.match(cap.markdown, /- one\n- two/);
  assert.match(cap.markdown, /inner nav kept/, "the user chose it: no junk filtering");
  assert.doesNotMatch(cap.markdown, /secret|menu/);
});

test("captureElement: falls back to plain text for elements the converter skips", () => {
  const doc = dom('<button id="btn">Click me</button>').window.document;
  assert.equal(X.captureElement(doc, doc.getElementById("btn")).markdown, "Click me");
});
