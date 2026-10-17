/*
 * background.js - runs only when the user clicks the toolbar button, a menu
 * item or a keyboard shortcut. Injects md.js + extract.js (+ expand.js) into
 * that tab, saves the Markdown and copies it to the clipboard. Screenshots
 * come from tabs.captureVisibleTab / captureTab and are saved as PNGs next to
 * a small Markdown companion.
 *
 * Files go through the native helper into ~/claude-inbox/ when it is
 * installed, else through Firefox downloads into Downloads/claude-inbox/
 * (see native.js). No network requests, no telemetry.
 *
 * STCMarkdown (md.js), STCCapture (capture.js) and STCNative (native.js) are
 * loaded before this file (manifest background.scripts).
 */
/* global STCMarkdown, STCCapture, STCNative */
"use strict";

// Every front matter gets stc_version (the extension's version).
STCMarkdown.setVersion(browser.runtime.getManifest().version);

const MENU_SEND = "send-to-claude";
const MENU_EXPAND = "expand-and-send";
const MENU_SHOT_VISIBLE = "shot-visible";
const MENU_SHOT_FULL = "shot-full";
const MENU_PAGE_SHOT = "page-and-shot";
const MENU_PICK = "pick-area";
const MENU_SNAPSHOT = "snapshot";
const MENU_SETTINGS = "settings";
const MENU_NOTE = "send-with-note";
const MENU_LINK = "send-linked-file";
const MENU_SCROLL = "scroll-and-send";
const BADGE_MS = 2000;
const DEFAULT_TITLE = "C Send";

// Tabs with an "expand all" run in progress. A second click cancels it.
const running = new Set();

// Page context menu items; the ones marked `action` also appear when you
// right-click the toolbar button. Firefox shows at most 6 top-level items
// there (menus.ACTION_MENU_TOP_LEVEL_LIMIT), so the screenshots share a
// "Screenshot" submenu: Send with note, Expand, Scroll, Pick, Screenshot,
// Single file = 6.
const MENU_SHOTS = "screenshots";
const MENU_ITEMS = [
  { id: MENU_SEND, title: "C Send", contexts: ["page", "selection"] },
  { id: MENU_NOTE, title: "Send with note…", contexts: ["page", "selection"], action: true },
  { id: MENU_EXPAND, title: "Expand all, then send", contexts: ["page"], action: true },
  { id: MENU_SCROLL, title: "Scroll to load, then send", contexts: ["page"], action: true },
  { id: MENU_PICK, title: "Pick an area to send", contexts: ["page", "selection"], action: true },
  { id: MENU_SHOTS, title: "Screenshot", contexts: ["page"], action: true },
  { id: MENU_SHOT_VISIBLE, title: "Send screenshot (visible)", parent: MENU_SHOTS },
  { id: MENU_SHOT_FULL, title: "Send screenshot (full page)", parent: MENU_SHOTS },
  { id: MENU_PAGE_SHOT, title: "Send page + screenshot", parent: MENU_SHOTS },
  { id: MENU_SNAPSHOT, title: "Save page as single file", contexts: ["page"], action: true },
  { id: MENU_LINK, title: "C Send: linked file", contexts: ["link"] },
  { id: MENU_SETTINGS, title: "Settings…", contexts: ["page"] },
];

function menuContexts(m) {
  if (m.parent) return menuContexts(MENU_ITEMS.find((p) => p.id === m.parent));
  return m.action ? m.contexts.concat("action") : m.contexts;
}

function createMenus() {
  browser.menus.removeAll().then(() => {
    for (const m of MENU_ITEMS) {
      const item = { id: m.id, title: m.title, contexts: menuContexts(m) };
      if (m.parent) item.parentId = m.parent;
      browser.menus.create(item);
    }
  });
}

browser.runtime.onInstalled.addListener(createMenus);
browser.runtime.onStartup.addListener(createMenus);

// Toolbar button and its shortcut (_execute_action).
browser.action.onClicked.addListener((tab) => {
  if (tab && running.has(tab.id)) cancelExpand(tab.id);
  else sendOneOrMany(tab, null);
});

// One table for menu items and keyboard commands (same ids).
const ACTIONS = {
  [MENU_NOTE]: (tab) => startNoteBox(tab),
  [MENU_EXPAND]: (tab) => expandAndSend(tab),
  [MENU_SCROLL]: (tab) => scrollAndSend(tab),
  [MENU_SHOT_VISIBLE]: (tab) => sendScreenshot(tab, "visible"),
  [MENU_SHOT_FULL]: (tab) => sendScreenshot(tab, "full-page"),
  [MENU_PAGE_SHOT]: (tab) => sendPageAndScreenshot(tab),
  [MENU_PICK]: (tab) => startPicker(tab),
  [MENU_SNAPSHOT]: (tab) => sendSnapshot(tab),
  [MENU_SETTINGS]: () => browser.runtime.openOptionsPage(),
  [MENU_LINK]: (tab, info) => sendLinkedFile(tab, info),
};

