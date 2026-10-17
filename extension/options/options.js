/*
 * options.js - the settings page: which save path is active, capture
 * settings, the helper's clean-up policy, "Clean now" with a preview and a
 * confirm, Keep/Unkeep on recent captures, and the shortcut list.
 * Talks to the native helper directly (runtime.sendNativeMessage).
 */
/* global STCNative */
"use strict";

const $ = (id) => document.getElementById(id);
const send = (host, msg) => browser.runtime.sendNativeMessage(host, msg);
const host = (msg) => STCNative.callHost(send, msg, 30000);

const EXPAND_SPEED_KEY = "expandSpeed";
const SNAPSHOT_MAX_KEY = "snapshotMaxMb";
const DISCORD_MAX_KEY = "discordMaxMessages";
const RECENT_LIMIT = 60;

/** Small DOM builder (no innerHTML). */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

function setStatus(el, text, kind) {
  el.textContent = text || "";
  el.className = "status" + (kind ? " " + kind : "");
}

function when(seconds) {
  return new Date(seconds * 1000).toLocaleString();
}

/* ---------- save path ---------- */

let helper = null; // ping reply, or null when not available

async function checkHelper() {
  const status = $("path-status");
  setStatus(status, "Checking for the helper…");
  try {
    helper = await host({ op: "ping" });
    setStatus(status, "Helper " + helper.version + " is installed: captures are saved to " + helper.inbox + "/", "ok");
    $("install-help").hidden = true;
  } catch (e) {
    helper = null;
    setStatus(status, "Helper not available (" + ((e && e.message) || e) + "): captures are saved through Firefox downloads.", "warn");
    $("install-help").hidden = false;
  }
  for (const id of ["policy", "clean", "recent"]) $(id).hidden = !helper;
  if (helper) {
    fillPolicy(helper.config);
    await loadRecent();
  }
}

/* ---------- capture settings (storage.local) ---------- */

async function loadCaptureSettings() {
  let got = {};
  try {
    got = await browser.storage.local.get([EXPAND_SPEED_KEY, SNAPSHOT_MAX_KEY, DISCORD_MAX_KEY]);
  } catch (_) {
    /* defaults below */
  }
  $("expand-speed").value = got[EXPAND_SPEED_KEY] === "normal" ? "normal" : "fast";
  $("snapshot-max").value = String(got[SNAPSHOT_MAX_KEY] || 50);
  $("discord-max").value = String(got[DISCORD_MAX_KEY] || 200);
}

async function saveCaptureSetting(key, value, label) {
  try {
    await browser.storage.local.set({ [key]: value });
    setStatus($("capture-status"), label + " saved.", "ok");
  } catch (e) {
    setStatus($("capture-status"), "Could not save: " + ((e && e.message) || e), "bad");
  }
}

/* ---------- policy ---------- */

function fillPolicy(config) {
  const v = STCNative.formFromPolicy(config);
  for (const [k, val] of Object.entries(v)) {
    const el = $(k);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = !!val;
    else el.value = val;
  }
}

async function savePolicy(ev) {
  ev.preventDefault();
  const form = $("policy-form");
  const values = {};
  for (const el of form.elements) if (el.name) values[el.name] = el.type === "checkbox" ? el.checked : el.value;
  const res = STCNative.policyFromForm(values);
  const status = $("policy-status");
  if (res.error) return setStatus(status, res.error, "bad");
  try {
    const reply = await host({ op: "config-set", config: res.config });
    fillPolicy(reply.config);
    setStatus(status, "Saved.", "ok");
  } catch (e) {
    setStatus(status, (e && e.message) || String(e), "bad");
  }
}

/* ---------- clean now ---------- */

async function previewClean() {
  const box = $("gc-result");
  box.replaceChildren(h("p", { class: "status" }, "Working out what would be deleted…"));
  let plan;
  try {
    plan = await host({ op: "gc-preview" });
  } catch (e) {
    box.replaceChildren(h("p", { class: "status bad" }, (e && e.message) || String(e)));
    return;
  }
  const total = plan.delete.reduce((s, d) => s + d.bytes, 0);
  const parts = [
    h("p", null, "Inbox (files the helper wrote): " + STCNative.formatBytes(plan.total_before) + "."),
  ];
  if (!plan.delete.length) {
    parts.push(h("p", { class: "status ok" }, "Nothing to delete under the current policy."));
  } else {
    parts.push(
      h("p", null, plan.delete.length + " files (" + STCNative.formatBytes(total) + ") would be deleted:"),
      h(
        "ul",
        { class: "plan" },
        plan.delete.map((d) => h("li", null, h("span", { class: "name" }, d.relPath), h("span", { class: "hint" }, STCNative.formatBytes(d.bytes) + " · " + d.reason)))
      )
    );
    const confirmBtn = h("button", { type: "button", class: "danger" }, "Delete these " + plan.delete.length + " files");
    const cancelBtn = h("button", { type: "button" }, "Cancel");
    confirmBtn.addEventListener("click", () => runClean(plan.delete.map((d) => d.relPath)));
    cancelBtn.addEventListener("click", () => box.replaceChildren());
    parts.push(h("p", null, confirmBtn, " ", cancelBtn));
  }
  if (plan.kept && plan.kept.length) {
    parts.push(h("p", { class: "hint" }, plan.kept.length + " files are left alone because they changed since they were saved."));
  }
  box.replaceChildren(...parts);
}

