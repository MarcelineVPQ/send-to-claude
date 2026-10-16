/*
 * background.js - runs only when the user clicks the toolbar button, a menu
 * item or a keyboard shortcut. Injects md.js + extract.js (+ expand.js) into
 * that tab, saves the Markdown to Downloads/claude-inbox/ and copies it to
 * the clipboard. No network requests, no telemetry.
 *
 * STCMarkdown (md.js) is loaded before this file (manifest background.scripts).
 */
/* global STCMarkdown */
"use strict";

const MENU_SEND = "send-to-claude";
const MENU_EXPAND = "expand-and-send";
const BADGE_MS = 2000;
const DEFAULT_TITLE = "Send to Claude";

// Tabs with an "expand all" run in progress. A second click cancels it.
const running = new Set();

function createMenus() {
  browser.menus.removeAll().then(() => {
    browser.menus.create({ id: MENU_SEND, title: "Send to Claude", contexts: ["page", "selection"] });
    browser.menus.create({ id: MENU_EXPAND, title: "Expand all, then send to Claude", contexts: ["page"] });
  });
}

browser.runtime.onInstalled.addListener(createMenus);
browser.runtime.onStartup.addListener(createMenus);

// Toolbar button and its shortcut (_execute_action).
browser.action.onClicked.addListener((tab) => {
  if (tab && running.has(tab.id)) cancelExpand(tab.id);
  else sendTab(tab, null);
});

browser.menus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (running.has(tab.id)) return cancelExpand(tab.id);
  if (info.menuItemId === MENU_SEND) sendTab(tab, info.selectionText || null);
  else if (info.menuItemId === MENU_EXPAND) expandAndSend(tab);
});

browser.commands.onCommand.addListener(async (name, tab) => {
  if (name !== "expand-and-send") return;
  if (!tab) [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  if (running.has(tab.id)) cancelExpand(tab.id);
  else expandAndSend(tab);
});

// Progress from the page during an expand run (also keeps this page awake).
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "stc-progress" || !sender.tab) return;
  const tabId = sender.tab.id;
  if (!running.has(tabId)) return;
  browser.action.setBadgeText({ text: msg.round ? String(msg.round) : "…", tabId }).catch(() => {});
  browser.action
    .setTitle({ title: DEFAULT_TITLE + " - expanding: round " + msg.round + ", " + msg.clicks + " clicks (click or Esc to stop)", tabId })
    .catch(() => {});
});

const badgeTimers = new Map();

function setBusyBadge(tabId) {
  clearTimeout(badgeTimers.get(tabId));
  browser.action.setBadgeBackgroundColor({ color: "#1565c0", tabId }).catch(() => {});
  browser.action.setBadgeText({ text: "…", tabId }).catch(() => {});
  browser.action.setTitle({ title: DEFAULT_TITLE + " - expanding (click or Esc to stop)", tabId }).catch(() => {});
}

function showBadge(tabId, ok, message) {
  const text = ok ? "✓" : "!";
  const color = ok ? "#2e7d32" : "#c62828";
  browser.action.setBadgeBackgroundColor({ color, tabId }).catch(() => {});
  browser.action.setBadgeText({ text, tabId }).catch(() => {});
  browser.action
    .setTitle({ title: message ? DEFAULT_TITLE + " - " + message : DEFAULT_TITLE, tabId })
    .catch(() => {});
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.set(
    tabId,
    setTimeout(() => {
      badgeTimers.delete(tabId);
      browser.action.setBadgeText({ text: "", tabId }).catch(() => {});
      // Keep a failure reason in the tooltip until the next click.
      if (ok) browser.action.setTitle({ title: DEFAULT_TITLE, tabId }).catch(() => {});
    }, BADGE_MS)
  );
}

function resultOf(results) {
  const res = results && results[0];
  if (!res) throw new Error("no result from page");
  if (res.error) throw new Error(String(res.error.message || res.error));
  if (!res.result) throw new Error("page returned nothing");
  return res.result;
}

async function extractFromTab(tabId, selectionText) {
  await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "extract.js"] });
  return resultOf(
    await browser.scripting.executeScript({
      target: { tabId },
      func: (selText) => globalThis.STCExtract.capture(document, { selectionText: selText }),
      args: [selectionText],
    })
  );
}

// Runs in the page: expand, then capture. Only clicks the page's own controls.
async function pageExpandAndCapture() {
  const state = (globalThis.STCExpandState = { cancelled: false });
  let last = { round: 0, clicks: 0 };
  const ping = () => browser.runtime.sendMessage({ type: "stc-progress", ...last }).catch(() => {});
  const heartbeat = setInterval(ping, 5000);
  let stats;
  try {
    stats = await globalThis.STCExpand.expandAll(document, {
      isCancelled: () => state.cancelled,
      onProgress: (round, clicks) => {
        last = { round, clicks };
        ping();
      },
    });
  } finally {
    clearInterval(heartbeat);
    globalThis.STCExpandState = null;
  }
  const note = globalThis.STCExpand.describe(stats);
  const cap = globalThis.STCExtract.capture(document, { useSelection: false, note });
  if (note) {
    cap.meta.expanded = stats.rounds + " rounds, " + stats.clicks + " clicks";
    if (stats.stopped !== "done") cap.meta.expand_stopped = stats.stopped;
  }
  return cap;
}

async function expandAndSend(tab) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  running.add(tabId);
  setBusyBadge(tabId);
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "extract.js", "expand.js"] });
    const capture = resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageExpandAndCapture }));
    running.delete(tabId);
    await deliver(tabId, capture);
  } catch (e) {
    running.delete(tabId);
    console.error("Send to Claude (expand) failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}

function cancelExpand(tabId) {
  browser.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        if (globalThis.STCExpandState) globalThis.STCExpandState.cancelled = true;
      },
    })
    .catch(() => {});
}

function saveFile(markdown, filename) {
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    URL.revokeObjectURL(url);
  };
  return browser.downloads
    .download({ url, filename, saveAs: false, conflictAction: "uniquify" })
    .then((id) => {
      const onChanged = (delta) => {
        if (delta.id !== id || !delta.state) return;
        if (delta.state.current === "complete" || delta.state.current === "interrupted") {
          browser.downloads.onChanged.removeListener(onChanged);
          revoke();
        }
      };
      browser.downloads.onChanged.addListener(onChanged);
      // Safety net in case the change event is missed.
      setTimeout(() => {
        browser.downloads.onChanged.removeListener(onChanged);
        revoke();
      }, 60000);
      return id;
    })
    .catch((e) => {
      revoke();
      throw e;
    });
}

async function copyText(markdown) {
  try {
    await navigator.clipboard.writeText(markdown);
    return true;
  } catch (_) {
    // Fallback: execCommand in the background document.
    try {
      const ta = document.createElement("textarea");
      ta.value = markdown;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (__) {
      return false;
    }
  }
}

async function deliver(tabId, capture) {
  const now = new Date();
  const markdown = STCMarkdown.buildDocument(capture, now.toISOString());
  const filename = STCMarkdown.makeFilename(capture.title || capture.site, now);
  const [saved, copied] = await Promise.allSettled([saveFile(markdown, filename), copyText(markdown)]);
  if (saved.status === "rejected") throw saved.reason;
  const clipOk = copied.status === "fulfilled" && copied.value;
  showBadge(tabId, true, clipOk ? "saved " + filename : "saved " + filename + " (clipboard copy failed)");
}

async function sendTab(tab, selectionText) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  try {
    await deliver(tabId, await extractFromTab(tabId, selectionText));
  } catch (e) {
    console.error("Send to Claude failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}
