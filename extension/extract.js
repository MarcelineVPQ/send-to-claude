/*
 * extract.js - turns the current page's DOM into Markdown.
 *
 * Injected by background.js (after md.js) with scripting.executeScript, only
 * when the user clicks. Pure functions over a Document: nothing is fetched,
 * nothing is sent anywhere. Also loaded by the Node tests (jsdom).
 *
 * capture(doc, options) -> { url, title, site, extractor, markdown, meta }
 * captureElement(doc, el, options) -> the same, for one picked element
 */
(function (root) {
  "use strict";

  const MD =
    typeof module !== "undefined" && module.exports ? require("./md.js") : root.STCMarkdown;
  // Site readers (sites.js); looked up at call time in the page.
  const sites = () =>
    typeof module !== "undefined" && module.exports ? require("./sites.js") : root.STCSites;

  function text(el) {
    return el ? el.textContent.replace(/[\s ]+/g, " ").trim() : "";
  }

  function pageInfo(doc) {
    const url = MD.stripTracking(doc.URL || (doc.location && doc.location.href) || "");
    let site = "";
    try {
      site = new URL(url).hostname;
    } catch (_) {
      /* about:blank and friends */
    }
    let title = MD.cleanTitle(doc.title, site);
    if (!title) {
      const og = doc.querySelector('meta[property="og:title"]');
      title = (og && og.getAttribute("content")) || text(doc.querySelector("h1"));
    }
    return { url, site, title };
  }

  function isHidden(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    if (win && win.getComputedStyle) {
      const cs = win.getComputedStyle(el);
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) return true;
    }
    return false;
  }

  /* ---------- 1. selection ---------- */

  function extractSelection(doc, fallbackText) {
    const sel = doc.getSelection ? doc.getSelection() : null;
    const parts = [];
    if (sel && !sel.isCollapsed && sel.toString().trim()) {
      for (let i = 0; i < sel.rangeCount; i++) {
        const range = sel.getRangeAt(i);
        let md = MD.htmlToMarkdown(range.cloneContents());
        const anc = range.commonAncestorContainer;
        const ancEl = anc.nodeType === 1 ? anc : anc.parentElement;
        if (md && ancEl && ancEl.closest("pre")) md = "```\n" + range.toString() + "\n```";
        if (md) parts.push(md);
      }
    }
    if (!parts.length && fallbackText && fallbackText.trim()) parts.push(fallbackText.trim());
    if (!parts.length) return null;
    return { extractor: "selection", markdown: parts.join("\n\n---\n\n"), meta: {} };
  }

  /* ---------- 2. Reddit, new UI (shreddit) ---------- */

  function ownSlot(host, slot, hostTag) {
    for (const el of host.querySelectorAll('[slot="' + slot + '"]')) {
      if (el.closest(hostTag) === host) return el;
    }
    return null;
  }

  function scoreLabel(score) {
    if (score === null || score === undefined || score === "") return "score hidden";
    const n = Number(score);
    if (Number.isFinite(n)) return n + (n === 1 ? " point" : " points");
    return String(score);
  }

  function renderComment(c) {
    const prefix = "> ".repeat(c.depth);
    const quote = (l) => (prefix + l).replace(/\s+$/, "") || prefix.trim();
    const lines = ["**u/" + c.author + "** (" + scoreLabel(c.score) + ")"];
    lines.push("");
    lines.push(...(c.body || "*[no text]*").split("\n"));
    return lines.map(quote).join("\n");
  }

  /** "continue this thread" links: deeper replies on pages we never open. */
  function deepThreadLinks(doc) {
    let n = 0;
    for (const a of doc.querySelectorAll(".deepthread a, a")) {
      if (/continue this thread/i.test(a.textContent || "")) n++;
    }
    return n;
  }

  function commentsSection(comments, total, note, deep) {
    const loaded = comments.length;
    const totalNum = Number(total);
    const hasTotal = Number.isFinite(totalNum) && total !== null && total !== "";
    const of = hasTotal ? " of " + totalNum : "";
    const why = deep && hasTotal && totalNum > loaded
      ? " (deep threads behind 'continue this thread' are not followed; the total also counts deleted and removed comments)"
      : "";
    const extra = note ? " · " + note : "";
    const out = ["## Comments", "", "*" + loaded + " comments loaded" + of + why + extra + "*"];
    for (const c of comments) out.push("", renderComment(c));
    return out.join("\n");
  }

  function postHeader(p) {
    const bits = [];
    if (p.subreddit) bits.push("**" + p.subreddit + "**");
    if (p.author) bits.push("u/" + p.author);
    bits.push(scoreLabel(p.score));
    if (p.commentCount !== null && p.commentCount !== undefined && p.commentCount !== "") {
      bits.push(p.commentCount + " comments");
    }
    if (p.created) bits.push(p.created);
    const lines = [bits.join(" · ")];
    if (p.link) lines.push("", "Link: <" + p.link + ">");
    return lines.join("\n");
  }

  function absolute(doc, href) {
    if (!href) return "";
    try {
      return new URL(href, doc.baseURI).href;
    } catch (_) {
      return href;
    }
  }

  function listing(items) {
    return items
      .map((p, i) => {
        const bits = [p.subreddit, p.author && "u/" + p.author, scoreLabel(p.score)];
        if (p.commentCount !== null && p.commentCount !== undefined && p.commentCount !== "") {
          bits.push(p.commentCount + " comments");
        }
        const title = p.permalink ? "[" + p.title + "](" + p.permalink + ")" : p.title;
        return i + 1 + ". " + title + "  \n   " + bits.filter(Boolean).join(" · ");
      })
      .join("\n");
  }

  function shredditPostData(doc, post) {
    const attr = (n) => post.getAttribute(n);
    const permalink = absolute(doc, attr("permalink"));
    let link = absolute(doc, attr("content-href"));
    if (link && permalink && link.replace(/\/$/, "") === permalink.replace(/\/$/, "")) link = "";
    return {
      title: (attr("post-title") || "").trim(),
      author: attr("author"),
      score: attr("score"),
      commentCount: attr("comment-count"),
      created: attr("created-timestamp"),
      subreddit: attr("subreddit-prefixed-name") || (attr("subreddit-name") ? "r/" + attr("subreddit-name") : ""),
      permalink,
      link,
    };
  }

  function extractShreddit(doc, note) {
    const posts = Array.from(doc.querySelectorAll("shreddit-post"));
    const commentEls = Array.from(doc.querySelectorAll("shreddit-comment"));
    if (!posts.length && !commentEls.length) return null;

    if (posts.length > 1 && !commentEls.length) {
      const items = posts.map((p) => shredditPostData(doc, p)).filter((p) => p.title);
      if (!items.length) return null;
      return {
        extractor: "reddit-shreddit-listing",
        markdown: listing(items),
        meta: { posts_loaded: items.length },
      };
    }

    const parts = [];
    const meta = {};
    let title = "";
    const post = posts[0];
    let total = null;
    if (post) {
      const p = shredditPostData(doc, post);
      title = p.title;
      total = p.commentCount;
      parts.push(postHeader(p));
      const body = ownSlot(post, "text-body", "shreddit-post");
      const bodyMd = body ? MD.htmlToMarkdown(body, { skip: isHidden }) : "";
      if (bodyMd) parts.push(bodyMd);
      Object.assign(meta, { subreddit: p.subreddit, author: p.author, score: numOrNull(p.score) });
    }

    const comments = commentEls.map((el) => {
      const depth = parseInt(el.getAttribute("depth") || "0", 10);
      const bodyEl = ownSlot(el, "comment", "shreddit-comment");
      return {
        depth: Number.isFinite(depth) && depth > 0 ? depth : 0,
        author: el.getAttribute("author") || "[deleted]",
        score: el.getAttribute("score"),
        id: el.getAttribute("thingid"),
        parent: el.getAttribute("parentid"),
        body: bodyEl ? MD.htmlToMarkdown(bodyEl, { skip: isHidden }) : "",
      };
    });
    const deep = deepThreadLinks(doc);
    parts.push(commentsSection(comments, total, note, deep));
    meta.comments_loaded = comments.length;
    if (deep) meta.deep_threads_not_followed = deep;
    if (numOrNull(total) !== null) meta.comments_total = numOrNull(total);

    if (!title && !comments.length) return null;
    return { extractor: "reddit-shreddit", title, markdown: parts.join("\n\n"), meta };
  }

  function numOrNull(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(String(v).replace(/[,\s]/g, ""));
    return Number.isFinite(n) ? n : null;
  }

  /* ---------- 3. Reddit, old UI ---------- */

  function oldScore(entry) {
    if (!entry) return null;
    const s = entry.querySelector(".tagline .score.unvoted") || entry.querySelector(".score.unvoted");
    if (s) {
      const t = s.getAttribute("title");
      if (t && numOrNull(t) !== null) return numOrNull(t);
      const m = text(s).match(/-?[\d,]+/);
      if (m) return numOrNull(m[0]);
    }
    return null;
  }

  function oldPostData(doc, thing) {
    const attr = (n) => thing.getAttribute(n);
    const titleEl = thing.querySelector("a.title");
    const permalink = absolute(doc, attr("data-permalink") || "");
    const domain = attr("data-domain") || "";
    let link = absolute(doc, attr("data-url") || (titleEl && titleEl.getAttribute("href")) || "");
    if (domain.startsWith("self.") || (link && permalink && link === permalink)) link = "";
    const authorEl = thing.querySelector(".tagline .author");
    const sub = attr("data-subreddit-prefixed") || (attr("data-subreddit") ? "r/" + attr("data-subreddit") : "");
    let score = attr("data-score");
    if (score === null) score = oldScore(thing.querySelector(":scope > .midcol") || thing);
    const time = thing.querySelector(".tagline time");
    return {
      title: text(titleEl),
      author: attr("data-author") || text(authorEl),
      score,
      commentCount: attr("data-comments-count"),
      created: time ? time.getAttribute("datetime") : "",
      subreddit: sub,
      permalink,
      link,
    };
  }

  function walkOldComments(sitetable, depth, out) {
    if (!sitetable) return;
    for (const thing of sitetable.children) {
      if (!thing.classList.contains("thing") || !thing.classList.contains("comment")) continue;
      const entry = thing.querySelector(":scope > .entry");
      const authorEl = entry && entry.querySelector(".tagline .author");
      const bodyEl = entry && entry.querySelector(".usertext-body .md");
      out.push({
        depth,
        author: thing.getAttribute("data-author") || text(authorEl) || "[deleted]",
        score: oldScore(entry),
        body: bodyEl ? MD.htmlToMarkdown(bodyEl, { skip: isHidden }) : "",
      });
      walkOldComments(thing.querySelector(":scope > .child > .sitetable"), depth + 1, out);
    }
  }

  function extractOldReddit(doc, note) {
    const things = Array.from(doc.querySelectorAll(".thing.link"));
    const commentArea = doc.querySelector(".commentarea");
    if (!things.length && !commentArea) return null;

    if (!commentArea && things.length > 1) {
      const items = things.map((t) => oldPostData(doc, t)).filter((p) => p.title);
      if (!items.length) return null;
      return {
        extractor: "reddit-old-listing",
        markdown: listing(items),
        meta: { posts_loaded: items.length },
      };
    }

    const parts = [];
    const meta = {};
    let title = "";
    let total = null;
    const post = doc.querySelector("#siteTable > .thing.link") || things[0];
    if (post) {
      const p = oldPostData(doc, post);
      title = p.title;
      total = p.commentCount;
      parts.push(postHeader(p));
      const body = post.querySelector(".expando .usertext-body .md") || post.querySelector(".usertext-body .md");
      const bodyMd = body ? MD.htmlToMarkdown(body, { skip: isHidden }) : "";
      if (bodyMd) parts.push(bodyMd);
      Object.assign(meta, { subreddit: p.subreddit, author: p.author, score: numOrNull(p.score) });
    }

    const comments = [];
    if (commentArea) walkOldComments(commentArea.querySelector(":scope > .sitetable"), 0, comments);
    const deep = deepThreadLinks(doc);
    parts.push(commentsSection(comments, total, note, deep));
    meta.comments_loaded = comments.length;
    if (deep) meta.deep_threads_not_followed = deep;
    if (numOrNull(total) !== null) meta.comments_total = numOrNull(total);

    if (!title && !comments.length) return null;
    return { extractor: "reddit-old", title, markdown: parts.join("\n\n"), meta };
  }

  /* ---------- 4. generic ---------- */

  const JUNK_TAGS = new Set(["NAV", "ASIDE", "FORM", "HEADER", "FOOTER", "DIALOG"]);
  const JUNK_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog"]);

  function makeGenericSkip(rootEl) {
    return function skip(el) {
      if (JUNK_TAGS.has(el.tagName)) {
        // An article's own header usually holds its title; keep that one.
        const ownHeader =
          el.tagName === "HEADER" && rootEl !== el && rootEl.contains(el) && el.querySelector("h1, h2");
        if (!ownHeader) return true;
      }
      const role = el.getAttribute("role");
      if (role && JUNK_ROLES.has(role)) return true;
      return isHidden(el);
    };
  }

  function textLength(el) {
    return el ? el.textContent.replace(/\s+/g, " ").trim().length : 0;
  }

  function commonAncestor(els) {
    let anc = els[0].parentElement;
    while (anc && !els.every((e) => anc.contains(e))) anc = anc.parentElement;
    return anc;
  }

  function pickRoot(doc) {
    // Top-level articles only (an article inside another is part of it).
    const articles = Array.from(doc.querySelectorAll("article")).filter(
      (a) => !(a.parentElement && a.parentElement.closest("article"))
    );
    let best = null;
    for (const a of articles) if (!best || textLength(a) > textLength(best)) best = a;
    // A list of articles (search results, feeds, blog indexes): when no single
    // one holds most of the text, take them all, not just the longest.
    if (articles.length >= 2) {
      const total = articles.reduce((n, a) => n + textLength(a), 0);
      const list = commonAncestor(articles);
      if (list && textLength(best) * 2 < total) return { el: list, name: "list" };
    }
    const candidates = [
      best && { el: best, name: "article" },
      { el: doc.querySelector("main"), name: "main" },
      { el: doc.querySelector('[role="main"]'), name: "role-main" },
    ].filter((c) => c && c.el);
    for (const c of candidates) if (textLength(c.el) >= 200) return c;
    if (candidates.length && textLength(candidates[0].el) > 0 && !doc.body) return candidates[0];
    return { el: doc.body || doc.documentElement, name: "body" };
  }

  function extractGeneric(doc) {
    const { el, name } = pickRoot(doc);
    if (!el) return { extractor: "generic-empty", markdown: "", meta: {} };
    let markdown = MD.htmlToMarkdown(el, { skip: makeGenericSkip(el) });
    if (!markdown) markdown = text(el);
    return { extractor: "generic-" + name, markdown, meta: {} };
  }

  /* ---------- entry point ---------- */

  function isRedditHost(site) {
    return /(^|\.)reddit\.com$/i.test(site || "");
  }

  function capture(doc, options) {
    const opts = options || {};
    const info = pageInfo(doc);
    const finish = (res, notes) => {
      const out = {
        url: info.url,
        site: info.site,
        title: res.title || info.title,
        extractor: res.extractor,
        summary: res.summary || undefined,
        markdown: res.markdown,
        meta: res.meta || {},
      };
      if (notes && notes.length) out.meta.extractor_notes = notes.join("; ");
      return out;
    };
    const notes = [];

    if (opts.useSelection !== false) {
      try {
        const sel = extractSelection(doc, opts.selectionText);
        if (sel) return finish(sel);
      } catch (e) {
        notes.push("selection failed: " + e.message);
      }
    }

    if (isRedditHost(info.site) || opts.forceSiteExtractors) {
      for (const fn of [extractShreddit, extractOldReddit]) {
        try {
          const res = fn(doc, opts.note);
          if (res && res.markdown && res.markdown.trim()) return finish(res, notes);
        } catch (e) {
          notes.push(fn.name + " failed: " + e.message);
        }
      }
    }

    const Sites = sites();
    if (Sites) {
      const res = Sites.read(doc, info, { transcript: opts.transcript, discord: opts.discord }, notes);
      if (res) return finish(res, notes);
    }

    return finish(extractGeneric(doc), notes);
  }

  /* ---------- picked element ("Pick an area to send") ---------- */

  /**
   * Markdown for one element the user picked. Nothing is filtered as junk
   * (the user chose this element); only hidden parts and opts.skip(el) are
   * left out. opts.element: a short description for the front matter.
   */
  function captureElement(doc, el, options) {
    const opts = options || {};
    const info = pageInfo(doc);
    const userSkip = typeof opts.skip === "function" ? opts.skip : null;
    const skip = (n) => (userSkip && userSkip(n)) || (n !== el && isHidden(n));
    let markdown = MD.htmlToMarkdown(el, { skip });
    if (!markdown) markdown = text(el);
    const meta = {};
    if (opts.element) meta.element = opts.element;
    return { url: info.url, site: info.site, title: info.title, extractor: "picker", markdown, meta };
  }

  const api = {
    capture,
    captureElement,
    extractSelection,
    extractShreddit,
    extractOldReddit,
    extractGeneric,
    pickRoot,
    renderComment,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCExtract = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
