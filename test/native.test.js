"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const N = require("../extension/native.js");
const M = require("../extension/md.js");

function fakeHost(behaviour) {
  const calls = [];
  const send = async (host, msg) => {
    calls.push({ host, msg });
    return behaviour(msg, calls.length);
  };
  return { send, calls };
}

function fakeDownloads() {
  const saved = [];
  return {
    saved,
    download: async (content, filename) => {
      saved.push({ content, filename });
      return filename.split("/").pop();
    },
  };
}

test("relPathOf strips the downloads folder prefix", () => {
  assert.equal(N.relPathOf("claude-inbox/2026-a.md"), "2026-a.md");
  assert.equal(N.relPathOf("x.md"), "x.md");
});

test("bytesToBase64 handles large arrays in chunks", () => {
  const bytes = new Uint8Array(100000).map((_, i) => i % 256);
  assert.equal(N.bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
});

test("sink: uses the helper, sends text or base64 with kind and group", async () => {
  const host = fakeHost((msg) => ({ ok: true, relPath: msg.relPath, path: "/home/m/claude-inbox/" + msg.relPath }));
  const dl = fakeDownloads();
  const sink = N.createSink({ sendNative: host.send, download: dl.download });
  const r = await sink.save("claude-inbox/a.md", (via) => "via " + via, "markdown", "a");
  assert.deepEqual(r, { name: "a.md", via: "helper", path: "/home/m/claude-inbox/a.md" });
  assert.equal(host.calls[0].host, "send_to_claude");
  assert.deepEqual(host.calls[0].msg, { op: "save", relPath: "a.md", kind: "markdown", group: "a", text: "via helper" });
  await sink.save("claude-inbox/a.png", new Uint8Array([1, 2, 3]), "screenshot", "a");
  assert.equal(host.calls[1].msg.base64, "AQID");
  assert.equal(sink.via, "helper");
  assert.match(sink.describe(), /via helper → \/home\/m\/claude-inbox\//);
  assert.equal(dl.saved.length, 0);
});

test("sink: falls back to downloads when the helper is missing, and stays there", async () => {
  const host = fakeHost(() => {
    throw new Error("No such native application send_to_claude");
  });
  const dl = fakeDownloads();
  const sink = N.createSink({ sendNative: host.send, download: dl.download });
  const r = await sink.save("claude-inbox/a.png", new Uint8Array([1]), "screenshot");
  assert.equal(r.via, "downloads");
  const r2 = await sink.save("claude-inbox/a.md", (via) => "saved_via: " + via, "markdown");
  assert.equal(r2.via, "downloads");
  assert.equal(host.calls.length, 1, "no second helper attempt within one capture");
  assert.equal(dl.saved[1].content, "saved_via: downloads", "text is rebuilt for the path used");
  assert.match(sink.describe(), /Firefox downloads.*No such native application/);
  assert.ok(N.isMissingHost(new Error("No such native application send_to_claude")));
});

test("sink: a helper error reply (ok:false) also falls back", async () => {
  const host = fakeHost(() => ({ ok: false, error: "file too large" }));
  const dl = fakeDownloads();
  const sink = N.createSink({ sendNative: host.send, download: dl.download });
  const r = await sink.save("claude-inbox/a.md", "x", "markdown");
  assert.equal(r.via, "downloads");
  assert.match(sink.error, /file too large/);
});

test("withTimeout rejects a hanging helper call", async () => {
  await assert.rejects(N.withTimeout(new Promise(() => {}), 10, "helper"), /helper timed out/);
});

test("front matter says which path saved the file", () => {
  const cap = { url: "https://e.com/", title: "T", site: "e.com", extractor: "generic-body", markdown: "x", meta: {} };
  assert.match(M.buildDocument(cap, "2026-10-15T00:00:00.000Z", { savedVia: "helper" }), /^saved_via: "helper"$/m);
  assert.doesNotMatch(M.buildDocument(cap, "2026-10-15T00:00:00.000Z"), /saved_via/);
});

test("groupCaptures: by group, newest first, pinned only when all files are", () => {
  const g = N.groupCaptures([
    { relPath: "a.md", group: "a", created: 1, bytes: 10, pinned: true },
    { relPath: "a-shot.png", group: "a", created: 2, bytes: 5, pinned: false },
    { relPath: "b.md", group: "b", created: 5, bytes: 1, pinned: true },
  ]);
  assert.deepEqual(g.map((x) => [x.group, x.bytes, x.pinned]), [["b", 1, true], ["a", 15, false]]);
  assert.equal(N.formatBytes(1536), "1.5 KB");
});

test("policyFromForm / formFromPolicy round trip; empty expiry = never", () => {
  const form = { max_total_mb: "1024", expire_screenshot: "14", expire_snapshot: "14", expire_file: "30", expire_markdown: "", auto_gc: true };
  const r = N.policyFromForm(form);
  assert.deepEqual(r.config, { max_total_mb: 1024, expire_days: { screenshot: 14, snapshot: 14, file: 30, markdown: null }, auto_gc: true });
  assert.deepEqual(N.formFromPolicy(r.config), form);
  assert.match(N.policyFromForm(Object.assign({}, form, { max_total_mb: "" })).error, /Total size cap/);
  assert.match(N.policyFromForm(Object.assign({}, form, { expire_file: "-3" })).error, /Days for file/);
});

test("sink.importFile: helper import, else the file stays in Downloads", async () => {
  const host = fakeHost((msg) => ({ ok: true, relPath: msg.relPath, path: "/h/claude-inbox/" + msg.relPath, bytes: 9 }));
  const sink = N.createSink({ sendNative: host.send, download: fakeDownloads().download });
  const r = await sink.importFile("/home/m/Downloads/claude-inbox/a.pdf", "claude-inbox/2026-a.pdf", "file", "2026-a");
  assert.deepEqual(host.calls[0].msg, { op: "import", srcPath: "/home/m/Downloads/claude-inbox/a.pdf", relPath: "2026-a.pdf", kind: "file", group: "2026-a" });
  assert.equal(r.via, "helper");
  const down = N.createSink({ sendNative: async () => { throw new Error("No such native application"); }, download: fakeDownloads().download });
  const r2 = await down.importFile("/home/m/Downloads/claude-inbox/a(1).pdf", "claude-inbox/2026-a.pdf", "file");
  assert.deepEqual(r2, { name: "a(1).pdf", via: "downloads" });
});
