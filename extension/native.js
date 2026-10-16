/*
 * native.js - talking to the optional native helper (send_to_claude_host.py)
 * and the "sink" that saves one capture's files: through the helper into
 * ~/claude-inbox/ when it is installed, else through Firefox downloads into
 * Downloads/claude-inbox/ (the 1.1 behaviour).
 *
 * Runs in the background page and the settings page (global STCNative) and
 * in the Node tests (module.exports). The browser calls are injected, so the
 * tests need no browser.
 */
(function (root) {
  "use strict";

  const HOST = "send_to_claude";
  const PREFIX = "claude-inbox/";

  /** Downloads-style name ("claude-inbox/x.md") -> helper relPath ("x.md"). */
  function relPathOf(name) {
    const s = String(name || "");
    return s.startsWith(PREFIX) ? s.slice(PREFIX.length) : s;
  }

  /** Uint8Array -> base64, in chunks (no huge argument lists). */
  function bytesToBase64(bytes) {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function withTimeout(promise, ms, what) {
    let t;
    const timer = new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(what + " timed out")), ms);
    });
    return Promise.race([promise, timer]).finally(() => clearTimeout(t));
  }

  /**
   * Call the helper. sendNative is browser.runtime.sendNativeMessage.
   * Resolves with the reply; rejects when the helper is missing, times out
   * or answers { ok: false }.
   */
  async function callHost(sendNative, msg, timeoutMs) {
    const reply = await withTimeout(Promise.resolve().then(() => sendNative(HOST, msg)), timeoutMs || 30000, "helper");
    if (!reply || reply.ok !== true) throw new Error("helper: " + ((reply && reply.error) || "no reply"));
    return reply;
  }

  /** "the helper is not installed" style errors from Firefox. */
  function isMissingHost(err) {
    return /No such native application|not found|disconnected|manifest/i.test(String((err && err.message) || err));
  }

  async function toPayload(content) {
    if (typeof content === "string") return { text: content, size: content.length };
    let bytes = content;
    if (content && typeof content.arrayBuffer === "function") bytes = new Uint8Array(await content.arrayBuffer());
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    return { base64: bytesToBase64(bytes), size: bytes.length };
  }

  /**
   * One capture's saver. deps:
   *   sendNative(host, msg) -> Promise<reply>   (runtime.sendNativeMessage)
   *   download(content, filename) -> Promise<savedBaseName>   (fallback)
   *   preferHelper: false to skip the helper entirely
   * save(filename, content, kind, group): content is a string, Blob,
   * Uint8Array, or a function (via) -> one of those, so text that names
   * the save path (front matter saved_via) is built for the path used.
   * Resolves with { name, via }. Once the helper fails, the rest of the
   * capture goes through downloads too, so all its files end up together.
   */
  function createSink(deps) {
    const state = {
      via: deps.preferHelper === false ? "downloads" : "helper",
      inbox: null,
      error: null,
    };
    async function viaDownloads(filename, content) {
      const c = typeof content === "function" ? content("downloads") : content;
      const name = await deps.download(c, filename);
      return { name, via: "downloads" };
    }
    async function save(filename, content, kind, group) {
      if (state.via === "helper") {
        try {
          const c = typeof content === "function" ? content("helper") : content;
          const payload = await toPayload(c);
          const msg = { op: "save", relPath: relPathOf(filename), kind: kind || "markdown", group: group || "" };
          if (payload.text !== undefined) msg.text = payload.text;
          else msg.base64 = payload.base64;
          const timeout = 30000 + Math.ceil(payload.size / (1024 * 1024)) * 1000;
          const reply = await callHost(deps.sendNative, msg, timeout);
          state.inbox = reply.path ? reply.path.slice(0, reply.path.length - reply.relPath.length) : state.inbox;
          return { name: reply.relPath, via: "helper", path: reply.path };
        } catch (e) {
          state.via = "downloads";
          state.error = String((e && e.message) || e);
        }
      }
      return viaDownloads(filename, content);
    }
    /**
     * Move a file Firefox downloaded into Downloads/claude-inbox/ into the
     * inbox (helper "import"). Without the helper it simply stays where
     * Firefox put it. Resolves with { name, via }.
     */
    async function importFile(srcPath, filename, kind, group) {
      if (state.via === "helper") {
        try {
          const reply = await callHost(deps.sendNative, { op: "import", srcPath, relPath: relPathOf(filename), kind: kind || "file", group: group || "" }, 120000);
          return { name: reply.relPath, via: "helper", path: reply.path, bytes: reply.bytes };
        } catch (e) {
          state.via = "downloads";
          state.error = String((e && e.message) || e);
        }
      }
      return { name: String(srcPath).split(/[\\/]/).pop(), via: "downloads" };
    }
    return {
      save,
      importFile,
      get via() {
        return state.via;
      },
      get error() {
        return state.error;
      },
      get inbox() {
        return state.inbox;
      },
      /** Short text for the badge tooltip. */
      describe() {
        if (state.via === "helper") return "via helper → " + (state.inbox || "~/claude-inbox/");
        return "via Firefox downloads → Downloads/claude-inbox/" + (state.error ? " (helper: " + state.error + ")" : "");
      },
    };
  }

  /* ---------- settings page helpers ---------- */

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + " B";
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + " MB";
    return (v / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }

  /**
   * Group the helper's file list by capture (its "group", else the name),
   * newest first: [{ group, created, files: [...], bytes, pinned }].
   * pinned is true when every file of the group is pinned.
   */
  function groupCaptures(files) {
    const map = new Map();
    for (const f of files || []) {
      const key = f.group || f.relPath;
      if (!map.has(key)) map.set(key, { group: key, created: 0, files: [], bytes: 0, pinned: true });
      const g = map.get(key);
      g.files.push(f);
      g.bytes += Number(f.bytes) || 0;
      g.created = Math.max(g.created, Number(f.created) || 0);
      if (!f.pinned) g.pinned = false;
    }
    return Array.from(map.values()).sort((a, b) => b.created - a.created);
  }

  const KINDS = ["screenshot", "snapshot", "file", "markdown"];

  /**
   * Settings form values (strings) -> helper config patch. Empty expiry
   * means "never" (null). Returns { config } or { error }.
   */
  function policyFromForm(values) {
    const num = (v) => {
      const t = String(v === undefined || v === null ? "" : v).trim();
      if (!t) return null;
      const n = Number(t);
      return Number.isFinite(n) && n > 0 ? n : NaN;
    };
    const cap = num(values.max_total_mb);
    if (cap === null || Number.isNaN(cap)) return { error: "Total size cap must be a positive number of MB." };
    const expire = {};
    for (const k of KINDS) {
      const d = num(values["expire_" + k]);
      if (Number.isNaN(d)) return { error: "Days for " + k + " must be a positive number, or empty for never." };
      expire[k] = d;
    }
    return { config: { max_total_mb: cap, expire_days: expire, auto_gc: !!values.auto_gc } };
  }

  /** Helper config -> form values (strings). */
  function formFromPolicy(config) {
    const c = config || {};
    const out = { max_total_mb: String(c.max_total_mb || ""), auto_gc: c.auto_gc !== false };
    for (const k of KINDS) {
      const d = c.expire_days && c.expire_days[k];
      out["expire_" + k] = d === null || d === undefined ? "" : String(d);
    }
    return out;
  }

  const api = { HOST, KINDS, policyFromForm, formFromPolicy, relPathOf, bytesToBase64, callHost, isMissingHost, createSink, formatBytes, groupCaptures, withTimeout };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCNative = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
