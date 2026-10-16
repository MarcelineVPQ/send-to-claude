"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const S = require("../extension/snapshot.js");

const NOW = new Date("2026-10-15T12:00:00.000Z");

function page(body, head) {
  return new JSDOM(
    "<!doctype html><html><head><title>Snap page</title>" + (head || "") + "</head><body>" + body + "</body></html>",
    { url: "https://app.example.com/docs/page.html" }
  ).window.document;
}

/** Pretend the browser has loaded an image (jsdom does not decode images). */
function loaded(img, w, h) {
  Object.defineProperty(img, "complete", { value: true });
  Object.defineProperty(img, "naturalWidth", { value: w || 10 });
  Object.defineProperty(img, "naturalHeight", { value: h || 10 });
}

function encoder(map) {
  // Same-origin images encode; others throw like a tainted canvas.
  return (img) => {
    const src = img.currentSrc || img.src;
    if (map && map[src] === "throw") throw new Error("SecurityError");
    if (!src.startsWith("https://app.example.com/")) throw new Error("SecurityError");
    return "data:image/png;base64,AAAA" + (map && map[src] ? map[src] : "");
  };
}

test("absolutizeCssUrls: relative url() and @import against the sheet, data: and absolute untouched", () => {
  const css = 'a{background:url(img/bg.png)} b{background:url("data:image/png;base64,xx")} c{background:url(https://cdn.x/y.png)} @import "more.css";';
  const out = S.absolutizeCssUrls(css, "https://app.example.com/static/css/site.css");
  assert.match(out, /url\("https:\/\/app\.example\.com\/static\/css\/img\/bg\.png"\)/);
  assert.match(out, /url\("data:image\/png;base64,xx"\)/);
  assert.match(out, /url\(https:\/\/cdn\.x\/y\.png\)/);
  assert.match(out, /@import "https:\/\/app\.example\.com\/static\/css\/more\.css"/);
});

test("collectStyles: readable sheets inlined, cross-origin sheets listed, fonts skipped", () => {
  const readable = {
    href: "https://app.example.com/a.css",
    media: { mediaText: "screen" },
    cssRules: [
      { type: 1, cssText: "body { color: red; }" },
      { type: 5, cssText: "@font-face { font-family: X; src: url(x.woff2); }" },
      { type: 1, cssText: ".hero { background: url(hero.jpg); }" },
    ],
  };
  const crossOrigin = {
    href: "https://cdn.other.com/b.css",
    media: { mediaText: "" },
    get cssRules() {
      throw new Error("SecurityError: cross-origin");
    },
  };
  const disabled = { disabled: true, cssRules: [{ type: 1, cssText: "x{}" }] };
  const st = S.collectStyles([readable, crossOrigin, disabled], "https://app.example.com/");
  assert.equal(st.inlined, 1);
  assert.deepEqual(st.unreadable, ["https://cdn.other.com/b.css"]);
  assert.equal(st.fontsSkipped, 1);
  assert.equal(st.blocks[0].media, "screen");
  assert.match(st.blocks[0].css, /body \{ color: red; \}/);
  assert.match(st.blocks[0].css, /https:\/\/app\.example\.com\/hero\.jpg/);
  assert.doesNotMatch(st.blocks[0].css, /font-face/);
});

