"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const EXT = path.join(__dirname, "..", "extension");

/** Load the settings page with a fake browser and a fake helper. */
function openOptions(helperReplies, opts) {
  const o = opts || {};
  const html = fs.readFileSync(path.join(EXT, "options", "options.html"), "utf8").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "moz-extension://x/options/options.html" });
  const win = dom.window;
  const calls = [];
  const storage = Object.assign({}, o.storage);
  win.browser = {
    runtime: {
      sendNativeMessage: async (hostName, msg) => {
        calls.push(msg);
        const r = helperReplies(msg);
        if (r instanceof Error) throw r;
        return r;
      },
    },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in storage).map((k) => [k, storage[k]])),
        set: async (obj) => Object.assign(storage, obj),
      },
    },
    commands: {
      getAll: async () => [
        { name: "_execute_action", shortcut: "Ctrl+Shift+L", description: "" },
        { name: "page-and-shot", shortcut: "", description: "Send page plus screenshot" },
      ],
      openShortcutSettings: () => calls.push({ op: "open-shortcuts" }),
    },
    permissions: { contains: async () => false, request: async () => true, remove: async () => true },
  };
  win.eval(fs.readFileSync(path.join(EXT, "native.js"), "utf8"));
  win.eval(fs.readFileSync(path.join(EXT, "options", "options.js"), "utf8"));
  win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
  return { win, doc: win.document, calls, storage };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

const CONFIG = { max_total_mb: 1024, expire_days: { screenshot: 14, snapshot: 14, file: 30, markdown: 90 }, auto_gc: true };

function helperUp(msg) {
  switch (msg.op) {
    case "ping":
      return { ok: true, version: "1.2.0", inbox: "/home/m/claude-inbox", config: CONFIG };
    case "list":
      return {
        ok: true, inbox: "/home/m/claude-inbox", count: 2, total_bytes: 3000,
        files: [
          { relPath: "a.md", group: "a", created: 100, bytes: 1000, pinned: false },
          { relPath: "a-shot.png", group: "a", created: 100, bytes: 2000, pinned: false },
        ],
      };
    case "gc-preview":
      return { ok: true, delete: [{ relPath: "a-shot.png", bytes: 2000, reason: "expired" }], total_before: 3000, total_after: 1000, kept: [] };
    case "gc-run":
      return { ok: true, deleted: [{ relPath: "a-shot.png", bytes: 2000 }], bytes: 2000 };
    case "keep":
      return { ok: true, changed: msg.relPaths, unknown: [] };
    case "config-set":
      return { ok: true, config: Object.assign({}, CONFIG, msg.config) };
    default:
      return { ok: false, error: "?" };
  }
}

test("settings: helper installed shows inbox, policy, recent captures and shortcuts", async () => {
  const { doc } = openOptions(helperUp);
  await tick();
  assert.match(doc.getElementById("path-status").textContent, /Helper 1\.2\.0 is installed: captures are saved to \/home\/m\/claude-inbox\//);
  assert.equal(doc.getElementById("install-help").hidden, true);
  assert.equal(doc.getElementById("policy").hidden, false);
  assert.equal(doc.getElementById("max_total_mb").value, "1024");
  assert.equal(doc.getElementById("expire_markdown").value, "90");
  assert.match(doc.getElementById("recent-list").textContent, /a\.md, a-shot\.png/);
  assert.match(doc.getElementById("shortcut-rows").textContent, /Ctrl\+Shift\+L/);
  assert.match(doc.getElementById("shortcut-rows").textContent, /none/);
});

test("settings: helper missing shows the downloads path and hides helper-only controls", async () => {
  const { doc } = openOptions(() => new Error("No such native application send_to_claude"));
  await tick();
  assert.match(doc.getElementById("path-status").textContent, /saved through Firefox downloads/);
  assert.equal(doc.getElementById("install-help").hidden, false);
  for (const id of ["policy", "clean", "recent"]) assert.equal(doc.getElementById(id).hidden, true, id);
});

test("settings: Clean now previews, then deletes exactly the previewed files on confirm", async () => {
  const { doc, calls } = openOptions(helperUp);
  await tick();
  doc.getElementById("gc-preview").click();
  await tick();
  assert.match(doc.getElementById("gc-result").textContent, /1 files \(2\.0 KB\) would be deleted:a-shot\.png/);
  assert.ok(!calls.some((c) => c.op === "gc-run"), "nothing deleted before confirming");
  const confirm = Array.from(doc.querySelectorAll("#gc-result button")).find((b) => /Delete these/.test(b.textContent));
  confirm.click();
  await tick();
  assert.deepEqual(Array.from(calls.find((c) => c.op === "gc-run").only), ["a-shot.png"]);
  assert.match(doc.getElementById("gc-result").textContent, /Deleted 1 files/);
});

test("settings: Keep pins every file of a capture; policy and capture settings save", async () => {
  const { doc, calls, storage, win } = openOptions(helperUp);
  await tick();
  const keep = doc.querySelector("#recent-list button");
  assert.equal(keep.textContent, "Keep");
  keep.click();
  await tick();
  assert.deepEqual(Array.from(calls.find((c) => c.op === "keep").relPaths), ["a.md", "a-shot.png"]);
  doc.getElementById("expire_markdown").value = "";
  doc.getElementById("policy-form").dispatchEvent(new win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(calls.find((c) => c.op === "config-set").config.expire_days.markdown, null);
  const speed = doc.getElementById("expand-speed");
  speed.value = "normal";
  speed.dispatchEvent(new win.Event("change"));
  await tick();
  assert.equal(storage.expandSpeed, "normal");
  doc.getElementById("edit-shortcuts").click();
  assert.ok(calls.some((c) => c.op === "open-shortcuts"));
});

test("settings: several-tabs permission is requested from the click and can be revoked", async () => {
  const { doc, win } = openOptions(helperUp);
  let granted = false;
  const asked = [];
  win.browser.permissions = {
    contains: async () => granted,
    request: async (p) => {
      asked.push(["request", p.origins[0]]);
      granted = true;
      return true;
    },
    remove: async (p) => {
      asked.push(["remove", p.origins[0]]);
      granted = false;
      return true;
    },
  };
  doc.getElementById("tabs-toggle").dataset.granted = "";
  doc.getElementById("tabs-toggle").click();
  await tick();
  assert.equal(doc.getElementById("tabs-toggle").textContent, "Revoke");
  assert.match(doc.getElementById("tabs-status").textContent, /Allowed/);
  doc.getElementById("tabs-toggle").click();
  await tick();
  assert.equal(doc.getElementById("tabs-toggle").textContent, "Allow");
  assert.deepEqual(asked, [["request", "<all_urls>"], ["remove", "<all_urls>"]]);
});
