/*
 * md.js - a small HTML-to-Markdown converter plus the helpers that build the
 * output file (front matter, slug, filename).
 *
 * Runs in three places:
 *   - the page, injected by background.js before extract.js (global STCMarkdown)
 *   - the background page, listed in manifest.json (global STCMarkdown)
 *   - Node tests (module.exports)
 * No dependencies, no network.
 */
(function (root) {
  "use strict";

  const BLOCK_TAGS = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BODY", "CENTER", "DD", "DETAILS",
    "DIALOG", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER",
    "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HGROUP", "HR", "LI",
    "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY",
    "TD", "TFOOT", "TH", "THEAD", "TR", "UL", "CAPTION",
  ]);

  // Never content, wherever they appear.
  const ALWAYS_SKIP = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "SVG", "CANVAS",
    "IFRAME", "OBJECT", "EMBED", "BUTTON", "INPUT", "SELECT", "TEXTAREA",
    "OPTION", "DATALIST", "HEAD", "TITLE",
  ]);

  const ELEMENT = 1;
  const TEXT = 3;
  const FRAGMENT = 11;

  function isBlock(el) {
    // Custom elements (shreddit-*, etc.) usually wrap block content.
    return BLOCK_TAGS.has(el.tagName) || el.tagName.includes("-");
  }

  function collapse(text) {
    return text.replace(/[\s ]+/g, " ");
  }

  function fence(text, ch) {
    // A fence longer than any run of the fence character inside the text.
    const runs = text.match(new RegExp(ch === "`" ? "`+" : "~+", "g")) || [];
    const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
    return ch.repeat(Math.max(3, longest + 1));
  }

  function inlineCode(text) {
    const runs = text.match(/`+/g) || [];
    const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
    const ticks = "`".repeat(longest + 1);
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return ticks + pad + text + pad + ticks;
  }

  function wrap(inner, marker) {
    // Keep surrounding spaces outside the emphasis markers.
    const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m[2]) return inner;
    return m[1] + marker + m[2] + marker + m[3];
  }

  // Amazon tracking/search parameters; th/psc (chosen variant) are kept.
  const AMAZON_JUNK = /^(ref|ref_|crid|dib|dib_tag|qid|sprefix|sr|keywords|content-id|pd_rd_.*|pf_rd_.*|_encoding|ufe|smid|spIA|sp_csd|linkCode|tag|linkId|ascsubtag|social_share|starsLeft|skipTwisterOG)$/i;

  /** Drop tracking parameters (utm_*, Amazon's) from an absolute http(s) URL. */
  function stripTracking(url) {
    if (!/^https?:/i.test(url)) return url;
    try {
      const u = new URL(url);
      const amazon = /(^|\.)amazon\.[a-z.]+$/i.test(u.hostname);
      if (!amazon && !/[?&]utm_/i.test(url)) return url;
      for (const k of Array.from(u.searchParams.keys())) {
        if (/^utm_/i.test(k) || (amazon && AMAZON_JUNK.test(k))) u.searchParams.delete(k);
      }
      if (amazon) {
        // /Some-Product-Name/dp/ASIN/ref=... -> /dp/ASIN
        const m = u.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=[/?]|$)/i);
        if (m) u.pathname = "/dp/" + m[1];
        else {
          // ref=... / ref_=... path segments anywhere
          const segs = u.pathname.split("/");
          const kept = segs.filter((p) => !/^ref_?=/i.test(p));
          if (kept.length !== segs.length) u.pathname = kept.join("/") || "/";
        }
        if (/\/gp\/buyagain/i.test(u.pathname)) u.searchParams.delete("ats");
        if (/order-details/i.test(u.pathname)) {
          // Order details: only the order ID matters.
          let id = "";
          for (const [k, v] of u.searchParams) if (/^orderid$/i.test(k)) id = v;
          u.search = id ? "?orderID=" + encodeURIComponent(id) : "";
        }
      }
      return u.href;
    } catch (_) {
      return url;
    }
  }

  function absUrl(el, attr) {
    // el.href / el.src are already resolved against the document base URL.
    const prop = el[attr];
    if (typeof prop === "string" && prop) return stripTracking(prop);
    const raw = el.getAttribute(attr);
    if (!raw) return "";
    try {
      return stripTracking(new URL(raw, el.ownerDocument && el.ownerDocument.baseURI).href);
    } catch (_) {
      return raw;
    }
  }

  function pct(c) {
    return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
  }

  function imageMarkdown(el) {
    const alt = collapse(el.getAttribute("alt") || "").trim();
    let src = absUrl(el, "src");
    const lazy = el.getAttribute("data-src") || el.getAttribute("data-lazy-src");
    if ((!src || src.startsWith("data:")) && lazy) {
      try {
        src = stripTracking(new URL(lazy, el.ownerDocument.baseURI).href);
      } catch (_) {
        src = lazy;
      }
    }
    if (!src || src.startsWith("data:")) return alt ? "[image: " + alt + "]" : "";
    return "![" + alt.replace(/[[\]]/g, "") + "](" + src.replace(/[()\s]/g, pct) + ")";
  }

  /**
   * Convert a DOM node (Element, Document or DocumentFragment) to Markdown.
   * options.skip(el) -> true to leave an element and its subtree out.
   */
  function htmlToMarkdown(node, options) {
    const opts = options || {};
    const userSkip = typeof opts.skip === "function" ? opts.skip : null;
    const placeholders = [];

    function skipped(el) {
      if (ALWAYS_SKIP.has(el.tagName)) return true;
      return userSkip ? userSkip(el) : false;
    }

    // Inline rendering of an element's children, flattening any blocks.
    function inlineChildren(el) {
      let out = "";
      for (const child of el.childNodes) {
        if (child.nodeType === TEXT) out += collapse(child.nodeValue);
        else if (child.nodeType === ELEMENT && !skipped(child)) {
          out += isBlock(child) ? " " + inlineChildren(child) + " " : inline(child);
        }
      }
      return out;
    }

    function inline(el) {
      switch (el.tagName) {
        case "BR":
          return "  \n";
        case "IMG":
          return imageMarkdown(el);
        case "STRONG":
        case "B":
          return wrap(inlineChildren(el), "**");
        case "EM":
        case "I":
        case "CITE":
          return wrap(inlineChildren(el), "*");
        case "S":
        case "DEL":
        case "STRIKE":
          return wrap(inlineChildren(el), "~~");
        case "CODE":
        case "KBD":
        case "SAMP": {
          const t = collapse(el.textContent);
          return t.trim() ? inlineCode(t) : t;
        }
        case "A": {
          const text = inlineChildren(el);
          const href = absUrl(el, "href");
          if (!href || /^(javascript|data):/i.test(href) || href.startsWith("#")) return text;
          const label = text.trim();
          if (!label) return "";
          if (label === href) return "<" + href + ">";
          const m = text.match(/^(\s*)[\s\S]*?(\s*)$/);
          return m[1] + "[" + label + "](" + href.replace(/[()\s]/g, pct) + ")" + m[2];
        }
        default:
          return inlineChildren(el);
      }
    }

    // Render a container as a list of block strings.
    function blocks(container) {
      const out = [];
      let buf = "";
      const flush = () => {
        const t = buf
          .split("\n")
          .map((l) => l.replace(/^ +/, ""))
          .join("\n")
          .replace(/^\s+|\s+$/g, "");
        if (t) out.push(t);
        buf = "";
      };
      for (const child of container.childNodes) {
        if (child.nodeType === TEXT) {
          buf += collapse(child.nodeValue);
        } else if (child.nodeType === ELEMENT) {
          if (skipped(child)) continue;
          if (isBlock(child)) {
            flush();
            for (const b of block(child)) out.push(b);
          } else {
            buf += inline(child);
          }
        }
      }
      flush();
      return out;
    }

    function listBlock(el) {
      const ordered = el.tagName === "OL";
      let n = parseInt(el.getAttribute("start") || "1", 10);
      if (!Number.isFinite(n)) n = 1;
      const items = [];
      for (const li of el.children) {
        if (skipped(li)) continue;
        if (li.tagName !== "LI") {
          // Stray content directly in a list; render it as its own item.
          const b = block(li).join("\n");
          if (b) items.push("- " + b.replace(/\n/g, "\n  "));
          continue;
        }
        const body = blocks(li).join("\n");
        if (!body.trim()) continue; // empty placeholders (lazy images, carousels)
        const marker = ordered ? n++ + ". " : "- ";
        const pad = " ".repeat(marker.length);
        items.push(marker + body.replace(/\n/g, "\n" + pad));
      }
      return items.length ? [items.join("\n")] : [];
    }

    // Lists inside a cell become "a; b; c" (a Markdown table cell is one line).
    function cellText(cell) {
      const parts = blocks(cell).map((b) =>
        /^(?:[-*]|\d+\.) /.test(b)
          ? b.split("\n").map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim()).filter(Boolean).join("; ")
          : b
      );
      return collapse(parts.join(" ")).trim().replace(/\|/g, "\\|");
    }

    function tableBlock(el) {
      const rows = [];
      for (const tr of el.querySelectorAll("tr")) {
        if (tr.closest("table") !== el || skipped(tr)) continue;
        const cells = [];
        for (const c of tr.children) {
          if (c.tagName === "TD" || c.tagName === "TH") cells.push(cellText(c));
        }
        if (cells.length) rows.push(cells);
      }
      if (!rows.length) return [];
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r) => "| " + Array.from({ length: width }, (_, i) => r[i] || "").join(" | ") + " |";
      const out = [line(rows[0]), "|" + " --- |".repeat(width)];
      for (const r of rows.slice(1)) out.push(line(r));
      const caption = el.querySelector("caption");
      const res = [];
      if (caption && caption.closest("table") === el) {
        const c = collapse(caption.textContent).trim();
        if (c) res.push("*" + c + "*");
      }
      res.push(out.join("\n"));
      return res;
    }

    function preBlock(el) {
      const code = el.querySelector("code");
      const text = el.textContent.replace(/\n$/, "");
      let lang = "";
      const cls = ((code && code.getAttribute("class")) || "") + " " + (el.getAttribute("class") || "");
      const m = cls.match(/(?:language|lang)-([\w+#.-]+)/);
      if (m) lang = m[1];
      const f = fence(text, "`");
      const id = placeholders.length;
      placeholders.push(f + lang + "\n" + text + "\n" + f);
      return ["\u0000PRE" + id + "\u0000"];
    }

    function block(el) {
      const tag = el.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const t = collapse(inlineChildren(el)).trim();
        return t ? ["#".repeat(Number(tag[1])) + " " + t] : [];
      }
      switch (tag) {
        case "HR":
          return ["---"];
        case "PRE":
          return preBlock(el);
        case "UL":
        case "OL":
          return listBlock(el);
        case "TABLE":
          return tableBlock(el);
        case "BLOCKQUOTE": {
          const inner = blocks(el).join("\n\n");
          if (!inner) return [];
          return [inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n")];
        }
        case "FIGCAPTION":
        case "CAPTION": {
          const t = collapse(inlineChildren(el)).trim();
          return t ? ["*" + t + "*"] : [];
        }
        case "DT": {
          const t = collapse(inlineChildren(el)).trim();
          return t ? ["**" + t + "**"] : [];
        }
        default:
          return blocks(el);
      }
    }

    let result;
    if (node.nodeType === ELEMENT) {
      result = skipped(node) ? [] : isBlock(node) ? block(node) : blocks({ childNodes: [node] });
    } else if (node.nodeType === FRAGMENT) {
      result = blocks(node);
    } else if (node.nodeType === 9) {
      result = node.body ? block(node.body) : [];
    } else if (node.nodeType === TEXT) {
      result = [collapse(node.nodeValue).trim()].filter(Boolean);
    } else {
      result = [];
    }

    return result
      .join("\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/\u0000PRE(\d+)\u0000/g, (_, i) => placeholders[Number(i)])
      .trim();
  }

  /* ---------- output file helpers ---------- */

  function yamlString(value) {
    // JSON strings are valid YAML double-quoted scalars.
    return JSON.stringify(String(value == null ? "" : value));
  }

  /**
   * Front matter block. `fields` is an ordered object; null/undefined skipped.
   */
  // Extension version stamped into every front matter (set by background.js).
  let stcVersion = "";
  function setVersion(v) {
    stcVersion = String(v || "");
  }

  function frontMatter(fields) {
    const lines = ["---"];
    if (stcVersion && !("stc_version" in fields)) fields = Object.assign({}, fields, { stc_version: stcVersion });
    for (const [key, value] of Object.entries(fields)) {
      if (value === null || value === undefined || value === "") continue;
      if (Array.isArray(value)) {
        if (!value.length) continue;
        lines.push(key + ":");
        for (const v of value) lines.push("  - " + (typeof v === "number" ? String(v) : yamlString(v)));
      } else if (typeof value === "number" || typeof value === "boolean") {
        lines.push(key + ": " + String(value));
      } else {
        lines.push(key + ": " + yamlString(value));
      }
    }
    lines.push("---");
    return lines.join("\n");
  }

  /** Tidy a user note: trimmed, CRLF -> LF, at most 4000 characters. */
  function cleanNote(note) {
    const t = String(note || "").replace(/\r\n?/g, "\n").trim();
    return t.length > 4000 ? t.slice(0, 4000) + "…" : t;
  }

  /** The note as a quote block for the top of the body ("" when empty). */
  function noteBlock(note) {
    const t = cleanNote(note);
    if (!t) return "";
    return "> **Note:** " + t.split("\n").join("\n> ") + "\n\n";
  }

  /**
   * Build the whole Markdown file from a capture result (see extract.js).
   * extra: { savedVia, note }
   */
  function buildDocument(capture, capturedAt, extra) {
    const x = extra || {};
    const body0 = (capture.markdown || "").trim();
    const words = body0 ? body0.split(/\s+/).length : 0;
    const kind = String(capture.extractor || "page").replace(/^generic-.*$/, "generic");
    const fields = {
      source: capture.url,
      title: capture.title,
      summary: capture.summary || kind + " · " + words + " words",
      site: capture.site,
      captured_at: capturedAt,
      note: cleanNote(x.note) || null,
      extractor: capture.extractor,
    };
    for (const [k, v] of Object.entries(capture.meta || {})) fields[k] = v;
    if (x.savedVia) fields.saved_via = x.savedVia;
    const body = (capture.markdown || "").trim();
    // Skip our heading when the content already opens with its own H1.
    const heading =
      capture.title && !/^# /.test(body) ? "# " + capture.title.replace(/\s+/g, " ").trim() + "\n\n" : "";
    return frontMatter(fields) + "\n\n" + noteBlock(x.note) + heading + body + "\n";
  }

  function slugify(text, maxLength) {
    const max = maxLength || 60;
    let s = String(text || "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (s.length > max) s = s.slice(0, max).replace(/-[^-]*$/, "") || s.slice(0, max);
    s = s.replace(/-+$/g, "");
    return s || "page";
  }

  /**
   * A tab title without the site's own suffix, for file names and headings:
   * old Reddit "Post : subreddit", new Reddit "Post : r/sub", "Video - YouTube",
   * "Name on X: ... / X". Other titles are returned as they are.
   */
  function cleanTitle(title, site) {
    let t = String(title || "").replace(/\s+/g, " ").trim();
    const host = String(site || "").toLowerCase();
    if (/(^|\.)reddit\.com$/.test(host)) t = t.replace(/\s+:\s+(r\/)?[A-Za-z0-9_]+$/, "");
    else if (/(^|\.)youtube\.com$/.test(host)) t = t.replace(/^\(\d+\)\s+/, "").replace(/\s+-\s+YouTube$/, "");
    else if (/(^|\.)(x|twitter)\.com$/.test(host)) t = t.replace(/\s+\/\s+(X|Twitter)$/, "");
    return t.trim() || String(title || "").trim();
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /** "claude-inbox/YYYY-MM-DD-HHMM-<slug>", local time, no extension. */
  function makeStem(title, date) {
    const d = date || new Date();
    const stamp =
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + "-" +
      pad2(d.getHours()) + pad2(d.getMinutes());
    return "claude-inbox/" + stamp + "-" + slugify(title);
  }

  /** "claude-inbox/YYYY-MM-DD-HHMM-<slug>.md", local time. */
  function makeFilename(title, date) {
    return makeStem(title, date) + ".md";
  }

  const api = { htmlToMarkdown, frontMatter, setVersion, buildDocument, slugify, makeStem, makeFilename, isBlock, cleanTitle, cleanNote, noteBlock, stripTracking };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCMarkdown = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
