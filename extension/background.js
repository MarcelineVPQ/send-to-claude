/*
 * background.js - runs only when the user clicks the toolbar button or the
 * "Send to Claude" menu item. Injects md.js + extract.js into that tab,
 * saves the Markdown to Downloads/claude-inbox/ and copies it to the
 * clipboard. No network requests, no telemetry.
 *
 * STCMarkdown (md.js) is loaded before this file (manifest background.scripts).
 */
/* global STCMarkdown */
"use strict";

const MENU_ID = "send-to-claude";
const BADGE_MS = 2000;
const DEFAULT_TITLE = "Send to Claude";

function createMenus() {
  browser.menus.removeAll().then(() => {
    browser.menus.create({
      id: MENU_ID,
      title: "Send to Claude",
      contexts: ["page", "selection"],
    });
  });
}

browser.runtime.onInstalled.addListener(createMenus);
browser.runtime.onStartup.addListener(createMenus);

browser.action.onClicked.addListener((tab) => {
  sendTab(tab, null);
});

browser.menus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID) sendTab(tab, info.selectionText || null);
});

const badgeTimers = new Map();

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

async function extractFromTab(tabId, selectionText) {
  await browser.scripting.executeScript({
    target: { tabId },
    files: ["md.js", "extract.js"],
  });
  const results = await browser.scripting.executeScript({
    target: { tabId },
    func: (selText) => globalThis.STCExtract.capture(document, { selectionText: selText }),
    args: [selectionText],
  });
  const res = results && results[0];
  if (!res) throw new Error("no result from page");
  if (res.error) throw new Error(String(res.error.message || res.error));
  if (!res.result) throw new Error("page returned nothing");
  return res.result;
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
    // Fallback for older builds: execCommand in the background document.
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

async function sendTab(tab, selectionText) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  try {
    const capture = await extractFromTab(tabId, selectionText);
    const now = new Date();
    const markdown = STCMarkdown.buildDocument(capture, now.toISOString());
    const filename = STCMarkdown.makeFilename(capture.title || capture.site, now);
    const [saved, copied] = await Promise.allSettled([saveFile(markdown, filename), copyText(markdown)]);
    if (saved.status === "rejected") throw saved.reason;
    const clipOk = copied.status === "fulfilled" && copied.value;
    showBadge(tabId, true, clipOk ? "saved " + filename : "saved " + filename + " (clipboard copy failed)");
  } catch (e) {
    console.error("Send to Claude failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}