test("snapshot: scripts, handlers, frames, base and refresh removed; styles inlined; base + banner added", () => {
  const doc = page(
    '<h1 onclick="steal()">Hello</h1><a href="javascript:evil()">x</a><a href="other.html">rel</a>' +
      '<script>alert(1)</script><iframe src="https://ads.example.net/frame"></iframe><noscript>no js</noscript>',
    '<base href="https://app.example.com/docs/"><meta http-equiv="refresh" content="0;url=/x"><style>h1 { color: rgb(1, 2, 3); }</style>' +
      '<script src="app.js"></script><link rel="canonical" href="https://app.example.com/docs/page.html"><link rel="preload" href="x.js">'
  );
  const r = S.snapshot(doc, { now: NOW, imageToDataUrl: encoder() });
  const html = r.html;
  assert.ok(html.startsWith("<!DOCTYPE html>\n<!--\n  Saved by Send to Claude from https://app.example.com/docs/page.html\n  at 2026-10-15T12:00:00.000Z"));
  assert.doesNotMatch(html, /<script|alert\(1\)|onclick|javascript:|http-equiv|<noscript|<iframe|rel="preload"/);
  assert.match(html, /<meta charset="utf-8"><base href="https:\/\/app\.example\.com\/docs\/">/);
  assert.match(html, /<style>h1 \{\s*color: rgb\(1, 2, 3\);?\s*\}<\/style>/);
  assert.match(html, /rel="canonical"/);
  assert.match(html, /data-stc-removed="iframe"[^>]*>\[iframe removed: https:\/\/ads\.example\.net\/frame\]/);
  assert.equal((html.match(/<base /g) || []).length, 1, "the page's own <base> is replaced by ours");
  assert.equal(r.stats.scriptsRemoved, 2);
  assert.equal(r.stats.framesRemoved, 1);
  assert.equal(r.tooLarge, false);
  // The live page is untouched.
  assert.ok(doc.querySelector("script"));
  assert.ok(doc.querySelector("h1").hasAttribute("onclick"));
});

test("snapshot: same-origin loaded images inlined, cross-origin and lazy ones kept as absolute URLs", () => {
  const doc = page(
    '<picture><source srcset="big.webp"><img id="a" src="img/a.png" srcset="img/a2.png 2x"></picture>' +
      '<img id="b" src="https://cdn.other.com/b.jpg">' +
      '<img id="c" data-src="img/lazy.png">' +
      '<img id="d" src="data:image/gif;base64,R0lGOD">'
  );
  loaded(doc.getElementById("a"));
  loaded(doc.getElementById("b"));
  const r = S.snapshot(doc, { now: NOW, imageToDataUrl: encoder() });
  const out = new JSDOM(r.html).window.document;
  const a = out.getElementById("a");
  assert.match(a.getAttribute("src"), /^data:image\/png;base64,AAAA/);
  assert.equal(a.hasAttribute("srcset"), false);
  assert.equal(out.querySelectorAll("source").length, 0, "picture sources dropped once inlined");
  const b = out.getElementById("b");
  assert.equal(b.getAttribute("src"), "https://cdn.other.com/b.jpg");
  assert.equal(b.getAttribute("data-stc-note"), "cross-origin: kept as URL");
  const c = out.getElementById("c");
  assert.equal(c.getAttribute("src"), "https://app.example.com/docs/img/lazy.png");
  assert.equal(c.getAttribute("data-stc-note"), "not loaded: kept as URL");
  assert.equal(out.getElementById("d").getAttribute("src"), "data:image/gif;base64,R0lGOD");
  assert.deepEqual(
    [r.stats.imagesInlined, r.stats.imagesCrossOrigin, r.stats.imagesNotLoaded, r.stats.imagesAlreadyData],
    [1, 1, 1, 1]
  );
});

test("snapshot: size cap leaves later images as URLs and warns; a page too big for the cap is not saved", () => {
  const doc = page('<img id="a" src="a.png"><img id="b" src="b.png"><p>' + "x".repeat(2000) + "</p>");
  loaded(doc.getElementById("a"));
  loaded(doc.getElementById("b"));
  const big = "B".repeat(3000);
  const enc = () => "data:image/png;base64," + big;
  const r = S.snapshot(doc, { now: NOW, imageToDataUrl: enc, maxBytes: 8000 });
  assert.equal(r.stats.imagesInlined, 1);
  assert.equal(r.stats.imagesOverCap, 1);
  assert.match(r.warnings[0], /1 images were left as URLs to stay under the 0 MB cap/);
  assert.ok(r.bytes <= 8000);
  const tiny = S.snapshot(doc, { now: NOW, imageToDataUrl: enc, maxBytes: 1000 });
  assert.equal(tiny.tooLarge, true);
  assert.equal(tiny.html, null);
});