browser.menus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (running.has(tab.id)) return cancelExpand(tab.id);
  if (info.menuItemId === MENU_SEND) sendOneOrMany(tab, info.selectionText || null);
  else if (ACTIONS[info.menuItemId]) ACTIONS[info.menuItemId](tab, info);
});

browser.commands.onCommand.addListener(async (name, tab) => {
  if (!ACTIONS[name]) return;
  if (!tab) [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  if (running.has(tab.id)) cancelExpand(tab.id);
  else ACTIONS[name](tab);
});

// Progress from the page during an expand run (also keeps this page awake).
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "stc-progress" || !sender.tab) return;
  const tabId = sender.tab.id;
  if (!running.has(tabId)) return;
  browser.action.setBadgeText({ text: msg.round ? String(msg.round) : "…", tabId }).catch(() => {});
  const what = msg.label || "expanding: round " + msg.round + ", " + msg.clicks + " clicks";
  browser.action.setTitle({ title: DEFAULT_TITLE + " - " + what + " (click or Esc to stop)", tabId }).catch(() => {});
});

const badgeTimers = new Map();

// Settings kept in storage.local (never synced). See options/options.js.
const EXPAND_SPEED_KEY = "expandSpeed";
const DISCORD_MAX_KEY = "discordMaxMessages";

async function getSetting(key, fallback) {
  try {
    const v = (await browser.storage.local.get(key))[key];
    return v === undefined ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function setBusyBadge(tabId, status) {
  clearTimeout(badgeTimers.get(tabId));
  browser.action.setBadgeBackgroundColor({ color: "#1565c0", tabId }).catch(() => {});
  browser.action.setBadgeText({ text: "…", tabId }).catch(() => {});
  browser.action
    .setTitle({ title: DEFAULT_TITLE + " - " + (status || "expanding (click or Esc to stop)"), tabId })
    .catch(() => {});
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

/**
 * Keep this (non-persistent) background page awake during a long wait: a
 * small heartbeat in the tab sends a message every 5 s, like the expand
 * loop does. Returns a function that stops it. Best effort.
 */
async function keepAlive(tabId) {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        clearInterval(globalThis.STCKeepAlive);
        globalThis.STCKeepAlive = setInterval(() => browser.runtime.sendMessage({ type: "stc-alive" }).catch(() => {}), 5000);
      },
    });
  } catch (_) {
    return () => {};
  }
  return () =>
    browser.scripting
      .executeScript({ target: { tabId }, func: () => clearInterval(globalThis.STCKeepAlive) })
      .catch(() => {});
}

function resultOf(results) {
  const res = results && results[0];
  if (!res) throw new Error("no result from page");
  if (res.error) throw new Error(String(res.error.message || res.error));
  if (!res.result) throw new Error("page returned nothing");
  return res.result;
}

// Runs in the page: site preparation (YouTube transcript panel) unless text
// is selected, then the capture.
async function pageCapture(selText) {
  const sel = document.getSelection();
  const hasSelection = !!selText || !!(sel && !sel.isCollapsed && sel.toString().trim());
  let prep = {};
  if (!hasSelection) {
    try {
      prep = await globalThis.STCSites.prepare(document);
    } catch (_) {
      prep = {};
    }
  }
  return globalThis.STCExtract.capture(document, { selectionText: selText, transcript: prep.transcript });
}

async function extractFromTab(tabId, selectionText) {
  await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js"] });
  return resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageCapture, args: [selectionText] }));
}