async function runClean(only) {
  const box = $("gc-result");
  try {
    const r = await host({ op: "gc-run", only });
    box.replaceChildren(h("p", { class: "status ok" }, "Deleted " + r.deleted.length + " files (" + STCNative.formatBytes(r.bytes) + ")."));
    await loadRecent();
  } catch (e) {
    box.replaceChildren(h("p", { class: "status bad" }, (e && e.message) || String(e)));
  }
}

/* ---------- recent captures, keep/unkeep ---------- */

async function loadRecent() {
  const list = $("recent-list");
  let reply;
  try {
    reply = await host({ op: "list", limit: 300 });
  } catch (e) {
    list.replaceChildren(h("li", { class: "status bad" }, (e && e.message) || String(e)));
    return;
  }
  const groups = STCNative.groupCaptures(reply.files).slice(0, RECENT_LIMIT);
  let last = "";
  if (reply.last_gc && reply.last_gc.at) {
    last = " Last clean-up " + when(reply.last_gc.at) + ": " + reply.last_gc.deleted + " files.";
  }
  $("recent-summary").textContent =
    reply.count + " files, " + STCNative.formatBytes(reply.total_bytes) + " in " + reply.inbox + "/." + last;
  if (!groups.length) {
    list.replaceChildren(h("li", { class: "hint" }, "No captures yet."));
    return;
  }
  list.replaceChildren(
    ...groups.map((g) => {
      const btn = h("button", { type: "button" }, g.pinned ? "Unkeep" : "Keep");
      btn.title = g.pinned ? "Allow clean-up to delete this capture again" : "Never delete this capture";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await host({ op: g.pinned ? "unkeep" : "keep", relPaths: g.files.map((f) => f.relPath) });
          await loadRecent();
        } catch (e) {
          btn.disabled = false;
          btn.textContent = "Failed: " + ((e && e.message) || e);
        }
      });
      return h(
        "li",
        null,
        h("span", { class: "name" }, g.group),
        g.pinned ? h("span", { class: "pin" }, "kept") : null,
        h("span", { class: "hint" }, when(g.created) + " · " + STCNative.formatBytes(g.bytes)),
        btn,
        h("span", { class: "files" }, g.files.map((f) => f.relPath).join(", "))
      );
    })
  );
}

/* ---------- shortcuts ---------- */

async function loadShortcuts() {
  const rows = $("shortcut-rows");
  let cmds = [];
  try {
    cmds = await browser.commands.getAll();
  } catch (_) {
    /* leave the table empty */
  }
  rows.replaceChildren(
    ...cmds.map((c) =>
      h("tr", null, h("td", null, c.name === "_execute_action" ? "C Send (toolbar button)" : c.description || c.name), h("td", { class: "keys" }, c.shortcut ? h("kbd", null, c.shortcut) : h("span", { class: "hint" }, "none")))
    )
  );
  const btn = $("edit-shortcuts");
  if (!browser.commands.openShortcutSettings) {
    btn.hidden = true;
  } else {
    btn.addEventListener("click", () => browser.commands.openShortcutSettings());
  }
}

/* ---------- several tabs (optional permission) ---------- */

const ALL_SITES = { origins: ["<all_urls>"] };

async function showTabsPermission() {
  let granted = false;
  try {
    granted = await browser.permissions.contains(ALL_SITES);
  } catch (_) {
    granted = false;
  }
  setStatus($("tabs-status"), granted ? "Allowed: Send captures every highlighted tab." : "Not allowed: Send captures only the current tab, and says so when several are highlighted.", granted ? "ok" : "warn");
  $("tabs-toggle").textContent = granted ? "Revoke" : "Allow";
  $("tabs-toggle").dataset.granted = granted ? "1" : "";
}

function toggleTabsPermission() {
  // Called straight from the click, so Firefox accepts the request.
  const granted = $("tabs-toggle").dataset.granted === "1";
  const p = granted ? browser.permissions.remove(ALL_SITES) : browser.permissions.request(ALL_SITES);
  p.then(showTabsPermission, (e) => setStatus($("tabs-status"), (e && e.message) || String(e), "bad"));
}

/* ---------- start ---------- */

document.addEventListener("DOMContentLoaded", () => {
  $("recheck").addEventListener("click", checkHelper);
  $("expand-speed").addEventListener("change", (e) => saveCaptureSetting(EXPAND_SPEED_KEY, e.target.value, "Expand speed"));
  $("snapshot-max").addEventListener("change", (e) => {
    const n = Math.round(Number(e.target.value));
    if (!Number.isFinite(n) || n < 1 || n > 200) {
      setStatus($("capture-status"), "The size cap is 1 to 200 MB.", "bad");
      return;
    }
    saveCaptureSetting(SNAPSHOT_MAX_KEY, n, "Single-file size cap");
  });
  $("discord-max").addEventListener("change", (e) => {
    const n = Math.round(Number(e.target.value));
    if (!Number.isFinite(n) || n < 20 || n > 2000) {
      setStatus($("capture-status"), "Discord history is 20 to 2000 messages.", "bad");
      return;
    }
    saveCaptureSetting(DISCORD_MAX_KEY, n, "Discord history");
  });
  $("policy-form").addEventListener("submit", savePolicy);
  $("gc-preview").addEventListener("click", previewClean);
  $("tabs-toggle").addEventListener("click", toggleTabsPermission);
  showTabsPermission();
  loadCaptureSettings();
  loadShortcuts();
  checkHelper();
});
