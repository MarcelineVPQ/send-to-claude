/*
 * snapshot.js - "Save page as single file": the current DOM as one
 * self-contained .html, in the spirit of SingleFile, without any network
 * request. It works only from what the page already has loaded:
 *
 *   - stylesheets: their cssRules are inlined as <style> (url()s made
 *     absolute); sheets the page's security rules do not let us read
 *     (cross-origin) are noted in a comment and kept as a <link>
 *   - images: drawn into a canvas and inlined as data: URIs when the image
 *     is loaded and same-origin (or CORS-clean); others keep their absolute
 *     URL and are marked data-stc-note
 *   - <canvas>: its pixels as an <img>, when not tainted
 *   - fonts (@font-face): skipped
 *   - scripts, event handler attributes, javascript: URLs, <iframe>s,
 *     <base>, refresh/CSP <meta>s: removed
 *   - form fields keep what is typed in them (never password values)
 *   - open shadow roots: kept as declarative <template shadowrootmode>
 *   - a <base href> for whatever stays a URL, and a banner comment with the
 *     source and time
 *
 * A size cap (default 50 MB) limits how many images are inlined; the rest
 * stay as URLs and the companion .md says so.
 *
 * Runs in the page (global STCSnapshot) and in Node tests (module.exports).
 * The image/canvas encoders are injectable so tests need no real canvas.
 */