// Runs in the page: expand, then capture. Only clicks the page's own controls.
// On Discord: scrolls the message list up to load older history instead.
async function pageExpandAndCapture(speed, discordMax) {
  const state = (globalThis.STCExpandState = { cancelled: false });
  let last = { round: 0, clicks: 0 };
  const ping = () => browser.runtime.sendMessage({ type: "stc-progress", ...last }).catch(() => {});
  const heartbeat = setInterval(ping, 5000);
  const D = globalThis.STCDiscord;
  if (D && D.isDiscordPage(document)) {
    let hist;
    try {
      hist = await D.collectHistory(document, {
        maxMessages: discordMax,
        isCancelled: () => state.cancelled,
        onProgress: (round, seen) => {
          last = { round, clicks: 0, label: "loading Discord history: " + seen + " of " + discordMax + " messages" };
          ping();
        },
      });
    } finally {
      clearInterval(heartbeat);
      globalThis.STCExpandState = null;
    }
    const supported = hist && hist.stopped !== "not-supported";
    return globalThis.STCExtract.capture(document, { useSelection: false, discord: supported ? hist : null });
  }
  let stats;
  try {
    stats = await globalThis.STCExpand.expandAll(document, Object.assign(globalThis.STCExpand.speedOptions(speed), {
      isCancelled: () => state.cancelled,
      onProgress: (round, clicks) => {
        last = { round, clicks };
        ping();
      },
    }));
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

async function expandAndSend(tab, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  running.add(tabId);
  setBusyBadge(tabId);
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js", "expand.js"] });
    const speed = await getSetting(EXPAND_SPEED_KEY, "fast");
    const discordMax = Math.min(2000, Math.max(20, Math.round(Number(await getSetting(DISCORD_MAX_KEY, 200)) || 200)));
    const capture = resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageExpandAndCapture, args: [speed, discordMax] }));
    running.delete(tabId);
    await deliver(tabId, capture, { note: o.note });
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

// Saves a string (as Markdown) or a Blob through Firefox downloads.
// Resolves with the download id.
const TEXT_TYPES = { md: "text/markdown;charset=utf-8", html: "text/html;charset=utf-8" };

