"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const NB = require("../extension/notebox.js");
const M = require("../extension/md.js");
const C = require("../extension/capture.js");
const S = require("../extension/snapshot.js");

function dom() {
  return new JSDOM("<!doctype html><html><head><title>Page</title></head><body><p id='p'>Some text here</p><input id='pageinput'></body></html>", {
    url: "https://mail.example.com/inbox",
  });
}

test("buttonsFor: selection renames the page button; Expand only on Reddit", () => {
  assert.equal(NB.buttonsFor(false, false)[0][1], "Send page");
  assert.equal(NB.buttonsFor(true, false)[0][1], "Send selection");
  assert.ok(!NB.buttonsFor(false, false).some(([k]) => k === "expand"));
  assert.ok(NB.buttonsFor(false, true).some(([k]) => k === "expand"));
  assert.equal(NB.normalizeKind("nope"), "page");
});

test("note box: Ctrl+Enter sends the note with the highlighted kind, and the box is removed", () => {
  const { window } = dom();
  const doc = window.document;
  let result = null;
  const c = NB.start(doc, { lastKind: "shot-visible", onDone: (...a) => (result = a) });
  assert.ok(doc.querySelector(NB.HOST_TAG));
  c._textarea.value = "Summarise this\nplease";
  c._textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, composed: true }));
  assert.deepEqual(result, ["shot-visible", "Summarise this\nplease", null]);
  assert.equal(doc.querySelector(NB.HOST_TAG), null);
});

test("note box: keys typed in the box do not reach the page; Esc cancels", () => {
  const { window } = dom();
  const doc = window.document;
  const pageKeys = [];
  doc.addEventListener("keydown", (e) => pageKeys.push(e.key));
  let result = null;
  const c = NB.start(doc, { onDone: (...a) => (result = a) });
  c._textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, composed: true }));
  assert.deepEqual(pageKeys, [], "Gmail-style shortcuts stay quiet");
  c._textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
  assert.equal(result[0], "cancel");
  assert.equal(result[1], "");
});

test("note box: the selection is read before the box takes focus and is passed back for 'page'", () => {
  const { window } = dom();
  const doc = window.document;
  let result = null;
  const sel = { extractor: "selection", markdown: "Some text" };
  const c = NB.start(doc, { readSelection: () => sel, onDone: (...a) => (result = a) });
  c._send("page");
  assert.equal(result[0], "page");
  assert.equal(result[2], sel);
});

test("note goes into front matter and the top of the body, for every kind of file", () => {
  const cap = { url: "https://e.com/", title: "T", site: "e.com", extractor: "selection", markdown: "Body", meta: {} };
  const md = M.buildDocument(cap, "2026-10-15T00:00:00.000Z", { note: "Line one\r\nLine two", savedVia: "helper" });
  assert.match(md, /^note: "Line one\\nLine two"$/m);
  assert.match(md, /---\n\n> \*\*Note:\*\* Line one\n> Line two\n\n# T\n\nBody\n$/);

  const shot = C.buildShotDocument({ url: "https://e.com/", title: "T", mode: "visible", images: ["a.png"], note: "Look at the chart" });
  assert.match(shot, /^note: "Look at the chart"$/m);
  assert.match(shot, /---\n\n> \*\*Note:\*\* Look at the chart\n\n# T/);

  const snap = S.buildSnapshotDocument({
    url: "https://e.com/", title: "T", file: "x.html", note: "Keep the layout",
    result: { bytes: 1, tooLarge: false, warnings: [], stats: { imagesInlined: 0, imagesCrossOrigin: 0, imagesNotLoaded: 0, imagesOverCap: 0, canvases: 0, stylesheetsInlined: 0, stylesheetsUnreadable: [], fontsSkipped: 0, scriptsRemoved: 0, framesRemoved: 0 } },
  });
  assert.match(snap, /^note: "Keep the layout"$/m);
  assert.match(snap, /> \*\*Note:\*\* Keep the layout/);
  assert.doesNotMatch(M.buildDocument(cap, "x"), /note:|\*\*Note/);
});