test("snapshot: typed form values kept, passwords never", () => {
  const doc = page('<input id="t" value="old"><input id="p" type="password"><input id="c" type="checkbox"><textarea id="ta"></textarea><select id="s"><option>a</option><option>b</option></select>');
  doc.getElementById("t").value = "typed";
  doc.getElementById("p").value = "hunter2";
  doc.getElementById("c").checked = true;
  doc.getElementById("ta").value = "draft text";
  doc.getElementById("s").selectedIndex = 1;
  const html = S.snapshot(doc, { now: NOW }).html;
  assert.match(html, /id="t" value="typed"/);
  assert.doesNotMatch(html, /hunter2/);
  assert.match(html, /id="c" type="checkbox" checked=""/);
  assert.match(html, /<textarea id="ta">draft text<\/textarea>/);
  assert.match(html, /<option selected="">b<\/option>/);
});

test("snapshot: open shadow roots become declarative templates; our overlays are dropped", () => {
  const doc = page('<x-card id="h"></x-card><stc-picker-host></stc-picker-host>');
  doc.getElementById("h").attachShadow({ mode: "open" }).innerHTML = "<p>inside shadow</p><script>bad()</script>";
  const r = S.snapshot(doc, { now: NOW });
  assert.match(r.html, /<x-card id="h"><template shadowrootmode="open"><p>inside shadow<\/p><\/template><\/x-card>/);
  assert.doesNotMatch(r.html, /stc-picker-host|bad\(\)/);
  assert.equal(r.stats.shadowRoots, 1);
});

test("snapshot: canvas pixels become an image when readable", () => {
  const doc = page('<canvas id="cv" width="20" height="10" class="chart"></canvas>');
  const html = S.snapshot(doc, { now: NOW, canvasToDataUrl: () => "data:image/png;base64,CCCC" }).html;
  assert.match(html, /<img id="cv" class="chart" width="20" height="10" src="data:image\/png;base64,CCCC" alt="\[canvas\]">/);
});

test("companion .md: front matter, link, notes, warnings and page text", () => {
  const result = {
    bytes: 1234,
    tooLarge: false,
    warnings: ["2 images were left as URLs to stay under the 50 MB cap"],
    stats: { imagesInlined: 3, imagesCrossOrigin: 1, imagesNotLoaded: 0, imagesOverCap: 2, canvases: 0, stylesheetsInlined: 4, stylesheetsUnreadable: ["https://cdn/x.css"], fontsSkipped: 2, scriptsRemoved: 7, framesRemoved: 0 },
  };
  const { html, md } = S.snapshotFilenames("claude-inbox/2026-10-15-1200-snap-page");
  assert.equal(html, "claude-inbox/2026-10-15-1200-snap-page-snapshot.html");
  assert.equal(md, "claude-inbox/2026-10-15-1200-snap-page-snapshot.md");
  const doc = S.buildSnapshotDocument({
    url: "https://app.example.com/docs/page.html",
    title: "Snap page",
    site: "app.example.com",
    capturedAt: NOW.toISOString(),
    file: "2026-10-15-1200-snap-page-snapshot.html",
    result,
    markdown: "Readable text.",
    extractor: "generic-body",
    savedVia: "helper",
  });
  assert.match(doc, /^kind: "snapshot"$/m);
  assert.match(doc, /^file: "2026-10-15-1200-snap-page-snapshot\.html"$/m);
  assert.match(doc, /^images_as_urls: 3$/m);
  assert.match(doc, /^saved_via: "helper"$/m);
  assert.match(doc, /^warnings:\n {2}- "2 images were left as URLs/m);
  assert.match(doc, /Single-file snapshot: \[2026-10-15-1200-snap-page-snapshot\.html\]/);
  assert.match(doc, /> \*\*Warning:\*\* 2 images were left as URLs/);
  assert.match(doc, /## Page text\n\nReadable text\./);
});