function downloadFile(content, filename) {
  const ext = String(filename).split(".").pop().toLowerCase();
  const blob = content instanceof Blob ? content : new Blob([content], { type: TEXT_TYPES[ext] || "text/plain;charset=utf-8" });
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

// The name Firefox actually used (conflictAction "uniquify" may add "(1)").
async function savedName(id, requested) {
  try {
    const [item] = await browser.downloads.search({ id });
    if (item && item.filename) return STCCapture.basename(item.filename);
  } catch (_) {
    /* fall back to the requested name */
  }
  return STCCapture.basename(requested);
}

/**
 * A saver for one capture: the helper first, Firefox downloads as the
 * fallback. All files of a capture share one sink so they land together.
 */
function newSink() {
  return STCNative.createSink({
    sendNative: (host, msg) => browser.runtime.sendNativeMessage(host, msg),
    download: async (content, filename) => {
      const id = await downloadFile(content, filename);
      return savedName(id, filename).catch(() => STCCapture.basename(filename));
    },
  });
}

/** "2026-10-15-1200-page" from "claude-inbox/2026-10-15-1200-page". */
function groupOf(stem) {
  return STCCapture.basename(stem);
}

/**
 * Save a Markdown capture (and copy it). opts.now / opts.stem keep the name
 * in step with screenshots saved alongside; opts.images links them;
 * opts.sink is the capture's saver; opts.quiet skips the badge.
 */
async function deliver(tabId, capture, opts) {
  const o = opts || {};
  const now = o.now || new Date();
  const sink = o.sink || newSink();
  const stem = o.stem || STCMarkdown.makeStem(capture.title || capture.site, now);
  const filename = stem + ".md";
  if (o.images && o.images.length) {
    capture = Object.assign({}, capture, {
      meta: Object.assign({}, capture.meta, { screenshots: o.images }),
      markdown: (capture.markdown || "") + STCCapture.screenshotFooter(o.images),
    });
  }
  const build = (via) => STCMarkdown.buildDocument(capture, now.toISOString(), { savedVia: via, note: o.note });
  const [saved, copied] = await Promise.allSettled([
    sink.save(filename, build, "markdown", groupOf(stem)),
    o.noClipboard ? Promise.resolve(true) : copyText(build(sink.via)),
  ]);
  if (saved.status === "rejected") throw saved.reason;
  const clipOk = copied.status === "fulfilled" && copied.value;
  const extra = o.images && o.images.length ? " + " + o.images.length + " screenshot" + (o.images.length > 1 ? "s" : "") : "";
  if (!o.quiet) {
    showBadge(tabId, true, "saved " + saved.value.name + extra + " " + sink.describe() + (clipOk ? "" : " (clipboard copy failed)"));
  }
  return { filename, name: saved.value.name, via: saved.value.via };
}

async function sendTab(tab, selectionText, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  try {
    await deliver(tabId, o.capture || (await extractFromTab(tabId, selectionText)), { note: o.note });
  } catch (e) {
    console.error("Send to Claude failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}

/* ---------- screenshots ---------- */

function pageInfoOf(tab) {
  let site = "";
  try {
    site = new URL(tab.url || "").hostname;
  } catch (_) {
    /* about: pages */
  }
  return { url: tab.url || "", title: STCMarkdown.cleanTitle(tab.title, site), site };
}

async function measureTab(tabId) {
  await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "capture.js"] });
  return resultOf(
    await browser.scripting.executeScript({ target: { tabId }, func: () => globalThis.STCCapture.measurePage(window) })
  );
}

/** The visible viewport, at the screen's own pixel ratio. */
async function grabVisible(tab) {
  const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  let m = null;
  try {
    m = await measureTab(tab.id);
  } catch (_) {
    /* pages scripts cannot run on (about:, Reader View): metrics are optional */
  }
  const view = m && { x: m.scrollX, y: m.scrollY, width: m.viewportWidth, height: m.viewportHeight };
  return {
    mode: "visible",
    dataUrls: [dataUrl],
    tiles: view ? [view] : [],
    page: m && { width: m.width, height: m.height },
    captured: view,
    scale: m ? m.dpr : null,
    truncated: false,
  };
}

/** A page-space rect, in tiles (see STCCapture.planCapture). */
async function grabArea(tabId, area, mode, metrics) {
  const plan = STCCapture.planCapture(area, { dpr: metrics.dpr });
  if (!plan.tiles.length) throw new Error("nothing to capture (empty area)");
  const dataUrls = [];
  for (const rect of plan.tiles) {
    dataUrls.push(await browser.tabs.captureTab(tabId, { format: "png", rect, scale: plan.scale }));
  }
  return {
    mode,
    dataUrls,
    tiles: plan.tiles,
    page: { width: metrics.width, height: metrics.height },
    captured: plan.captured,
    requested: plan.requested,
    scale: plan.scale,
    truncated: plan.truncated,
  };
}

async function grabFullPage(tab) {
  const m = await measureTab(tab.id);
  return grabArea(tab.id, { x: 0, y: 0, width: m.width, height: m.height }, "full-page", m);
}

/** Save the PNGs; returns the names actually used. */
async function savePngs(stem, shot, sink) {
  const files = STCCapture.shotFilenames(stem, shot.dataUrls.length);
  const names = [];
  for (let i = 0; i < files.length; i++) {
    const blob = new Blob([STCCapture.dataUrlToBytes(shot.dataUrls[i])], { type: "image/png" });
    shot.dataUrls[i] = null; // let the memory go
    names.push((await sink.save(files[i], blob, "screenshot", groupOf(stem))).name);
  }
  return names;
}

async function saveShotCompanion(info, stem, shot, names, now, extra, sink) {
  const build = (via) => STCCapture.buildShotDocument(
    Object.assign(
      {
        url: info.url,
        title: info.title,
        site: info.site,
        capturedAt: now.toISOString(),
        mode: shot.mode,
        images: names,
        tiles: shot.tiles,
        scale: shot.scale,
        page: shot.page,
        captured: shot.captured,
        requested: shot.requested,
        truncated: shot.truncated,
        savedVia: via,
        note: extra && extra.note,
      },
      extra
    )
  );
  const filename = STCCapture.companionFilename(stem);
  return (await sink.save(filename, build, "screenshot", groupOf(stem))).name;
}

function shotSummary(names, shot) {
  return names.length + " PNG" + (names.length > 1 ? "s" : "") + (shot.truncated ? " (truncated)" : "");
}

async function sendScreenshot(tab, mode, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  try {
    if (mode === "full-page") setBusyBadge(tabId, "capturing full page");
    let shot;
    let note = o.note;
    if (mode === "full-page") {
      try {
        shot = await grabFullPage(tab);
      } catch (e) {
        // Firefox blocks extension scripts on about:, moz-extension: and AMO
        // pages, so the page can't be measured: take the visible area instead.
        console.warn("Send to Claude: full page not possible here, visible area instead:", e);
        shot = await grabVisible(tab);
        const fb = "Full page not possible on this page (Firefox blocks extension scripts here); visible area only.";
        note = note ? note + "\n\n" + fb : fb;
      }
    } else {
      shot = await grabVisible(tab);
    }
    const info = pageInfoOf(tab);
    const now = new Date();
    const stem = STCMarkdown.makeStem(info.title || info.site, now);
    const sink = newSink();
    const names = await savePngs(stem, shot, sink);
    const md = await saveShotCompanion(info, stem, shot, names, now, { note }, sink);
    showBadge(tabId, true, "saved " + md + " + " + shotSummary(names, shot) + " " + sink.describe());
  } catch (e) {
    console.error("Send to Claude (screenshot) failed:", e);
    showBadge(tabId, false, "screenshot failed: " + ((e && e.message) || e));
  }
}

/** The normal Markdown capture plus a visible screenshot, linked both ways. */
async function sendPageAndScreenshot(tab) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  try {
    const shot = await grabVisible(tab);
    const capture = await extractFromTab(tabId, null);
    const now = new Date();
    const stem = STCMarkdown.makeStem(capture.title || capture.site, now);
    const sink = newSink();
    const names = await savePngs(stem, shot, sink);
    await deliver(tabId, capture, { now, stem, images: names, sink });
  } catch (e) {
    console.error("Send to Claude (page + screenshot) failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}

/* ---------- picker ("Pick an area to send") ---------- */

const PICKER_KEY = "pickerLastAction";

function clearBadge(tabId) {
  clearTimeout(badgeTimers.get(tabId));
  browser.action.setBadgeText({ text: "", tabId }).catch(() => {});
  browser.action.setTitle({ title: DEFAULT_TITLE, tabId }).catch(() => {});
}

// Runs in the page. Starts the overlay (or cancels a running one) and
// returns at once; the choice comes back later as an "stc-picked" message.
function pageStartPicker(lastAction, note) {
  if (globalThis.STCPickerActive) {
    globalThis.STCPickerActive.cancel();
    return "cancelled";
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  globalThis.STCPicker.start(document, {
    lastAction,
    onDone: async (action, el) => {
      const send = (msg) => browser.runtime.sendMessage(Object.assign({ type: "stc-picked" }, msg)).catch(() => {});
      if (action === "cancel" || !el) return send({ action: "cancel" });
      try {
        const r = el.getBoundingClientRect();
        const element = globalThis.STCPicker.describeElement(el, r);
        const msg = { action, element, note };
        const doc = document;
        msg.page = { url: doc.URL, title: globalThis.STCMarkdown.cleanTitle(doc.title, location.hostname), site: location.hostname };
        if (action !== "shot") msg.capture = globalThis.STCExtract.captureElement(doc, el, { element });
        if (action !== "text") {
          const metrics = globalThis.STCCapture.measurePage(window);
          msg.metrics = metrics;
          msg.rect = globalThis.STCCapture.elementPageRect(r, { x: metrics.scrollX, y: metrics.scrollY }, metrics);
          // Let the browser paint the page without the overlay first.
          await nextFrame();
          await nextFrame();
        }
        send(msg);
      } catch (e) {
        send({ action: "error", error: String((e && e.message) || e) });
      }
    },
  });
  return "started";
}

async function startPicker(tab, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  try {
    let last = "text";
    try {
      last = (await browser.storage.local.get(PICKER_KEY))[PICKER_KEY] || "text";
    } catch (_) {
      /* storage unavailable: use the default */
    }
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js", "capture.js", "picker.js"] });
    const state = resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageStartPicker, args: [last, o.note || ""] }));
    if (state === "started") setBusyBadge(tabId, "pick an area (Esc to cancel)");
    else clearBadge(tabId);
  } catch (e) {
    console.error("Send to Claude (picker) failed:", e);
    showBadge(tabId, false, "picker failed: " + ((e && e.message) || e));
  }
}

async function handlePicked(tab, msg) {
  const tabId = tab.id;
  // The note (from "Send with note…") travels through the page, so it
  // survives the background page being suspended while you pick.
  const note = msg.note || "";
  if (msg.action === "cancel") return clearBadge(tabId);
  if (msg.action === "error") throw new Error(msg.error);
  if (!["text", "shot", "both"].includes(msg.action)) return;
  browser.storage.local.set({ [PICKER_KEY]: msg.action }).catch(() => {});

  const info = msg.page || pageInfoOf(tab);
  const now = new Date();
  const stem = STCMarkdown.makeStem(info.title || info.site, now);
  if (msg.action === "text") {
    await deliver(tabId, msg.capture, { now, stem, note });
    return;
  }
  if (!msg.rect) throw new Error("the picked element has no visible area");
  setBusyBadge(tabId, "capturing the picked area");
  const shot = await grabArea(tabId, msg.rect, "picker", msg.metrics);
  const sink = newSink();
  const names = await savePngs(stem, shot, sink);
  if (msg.action === "both") {
    await deliver(tabId, msg.capture, { now, stem, images: names, sink, note });
  } else {
    const md = await saveShotCompanion(info, stem, shot, names, now, { element: msg.element, note }, sink);
    showBadge(tabId, true, "saved " + md + " + " + shotSummary(names, shot) + " " + sink.describe());
  }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "stc-picked" || !sender.tab) return;
  const tab = sender.tab;
  handlePicked(tab, msg).catch((e) => {
    console.error("Send to Claude (picked area) failed:", e);
    showBadge(tab.id, false, "failed: " + ((e && e.message) || e));
  });
});

