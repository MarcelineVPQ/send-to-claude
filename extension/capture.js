/*
 * capture.js - screenshot planning, file naming and the companion Markdown.
 *
 * Pure functions only: no browser APIs are called here, so the Node tests
 * (jsdom) can cover all the math. background.js does the actual capturing
 * (tabs.captureVisibleTab / tabs.captureTab) and saving.
 *
 * Runs in three places:
 *   - the background page, listed in manifest.json (global STCCapture)
 *   - the page, injected for measurePage() and the picker (global STCCapture)
 *   - Node tests (module.exports)
 *
 * Coordinates are CSS pixels in page (document) space unless said otherwise.
 */
(function (root) {
  "use strict";

  const MD =
    typeof module !== "undefined" && module.exports ? require("./md.js") : root.STCMarkdown;

  const LIMITS = {
    maxTileHeight: 4000, // CSS px per PNG
    maxTotalHeight: 30000, // CSS px for the whole capture; the rest is cut off
    maxWidth: 10000, // CSS px; wider pages are cut off on the right
    maxScale: 2, // never above 2x, even on high-DPI screens
    maxTilePixels: 16e6, // device pixels per PNG (keeps each file a few MB)
    maxTotalPixels: 40e6, // above this, drop to 1x
    maxCanvas: 16384, // device pixels, per side
  };

  function num(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  /**
   * Scale for captureTab: devicePixelRatio capped at maxScale; 1x (or less on
   * a zoomed-out page) when the whole area would be too many pixels, and
   * never wider than the canvas limit.
   */
  function chooseScale(width, height, dpr, opts) {
    const o = Object.assign({}, LIMITS, opts);
    let s = Math.min(Math.max(num(dpr, 1), 0.1), o.maxScale);
    if (width * height * s * s > o.maxTotalPixels) s = Math.min(s, 1);
    if (width * s > o.maxCanvas) s = o.maxCanvas / width;
    return Math.round(s * 100) / 100;
  }

  /**
   * Split an area into vertical tiles.
   * area: { x, y, width, height } in page CSS px.
   * -> { scale, tiles: [{x, y, width, height}], truncated, truncatedHeight,
   *      truncatedWidth, captured: {x, y, width, height}, requested }
   */
  function planCapture(area, opts) {
    const o = Object.assign({}, LIMITS, opts);
    const x = Math.max(0, Math.floor(num(area.x, 0)));
    const y = Math.max(0, Math.floor(num(area.y, 0)));
    const reqW = Math.max(0, Math.ceil(num(area.width, 0)));
    const reqH = Math.max(0, Math.ceil(num(area.height, 0)));
    const width = Math.min(reqW, o.maxWidth);
    const height = Math.min(reqH, o.maxTotalHeight);
    const truncatedHeight = reqH > height;
    const truncatedWidth = reqW > width;
    const requested = { x, y, width: reqW, height: reqH };
    if (!width || !height) {
      return { scale: 1, tiles: [], truncated: false, truncatedHeight: false, truncatedWidth: false, captured: { x, y, width: 0, height: 0 }, requested };
    }
    const scale = chooseScale(width, height, o.dpr, o);
    const byPixels = Math.floor(o.maxTilePixels / (width * scale * scale));
    const tileH = Math.max(1, Math.min(o.maxTileHeight, byPixels, Math.floor(o.maxCanvas / scale)));
    const tiles = [];
    for (let top = y; top < y + height; top += tileH) {
      tiles.push({ x, y: top, width, height: Math.min(tileH, y + height - top) });
    }
    return {
      scale,
      tiles,
      truncated: truncatedHeight || truncatedWidth,
      truncatedHeight,
      truncatedWidth,
      captured: { x, y, width, height },
      requested,
    };
  }

  /**
   * An element's viewport rect (getBoundingClientRect) -> page rect, with the
   * window scroll offsets added, rounded outwards and clipped to the document.
   * Returns null when nothing is left.
   */
  function elementPageRect(clientRect, scroll, docSize) {
    const sx = num(scroll && scroll.x, 0);
    const sy = num(scroll && scroll.y, 0);
    const left = num(clientRect.left, num(clientRect.x, 0)) + sx;
    const top = num(clientRect.top, num(clientRect.y, 0)) + sy;
    const right = left + num(clientRect.width, 0);
    const bottom = top + num(clientRect.height, 0);
    const maxW = docSize ? num(docSize.width, Infinity) : Infinity;
    const maxH = docSize ? num(docSize.height, Infinity) : Infinity;
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const x1 = Math.min(maxW, Math.ceil(right));
    const y1 = Math.min(maxH, Math.ceil(bottom));
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  /** Page metrics, run inside the page (also works on a jsdom window). */
  function measurePage(win) {
    const doc = win.document;
    const de = doc.documentElement;
    const body = doc.body;
    const w = (el, k) => (el ? num(el[k], 0) : 0);
    return {
      width: Math.max(w(de, "scrollWidth"), w(body, "scrollWidth"), w(de, "clientWidth")),
      height: Math.max(w(de, "scrollHeight"), w(body, "scrollHeight"), w(de, "clientHeight")),
      viewportWidth: num(win.innerWidth, 0),
      viewportHeight: num(win.innerHeight, 0),
      scrollX: num(win.scrollX, 0),
      scrollY: num(win.scrollY, 0),
      dpr: num(win.devicePixelRatio, 1) || 1,
    };
  }

  /* ---------- file names ---------- */

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /** stem + "-shot.png", or "-shot-01.png", "-shot-02.png", ... for tiles. */
  function shotFilenames(stem, count) {
    if (count <= 1) return [stem + "-shot.png"];
    return Array.from({ length: count }, (_, i) => stem + "-shot-" + pad2(i + 1) + ".png");
  }

  function companionFilename(stem) {
    return stem + "-shot.md";
  }

  function basename(path) {
    return String(path || "").split(/[\\/]/).pop();
  }

  /** Relative Markdown link target; parentheses and spaces are escaped. */
  function linkTarget(name) {
    return String(name).replace(/[()\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  }

  function size(w, h) {
    return Math.round(w) + "x" + Math.round(h);
  }

  const MODE_LABEL = {
    visible: "visible area",
    "full-page": "full page",
    picker: "picked area",
  };

  /**
   * The small Markdown file saved next to the PNGs.
   * info: { url, title, site, capturedAt, mode, images: [file names],
   *         tiles: [{x,y,width,height}], scale, page: {width,height},
   *         captured: {x,y,width,height}, requested, truncated, element,
   *         related }
   */
  function buildShotDocument(info) {
    const images = info.images || [];
    const tiles = info.tiles || [];
    const fields = {
      source: info.url,
      title: info.title,
      site: info.site,
      captured_at: info.capturedAt,
      note: MD.cleanNote(info.note) || null,
      kind: "screenshot",
      mode: info.mode,
      tiles: images.length,
      page_size: info.page ? size(info.page.width, info.page.height) : null,
      area: info.captured
        ? size(info.captured.width, info.captured.height) + " at " + Math.round(info.captured.x) + "," + Math.round(info.captured.y)
        : null,
      scale: info.scale,
      truncated: !!info.truncated,
      element: info.element || null,
      page: info.related || null,
      saved_via: info.savedVia || null,
      images,
    };
    const out = [MD.frontMatter(fields), ""];
    if (info.note) out.push(MD.noteBlock(info.note).trim(), "");
    const label = MODE_LABEL[info.mode] || "screenshot";
    if (info.title) out.push("# " + String(info.title).replace(/\s+/g, " ").trim(), "");
    out.push("Screenshot (" + label + ")" + (images.length > 1 ? ", " + images.length + " tiles from top to bottom" : "") + ".", "");
    images.forEach((name, i) => {
      const t = tiles[i];
      const where = t && images.length > 1 ? " (y " + Math.round(t.y) + "-" + Math.round(t.y + t.height) + ")" : "";
      const alt = images.length > 1 ? "tile " + (i + 1) + " of " + images.length + where : label;
      out.push("![" + alt + "](" + linkTarget(name) + ")", "");
    });
    if (info.truncated && info.requested && info.captured) {
      out.push(
        "*Truncated: captured " + size(info.captured.width, info.captured.height) +
          " of " + size(info.requested.width, info.requested.height) + " CSS px.*",
        ""
      );
    }
    return out.join("\n").replace(/\n+$/, "\n");
  }

  /** Line appended to a page capture that has screenshots alongside it. */
  function screenshotFooter(images) {
    if (!images || !images.length) return "";
    return (
      "\n\n---\n\n" +
      images.map((n, i) => "![screenshot" + (images.length > 1 ? " " + (i + 1) : "") + "](" + linkTarget(n) + ")").join("\n\n")
    );
  }

  /**
   * The index file for a multi-tab send.
   * info: { capturedAt, savedVia, note, items: [{ title, url, file, error }] }
   */
  function buildTabsIndex(info) {
    const items = info.items || [];
    const ok = items.filter((i) => i.file);
    const failed = items.filter((i) => !i.file);
    const fields = {
      title: ok.length + " tabs",
      captured_at: info.capturedAt,
      note: MD.cleanNote(info.note) || null,
      kind: "tabs",
      tabs: items.length,
      saved: ok.length,
      failed: failed.length || null,
      saved_via: info.savedVia || null,
      files: ok.map((i) => i.file),
    };
    const out = [MD.frontMatter(fields), ""];
    if (info.note) out.push(MD.noteBlock(info.note).trim(), "");
    out.push("# " + items.length + " tabs", "");
    items.forEach((i, n) => {
      const title = String(i.title || i.url || "untitled").replace(/\s+/g, " ").replace(/[[\]]/g, "").trim();
      if (i.file) out.push(n + 1 + ". [" + title + "](" + linkTarget(i.file) + ")" + (i.url ? "  \n   <" + i.url + ">" : ""));
      else out.push(n + 1 + ". " + title + " - not saved: " + (i.error || "unknown error") + (i.url ? "  \n   <" + i.url + ">" : ""));
    });
    return out.join("\n") + "\n";
  }

  /* ---------- linked files ("Send linked file to Claude") ---------- */

  const LINK_MAX_BYTES = 100 * 1024 * 1024;

  const MIME_EXT = {
    "application/pdf": "pdf",
    "application/zip": "zip",
    "application/json": "json",
    "text/plain": "txt",
    "text/csv": "csv",
    "text/markdown": "md",
    "text/html": "html",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "application/epub+zip": "epub",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  };

  /**
   * Name parts for a linked file from its URL (and the MIME type once the
   * download knows it): { base, ext }. ext is "" when unknown.
   */
  function linkedFileName(url, mime) {
    let last = "";
    try {
      const u = new URL(url);
      last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
    } catch (_) {
      last = "";
    }
    let base = last;
    let ext = "";
    const m = last.match(/^(.*)\.([A-Za-z0-9]{1,8})$/);
    if (m && m[1]) {
      base = m[1];
      ext = m[2].toLowerCase();
    }
    const fromMime = mime && MIME_EXT[String(mime).split(";")[0].trim().toLowerCase()];
    if (!ext && fromMime) ext = fromMime;
    return { base: base || "linked-file", ext };
  }

  /** The stem-based file name: "<stem>.<ext>" (or no extension). */
  function linkedFilename(stem, ext) {
    return stem + (ext ? "." + ext : "");
  }

  /** Is a download item over the cap (by announced size or bytes so far)? */
  function overCap(item, cap) {
    const c = cap || LINK_MAX_BYTES;
    return (Number(item.totalBytes) || 0) > c || (Number(item.bytesReceived) || 0) > c || (Number(item.fileSize) || 0) > c;
  }

  /**
   * Companion .md for a linked file.
   * info: { url, linkText, pageUrl, pageTitle, site, capturedAt, file,
   *         bytes, mime, savedVia, note }
   */
  function buildFileDocument(info) {
    const fields = {
      source: info.url,
      title: info.linkText || info.file,
      site: info.site,
      captured_at: info.capturedAt,
      note: MD.cleanNote(info.note) || null,
      kind: "file",
      file: info.file,
      bytes: info.bytes,
      mime: info.mime || null,
      linked_from: info.pageUrl || null,
      linked_from_title: info.pageTitle || null,
      saved_via: info.savedVia || null,
    };
    const out = [MD.frontMatter(fields), ""];
    if (info.note) out.push(MD.noteBlock(info.note).trim(), "");
    out.push("# " + String(info.linkText || info.file).replace(/\s+/g, " ").trim(), "");
    out.push("Linked file: [" + String(info.file).replace(/[[\]]/g, "") + "](" + linkTarget(info.file) + ")" + (info.bytes ? " (" + info.bytes + " bytes" + (info.mime ? ", " + info.mime : "") + ")" : ""), "");
    out.push("Downloaded by Firefox from <" + info.url + ">" + (info.pageUrl ? ", linked from <" + info.pageUrl + ">" : "") + ".", "");
    return out.join("\n");
  }

  /** "data:image/png;base64,..." -> Uint8Array (local decoding, no fetch). */
  function dataUrlToBytes(dataUrl) {
    const comma = String(dataUrl).indexOf(",");
    if (comma < 0 || !/;base64$/i.test(dataUrl.slice(0, comma))) throw new Error("not a base64 data URL");
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  const api = {
    LIMITS,
    chooseScale,
    planCapture,
    elementPageRect,
    measurePage,
    shotFilenames,
    companionFilename,
    basename,
    linkTarget,
    buildShotDocument,
    screenshotFooter,
    buildTabsIndex,
    LINK_MAX_BYTES,
    linkedFileName,
    linkedFilename,
    overCap,
    buildFileDocument,
    dataUrlToBytes,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCCapture = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