(function (root) {
  "use strict";

  const MD =
    typeof module !== "undefined" && module.exports ? require("./md.js") : root.STCMarkdown;

  const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
  const MAX_IMAGE_SIDE = 4096;
  const OWN_HOSTS = "stc-picker-host, stc-notebox-host";
  const FONT_FACE_RULE = 5;
  const IMPORT_RULE = 3;

  /* ---------- CSS ---------- */

  /** Make url(...) and @import "..." references absolute against `base`. */
  function absolutizeCssUrls(css, base) {
    const abs = (u) => {
      const t = u.trim();
      if (!t || /^(data:|#|[a-z][a-z0-9+.-]*:)/i.test(t)) return null;
      try {
        return new URL(t, base).href;
      } catch (_) {
        return null;
      }
    };
    return String(css)
      .replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (m, q, u) => {
        const a = abs(u);
        return a ? 'url("' + a.replace(/"/g, "%22") + '")' : m;
      })
      .replace(/@import\s+(["'])([^"']+)\1/gi, (m, q, u) => {
        const a = abs(u);
        return a ? '@import "' + a + '"' : m;
      });
  }

  /** Remove @font-face blocks that are left inside nested rules. */
  function stripFontFaces(css) {
    return String(css).replace(/@font-face\s*\{[^}]*\}/gi, "");
  }

  function sheetLabel(sheet) {
    return sheet.href || "inline <style>";
  }

  /**
   * Read the page's stylesheets. sheets: CSSStyleSheet-like objects (tests
   * pass fakes). Returns { blocks: [{ media, css }], unreadable: [href],
   * fontsSkipped, inlined }.
   */
  function collectStyles(sheets, docBase) {
    const out = { blocks: [], unreadable: [], fontsSkipped: 0, inlined: 0 };
    const seen = new Set();

    function read(sheet, depth) {
      if (!sheet || seen.has(sheet) || depth > 5) return "";
      seen.add(sheet);
      let rules;
      try {
        rules = sheet.cssRules;
      } catch (_) {
        rules = null;
      }
      if (!rules) {
        out.unreadable.push(sheet.href || "(unknown)");
        return null;
      }
      const base = sheet.href || docBase;
      const parts = [];
      for (const rule of Array.from(rules)) {
        if (rule.type === FONT_FACE_RULE) {
          out.fontsSkipped++;
          continue;
        }
        if (rule.type === IMPORT_RULE) {
          const inner = rule.styleSheet ? read(rule.styleSheet, depth + 1) : null;
          if (inner === null || inner === undefined) {
            parts.push("/* @import not readable: " + (rule.href || "") + " */");
          } else {
            const media = rule.media && rule.media.mediaText;
            parts.push(media ? "@media " + media + " {\n" + inner + "\n}" : inner);
          }
          continue;
        }
        parts.push(rule.cssText);
      }
      return absolutizeCssUrls(stripFontFaces(parts.join("\n")), base);
    }

    for (const sheet of sheets) {
      if (!sheet || sheet.disabled) continue;
      const css = read(sheet, 0);
      if (css === null) continue;
      out.inlined++;
      const media = sheet.media && sheet.media.mediaText;
      out.blocks.push({ media: media && media !== "all" ? media : "", css, label: sheetLabel(sheet) });
    }
    return out;
  }

  /* ---------- images ---------- */

  function looksPhoto(img) {
    const src = String(img.currentSrc || img.src || "");
    return /\.(jpe?g|webp|avif)(\?|#|$)/i.test(src) || img.naturalWidth * img.naturalHeight > 1e6;
  }

  /**
   * Draw a loaded image into a canvas; throws SecurityError when the image
   * is cross-origin (the canvas is tainted). PNG keeps pixel art crisp;
   * photos use WebP to stay small.
   */
  function canvasImage(img) {
    const doc = img.ownerDocument;
    let w = img.naturalWidth;
    let h = img.naturalHeight;
    const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
    w = Math.max(1, Math.round(w * k));
    h = Math.max(1, Math.round(h * k));
    const c = doc.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    ctx.imageSmoothingEnabled = k === 1 ? false : true;
    ctx.drawImage(img, 0, 0, w, h);
    if (looksPhoto(img)) {
      const webp = c.toDataURL("image/webp", 0.9);
      if (webp.startsWith("data:image/webp")) return webp;
    }
    return c.toDataURL("image/png");
  }

  function canvasData(canvas) {
    return canvas.toDataURL("image/png");
  }

  function absAttr(el, value) {
    if (!value) return "";
    try {
      return new URL(value, el.ownerDocument.baseURI).href;
    } catch (_) {
      return value;
    }
  }

  /* ---------- the snapshot ---------- */

  function escapeComment(text) {
    return String(text).replace(/--/g, "- -").replace(/>/g, "&gt;");
  }

  function allElements(rootEl) {
    return [rootEl].concat(Array.from(rootEl.querySelectorAll("*")));
  }

  function utf8Length(str) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(str).length;
    return Buffer.byteLength(str, "utf8");
  }

  function keepFormState(orig, copy) {
    const tag = orig.tagName;
    if (tag === "INPUT") {
      const type = (orig.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (orig.checked) copy.setAttribute("checked", "");
        else copy.removeAttribute("checked");
      } else if (type === "password") {
        copy.removeAttribute("value");
      } else if (type !== "file") {
        copy.setAttribute("value", orig.value);
      }
    } else if (tag === "TEXTAREA") {
      copy.textContent = orig.value;
    } else if (tag === "SELECT") {
      const os = orig.options || [];
      const cs = copy.querySelectorAll("option");
      for (let i = 0; i < os.length && i < cs.length; i++) {
        if (os[i].selected) cs[i].setAttribute("selected", "");
        else cs[i].removeAttribute("selected");
      }
    }
  }

  const URL_ATTRS = ["href", "src", "action", "formaction", "xlink:href"];

  function cleanAttributes(el) {
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on") || n === "ping" || n === "nonce" || n === "integrity") el.removeAttribute(a.name);
      else if (URL_ATTRS.includes(n) && /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    }
  }

  /**
   * Serialise the document. options:
   *   now: Date; maxBytes (default 50 MB)
   *   imageToDataUrl(img) / canvasToDataUrl(canvas): encoders (throw when tainted)
   * -> { html | null, bytes, tooLarge, stats, warnings }
   */
  function snapshot(doc, options) {
    const o = options || {};
    const maxBytes = o.maxBytes || DEFAULT_MAX_BYTES;
    const encodeImage = o.imageToDataUrl || canvasImage;
    const encodeCanvas = o.canvasToDataUrl || canvasData;
    const now = o.now || new Date();
    const stats = {
      imagesInlined: 0,
      imagesCrossOrigin: 0,
      imagesNotLoaded: 0,
      imagesOverCap: 0,
      imagesAlreadyData: 0,
      canvases: 0,
      stylesheetsInlined: 0,
      stylesheetsUnreadable: [],
      fontsSkipped: 0,
      scriptsRemoved: 0,
      framesRemoved: 0,
      shadowRoots: 0,
    };

    const origAll = allElements(doc.documentElement);
    const clone = doc.documentElement.cloneNode(true);
    const cloneAll = allElements(clone);
    const pairs = [];
    for (let i = 0; i < origAll.length && i < cloneAll.length; i++) pairs.push([origAll[i], cloneAll[i]]);

    // Open shadow roots -> declarative templates (before anything is removed).
    for (const [orig, copy] of pairs) {
      const sr = orig.shadowRoot;
      if (!sr || orig.matches(OWN_HOSTS)) continue;
      const t = doc.createElement("template");
      t.setAttribute("shadowrootmode", "open");
      const adopted = sr.adoptedStyleSheets ? Array.from(sr.adoptedStyleSheets) : [];
      for (const b of collectStyles(adopted, doc.baseURI).blocks) {
        const st = doc.createElement("style");
        st.textContent = b.css;
        t.content.appendChild(st);
      }
      for (const n of Array.from(sr.childNodes)) t.content.appendChild(n.cloneNode(true));
      for (const sc of Array.from(t.content.querySelectorAll("script"))) sc.remove();
      copy.insertBefore(t, copy.firstChild);
      stats.shadowRoots++;
    }

    for (const [orig, copy] of pairs) {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(orig.tagName)) keepFormState(orig, copy);
    }

    // Styles of the live page (computed rules, not the original files).
    const sheets = Array.from(doc.styleSheets || []).concat(doc.adoptedStyleSheets ? Array.from(doc.adoptedStyleSheets) : []);
    const styles = collectStyles(sheets, doc.baseURI);
    stats.stylesheetsInlined = styles.inlined;
    stats.stylesheetsUnreadable = styles.unreadable;
    stats.fontsSkipped = styles.fontsSkipped;

    // Remove what must not run or load, and the page's own style elements
    // (their rules are re-added from cssRules below).
    for (const el of Array.from(clone.querySelectorAll(OWN_HOSTS))) el.remove();
    for (const el of Array.from(clone.querySelectorAll("script"))) {
      el.remove();
      stats.scriptsRemoved++;
    }
    for (const el of Array.from(clone.querySelectorAll("noscript, style, base, meta[http-equiv]"))) el.remove();
    for (const el of Array.from(clone.querySelectorAll("link"))) {
      if (!/\bcanonical\b/i.test(el.getAttribute("rel") || "")) el.remove();
    }
    for (const el of Array.from(clone.querySelectorAll("iframe, frame, object, embed"))) {
      const src = absAttr(el, el.getAttribute("src") || el.getAttribute("data") || "");
      const ph = doc.createElement("div");
      ph.setAttribute("data-stc-removed", el.tagName.toLowerCase());
      ph.setAttribute("style", "border:1px dashed #999;padding:4px;font:12px sans-serif;color:#666");
      ph.textContent = "[" + el.tagName.toLowerCase() + " removed" + (src ? ": " + src : "") + "]";
      el.replaceWith(ph);
      stats.framesRemoved++;
    }
    for (const el of cloneAll) cleanAttributes(el);

    // <head>: charset, base, banner styles.
    let head = clone.querySelector("head");
    if (!head) {
      head = doc.createElement("head");
      clone.insertBefore(head, clone.firstChild);
    }
    const meta = doc.createElement("meta");
    meta.setAttribute("charset", "utf-8");
    const base = doc.createElement("base");
    base.setAttribute("href", doc.baseURI || doc.URL);
    const styleEls = [];
    for (const b of styles.blocks) {
      const st = doc.createElement("style");
      if (b.media) st.setAttribute("media", b.media);
      st.textContent = b.css;
      styleEls.push(doc.createComment(" stylesheet: " + escapeComment(b.label) + " "), st);
    }
    for (const href of styles.unreadable) {
      styleEls.push(doc.createComment(" stylesheet not readable (cross-origin), kept as a link: " + escapeComment(href) + " "));
      if (/^https?:/i.test(href)) {
        const l = doc.createElement("link");
        l.setAttribute("rel", "stylesheet");
        l.setAttribute("href", href);
        styleEls.push(l);
      }
    }
    head.prepend(meta, base, ...styleEls);

    // Images: inline while the size cap allows.
    const imgPairs = pairs.filter(([orig]) => orig.tagName === "IMG" || orig.tagName === "CANVAS");
    let size = utf8Length(clone.outerHTML) + 1024;
    for (const [orig, copy] of imgPairs) {
      if (orig.tagName === "CANVAS") {
        try {
          const data = encodeCanvas(orig);
          if (size + data.length > maxBytes) throw new Error("cap");
          const img = doc.createElement("img");
          for (const a of ["id", "class", "style", "width", "height"]) {
            if (copy.hasAttribute(a)) img.setAttribute(a, copy.getAttribute(a));
          }
          img.setAttribute("src", data);
          img.setAttribute("alt", "[canvas]");
          if (copy.parentNode) copy.replaceWith(img);
          size += data.length;
          stats.canvases++;
        } catch (_) {
          /* tainted or over the cap: the canvas stays empty */
        }
        continue;
      }
      const src = orig.currentSrc || orig.getAttribute("src") || "";
      if (/^data:/i.test(src)) {
        stats.imagesAlreadyData++;
        continue;
      }
      const lazy = orig.getAttribute("data-src") || orig.getAttribute("data-lazy-src") || "";
      const absSrc = absAttr(orig, src || lazy);
      const keepUrl = (note) => {
        if (absSrc) copy.setAttribute("src", absSrc);
        copy.removeAttribute("srcset");
        copy.removeAttribute("sizes");
        copy.removeAttribute("loading");
        copy.setAttribute("data-stc-note", note);
      };
      if (!orig.complete || !orig.naturalWidth) {
        stats.imagesNotLoaded++;
        keepUrl("not loaded: kept as URL");
        continue;
      }
      let data;
      try {
        data = encodeImage(orig);
      } catch (_) {
        stats.imagesCrossOrigin++;
        keepUrl("cross-origin: kept as URL");
        continue;
      }
      if (size + data.length > maxBytes) {
        stats.imagesOverCap++;
        keepUrl("over the size cap: kept as URL");
        continue;
      }
      copy.setAttribute("src", data);
      copy.removeAttribute("srcset");
      copy.removeAttribute("sizes");
      copy.removeAttribute("loading");
      if (copy.parentElement && copy.parentElement.tagName === "PICTURE") {
        for (const s of Array.from(copy.parentElement.querySelectorAll("source"))) s.remove();
      }
      size += data.length;
      stats.imagesInlined++;
    }
    // <source srcset> left in other <picture>s: absolute already via <base>.

    const banner =
      "<!--\n  Saved by Send to Claude from " + escapeComment(doc.URL) +
      "\n  at " + now.toISOString() +
      "\n  Single-file snapshot of the page as it was on screen: scripts removed, styles and same-origin" +
      "\n  images inlined; cross-origin stylesheets/images, fonts and frames are not included (see data-stc-note).\n-->\n";
    const html = "<!DOCTYPE html>\n" + banner + clone.outerHTML + "\n";
    const bytes = utf8Length(html);
    const warnings = [];
    if (stats.imagesOverCap) warnings.push(stats.imagesOverCap + " images were left as URLs to stay under the " + Math.round(maxBytes / 1048576) + " MB cap");
    if (stats.stylesheetsUnreadable.length) warnings.push(stats.stylesheetsUnreadable.length + " cross-origin stylesheets could not be read; they are linked, not inlined");
    if (bytes > maxBytes) {
      warnings.push("the page is " + Math.round(bytes / 1048576) + " MB even without images, over the " + Math.round(maxBytes / 1048576) + " MB cap; the .html was not saved");
      return { html: null, bytes, tooLarge: true, stats, warnings };
    }
    return { html, bytes, tooLarge: false, stats, warnings };
  }

  /** Snapshot file names next to the usual stem. */
  function snapshotFilenames(stem) {
    return { html: stem + "-snapshot.html", md: stem + "-snapshot.md" };
  }

  /**
   * The companion .md: front matter, notes, a link to the .html, and the
   * page's readable text (so Claude does not have to read the HTML).
   * info: { url, title, site, capturedAt, file, result, markdown, extractor,
   *         savedVia, note, maxBytes }
   */
  function buildSnapshotDocument(info) {
    const r = info.result;
    const s = r.stats;
    const fields = {
      source: info.url,
      title: info.title,
      site: info.site,
      captured_at: info.capturedAt,
      kind: "snapshot",
      note: info.note || null,
      file: r.tooLarge ? null : info.file,
      bytes: r.bytes,
      size_cap_mb: Math.round((info.maxBytes || DEFAULT_MAX_BYTES) / 1048576),
      too_large: r.tooLarge,
      images_inlined: s.imagesInlined,
      images_as_urls: s.imagesCrossOrigin + s.imagesNotLoaded + s.imagesOverCap,
      stylesheets_inlined: s.stylesheetsInlined,
      stylesheets_unreadable: s.stylesheetsUnreadable.length,
      fonts_skipped: s.fontsSkipped,
      extractor: info.extractor || null,
      saved_via: info.savedVia || null,
      warnings: r.warnings,
    };
    const out = [MD.frontMatter(fields), ""];
    if (info.note) out.push("> **Note:** " + String(info.note).trim().replace(/\n/g, "\n> "), "");
    if (info.title) out.push("# " + String(info.title).replace(/\s+/g, " ").trim(), "");
    if (r.tooLarge) out.push("**The snapshot was not saved:** " + r.warnings[r.warnings.length - 1] + ".", "");
    else out.push("Single-file snapshot: [" + info.file + "](" + String(info.file).replace(/[()\s]/g, encodeURIComponent) + ")", "");
    const notes = [
      s.imagesInlined + " images inlined",
      s.imagesCrossOrigin ? s.imagesCrossOrigin + " cross-origin images kept as URLs" : "",
      s.imagesNotLoaded ? s.imagesNotLoaded + " images not loaded yet (lazy) kept as URLs" : "",
      s.imagesOverCap ? s.imagesOverCap + " images kept as URLs because of the size cap" : "",
      s.canvases ? s.canvases + " canvases saved as images" : "",
      s.stylesheetsInlined + " stylesheets inlined" + (s.stylesheetsUnreadable.length ? ", " + s.stylesheetsUnreadable.length + " cross-origin ones linked" : ""),
      s.fontsSkipped ? s.fontsSkipped + " web fonts skipped" : "",
      s.scriptsRemoved + " scripts removed" + (s.framesRemoved ? ", " + s.framesRemoved + " frames removed" : ""),
    ].filter(Boolean);
    out.push(notes.map((n) => "- " + n).join("\n"), "");
    for (const w of r.warnings) if (!r.tooLarge || w !== r.warnings[r.warnings.length - 1]) out.push("> **Warning:** " + w, "");
    if (info.markdown && info.markdown.trim()) out.push("## Page text", "", info.markdown.trim(), "");
    return out.join("\n").replace(/\n+$/, "\n");
  }

  const api = {
    DEFAULT_MAX_BYTES,
    absolutizeCssUrls,
    stripFontFaces,
    collectStyles,
    canvasImage,
    snapshot,
    snapshotFilenames,
    buildSnapshotDocument,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCSnapshot = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