/* ---------- single-file snapshot ---------- */

const SNAPSHOT_MAX_KEY = "snapshotMaxMb";

// Runs in the page: the snapshot plus the readable text for the companion.
function pageSnapshot(maxBytes) {
  const result = globalThis.STCSnapshot.snapshot(document, { maxBytes });
  let cap = null;
  try {
    cap = globalThis.STCExtract.capture(document, { useSelection: false });
  } catch (_) {
    /* the text is a bonus; the snapshot stands on its own */
  }
  return { result, cap };
}

async function sendSnapshot(tab, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  try {
    setBusyBadge(tabId, "saving the page as a single file");
    const maxMb = Number(await getSetting(SNAPSHOT_MAX_KEY, 50)) || 50;
    const maxBytes = maxMb * 1024 * 1024;
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js", "snapshot.js"] });
    const { result, cap } = resultOf(
      await browser.scripting.executeScript({ target: { tabId }, func: pageSnapshot, args: [maxBytes] })
    );
    const info = pageInfoOf(tab);
    const now = new Date();
    const stem = STCMarkdown.makeStem((cap && cap.title) || info.title || info.site, now);
    const files = STCSnapshot.snapshotFilenames(stem);
    const sink = newSink();
    let htmlName = null;
    if (result.html) {
      htmlName = (await sink.save(files.html, result.html, "snapshot", groupOf(stem))).name;
      result.html = null;
    }
    const build = (via) =>
      STCSnapshot.buildSnapshotDocument({
        url: info.url,
        title: (cap && cap.title) || info.title,
        site: info.site,
        capturedAt: now.toISOString(),
        file: htmlName,
        result,
        markdown: cap && cap.markdown,
        extractor: cap && cap.extractor,
        savedVia: via,
        note: o.note,
        maxBytes,
      });
    const md = (await sink.save(files.md, build, "snapshot", groupOf(stem))).name;
    const size = STCNative.formatBytes(result.bytes);
    if (result.tooLarge) showBadge(tabId, false, "page too large for one file (" + size + "); saved " + md + " only");
    else showBadge(tabId, true, "saved " + htmlName + " (" + size + ") + " + md + " " + sink.describe());
  } catch (e) {
    console.error("Send to Claude (snapshot) failed:", e);
    showBadge(tabId, false, "snapshot failed: " + ((e && e.message) || e));
  }
}

/* ---------- "Send with note…" ---------- */

const NOTE_KIND_KEY = "noteLastKind";

// Runs in the page: show the note box (or close an open one).
function pageStartNoteBox(lastKind) {
  if (globalThis.STCNoteBoxActive) {
    globalThis.STCNoteBoxActive.cancel();
    return "cancelled";
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  globalThis.STCNoteBox.start(document, {
    lastKind,
    isReddit: /(^|\.)reddit\.com$/i.test(location.hostname),
    readSelection: () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return null;
      return globalThis.STCExtract.capture(document, {});
    },
    onDone: async (kind, note, selection) => {
      // Let the page repaint without the box before any screenshot.
      await nextFrame();
      await nextFrame();
      browser.runtime.sendMessage({ type: "stc-note", kind, note, selection }).catch(() => {});
    },
  });
  return "started";
}

async function startNoteBox(tab) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  try {
    const last = await getSetting(NOTE_KIND_KEY, "page");
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js", "notebox.js"] });
    const state = resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageStartNoteBox, args: [last] }));
    if (state === "started") setBusyBadge(tabId, "write a note (Esc to cancel)");
    else clearBadge(tabId);
  } catch (e) {
    console.error("Send to Claude (note) failed:", e);
    showBadge(tabId, false, "note box failed: " + ((e && e.message) || e));
  }
}

// What each kind in the note box runs, with the note.
const NOTE_ACTIONS = {
  page: (tab, note, selection) => sendTab(tab, null, { note, capture: selection || null }),
  "shot-visible": (tab, note) => sendScreenshot(tab, "visible", { note }),
  "shot-full": (tab, note) => sendScreenshot(tab, "full-page", { note }),
  snapshot: (tab, note) => sendSnapshot(tab, { note }),
  pick: (tab, note) => startPicker(tab, { note }),
  expand: (tab, note) => expandAndSend(tab, { note }),
  scroll: (tab, note) => scrollAndSend(tab, { note }),
};

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "stc-note" || !sender.tab) return;
  const tab = sender.tab;
  if (msg.kind === "cancel" || !NOTE_ACTIONS[msg.kind]) return clearBadge(tab.id);
  browser.storage.local.set({ [NOTE_KIND_KEY]: msg.kind }).catch(() => {});
  clearBadge(tab.id);
  NOTE_ACTIONS[msg.kind](tab, msg.note, msg.selection);
});

/* ---------- several highlighted tabs ---------- */

const ALL_SITES = { origins: ["<all_urls>"] };

/**
 * The plain "Send": the current tab, or every highlighted tab when several
 * are highlighted (Ctrl/Shift-click) and the clicked tab is one of them.
 */
async function sendOneOrMany(tab, selectionText) {
  if (!tab || tab.id === undefined) return;
  let tabs = [];
  if (!selectionText) {
    try {
      tabs = await browser.tabs.query({ highlighted: true, windowId: tab.windowId });
    } catch (_) {
      tabs = [];
    }
  }
  if (tabs.length < 2 || !tabs.some((t) => t.id === tab.id)) return sendTab(tab, selectionText);
  // activeTab covers only the active tab; reading the others needs the
  // optional "all sites" permission, granted in Settings.
  let allowed = false;
  try {
    allowed = await browser.permissions.contains(ALL_SITES);
  } catch (_) {
    allowed = false;
  }
  if (!allowed) {
    showBadge(tab.id, false, tabs.length + " tabs highlighted: allow \"Send several tabs\" in Settings first (opened)");
    browser.runtime.openOptionsPage().catch(() => {});
    return;
  }
  return sendTabs(tab, tabs);
}

async function sendTabs(activeTab, tabs) {
  const tabId = activeTab.id;
  const stopKeepAlive = await keepAlive(tabId);
  try {
    await sendTabsInner(activeTab, tabs);
  } finally {
    stopKeepAlive();
  }
}

async function sendTabsInner(activeTab, tabs) {
  const tabId = activeTab.id;
  const now = new Date();
  const sink = newSink();
  const items = [];
  tabs.sort((a, b) => a.index - b.index);
  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i];
    setBusyBadge(tabId, "sending tab " + (i + 1) + " of " + tabs.length);
    browser.action.setBadgeText({ text: i + 1 + "/" + tabs.length, tabId }).catch(() => {});
    const item = { title: STCMarkdown.cleanTitle(t.title, hostOf(t.url)), url: t.url || "" };
    try {
      if (t.discarded) throw new Error("tab not loaded (discarded); open it once and try again");
      const capture = await extractFromTab(t.id, null);
      const stem = STCMarkdown.makeStem(capture.title || capture.site, now);
      const r = await deliver(t.id, capture, { now, stem, sink, quiet: true, noClipboard: true });
      item.file = r.name;
      item.title = capture.title || item.title;
    } catch (e) {
      item.error = String((e && e.message) || e);
    }
    items.push(item);
  }
  const stem = STCMarkdown.makeStem(tabs.length + " tabs", now);
  const build = (via) => STCCapture.buildTabsIndex({ capturedAt: now.toISOString(), savedVia: via, items });
  try {
    const index = await sink.save(stem + ".md", build, "markdown", groupOf(stem));
    copyText(build(sink.via)).catch(() => {});
    const failed = items.filter((x) => !x.file).length;
    const msg = "saved " + (items.length - failed) + " of " + items.length + " tabs + " + index.name + " " + sink.describe();
    showBadge(tabId, failed === 0, failed ? msg + "; " + failed + " failed (see the index)" : msg);
  } catch (e) {
    console.error("Send to Claude (tabs) failed:", e);
    showBadge(tabId, false, "tabs index failed: " + ((e && e.message) || e));
  }
}

function hostOf(url) {
  try {
    return new URL(url || "").hostname;
  } catch (_) {
    return "";
  }
}

/* ---------- "C Send: linked file" ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for a download to finish; cancel it once it is over the cap.
 * Resolves with the finished DownloadItem.
 */
async function waitForDownload(id, cap, onProgress) {
  const started = Date.now();
  for (;;) {
    const [item] = await browser.downloads.search({ id });
    if (!item) throw new Error("the download disappeared");
    if (STCCapture.overCap(item, cap)) {
      await browser.downloads.cancel(id).catch(() => {});
      await browser.downloads.removeFile(id).catch(() => {});
      await browser.downloads.erase({ id }).catch(() => {});
      throw new Error("the file is over " + Math.round(cap / 1048576) + " MB; not saved");
    }
    if (item.state === "complete") return item;
    if (item.state === "interrupted") throw new Error("download failed: " + (item.error || "interrupted"));
    if (Date.now() - started > 10 * 60 * 1000) {
      await browser.downloads.cancel(id).catch(() => {});
      throw new Error("download took over 10 minutes; cancelled");
    }
    if (onProgress) onProgress(item);
    await sleep(300);
  }
}

/**
 * Firefox downloads the link (with your cookies, like clicking it) into
 * Downloads/claude-inbox/; the helper then moves it into ~/claude-inbox/.
 * The extension itself never fetches anything.
 */
async function sendLinkedFile(tab, info, opts) {
  const o = opts || {};
  const url = info && info.linkUrl;
  if (!tab || !url) return;
  const tabId = tab.id;
  let stopKeepAlive = () => {};
  try {
    if (!/^(https?|ftp):/i.test(url)) throw new Error("only http(s) links can be downloaded");
    setBusyBadge(tabId, "downloading the linked file");
    stopKeepAlive = await keepAlive(tabId);
    const now = new Date();
    const guess = STCCapture.linkedFileName(url);
    const stem = STCMarkdown.makeStem(guess.base, now);
    const staged = STCCapture.linkedFilename(stem, guess.ext);
    const dl = { url, filename: staged, saveAs: false, conflictAction: "uniquify" };
    if (tab.incognito) dl.incognito = true;
    const id = await browser.downloads.download(dl);
    const item = await waitForDownload(id, STCCapture.LINK_MAX_BYTES, (it) => {
      const pct = it.totalBytes > 0 ? Math.floor((100 * it.bytesReceived) / it.totalBytes) + "%" : "…";
      browser.action.setBadgeText({ text: pct, tabId }).catch(() => {});
    });
    // An extension the URL did not show (".../download?id=3"): from the MIME type.
    const ext = guess.ext || STCCapture.linkedFileName(url, item.mime).ext;
    const target = STCCapture.linkedFilename(stem, ext);
    const sink = newSink();
    const moved = await sink.importFile(item.filename, target, "file", groupOf(stem));
    if (moved.via === "helper") browser.downloads.erase({ id }).catch(() => {});
    const page = pageInfoOf(tab);
    const build = (via) =>
      STCCapture.buildFileDocument({
        url,
        linkText: ((info.linkText || "").replace(/\s+/g, " ").trim() || guess.base),
        pageUrl: page.url,
        pageTitle: page.title,
        site: hostOf(url),
        capturedAt: now.toISOString(),
        file: moved.name,
        bytes: item.fileSize || item.bytesReceived || moved.bytes || null,
        mime: item.mime || null,
        savedVia: via,
        note: o.note,
      });
    const md = (await sink.save(stem + "-file.md", build, "file", groupOf(stem))).name;
    showBadge(tabId, true, "saved " + moved.name + " + " + md + " " + sink.describe());
  } catch (e) {
    console.error("Send to Claude (linked file) failed:", e);
    showBadge(tabId, false, "linked file failed: " + ((e && e.message) || e));
  } finally {
    stopKeepAlive();
  }
}

/* ---------- "Scroll to load, then send" ---------- */

// Runs in the page: scroll until nothing new loads, capture, scroll back.
async function pageScrollAndCapture() {
  const state = (globalThis.STCExpandState = { cancelled: false });
  const se = document.scrollingElement || document.documentElement;
  let last = { round: 0, clicks: 0, label: "scrolling to load" };
  const ping = () => browser.runtime.sendMessage({ type: "stc-progress", ...last }).catch(() => {});
  const heartbeat = setInterval(ping, 5000);
  const target = globalThis.STCScroll.findScroller(document);
  const startTop = target ? target.el.scrollTop : se.scrollTop;
  let stats;
  try {
    stats = await globalThis.STCScroll.scrollToLoad(document, {
      isCancelled: () => state.cancelled,
      onProgress: (step) => {
        last = { round: step, clicks: 0, label: "scrolling to load: step " + step + " of at most 40" };
        ping();
      },
    });
  } finally {
    clearInterval(heartbeat);
    globalThis.STCExpandState = null;
  }
  const note = globalThis.STCScroll.describeStats(stats);
  const cap = globalThis.STCExtract.capture(document, { useSelection: false, note });
  cap.meta.scrolled = stats.steps + " steps" + (stats.target ? " in " + stats.target : "");
  if (stats.stopped !== "end") cap.meta.scroll_stopped = stats.stopped;
  if (target) target.el.scrollTop = startTop;
  return cap;
}

async function scrollAndSend(tab, opts) {
  if (!tab || tab.id === undefined) return;
  const tabId = tab.id;
  const o = opts || {};
  running.add(tabId);
  setBusyBadge(tabId, "scrolling to load (click or Esc to stop)");
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ["md.js", "discord.js", "sites.js", "extract.js", "expand.js", "scroll.js"] });
    const capture = resultOf(await browser.scripting.executeScript({ target: { tabId }, func: pageScrollAndCapture }));
    running.delete(tabId);
    await deliver(tabId, capture, { note: o.note });
  } catch (e) {
    running.delete(tabId);
    console.error("Send to Claude (scroll) failed:", e);
    showBadge(tabId, false, "failed: " + ((e && e.message) || e));
  }
}
