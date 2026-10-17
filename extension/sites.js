/*
 * sites.js - site readers: YouTube watch pages (with the transcript),
 * Hacker News, Lemmy, Steam (store, reviews, discussions), Discourse,
 * phpBB, X/Twitter, Bluesky, MediaWiki (Wikipedia), Amazon (products,
 * orders, search, reviews, cart, wish lists, robot check) and Discord (in
 * discord.js). Each reader turns
 * what the page already shows into Markdown; when it finds nothing, the
 * generic extractor in extract.js runs instead.
 *
 * The only page interaction is prepare(): on YouTube it clicks the page's
 * own "Show transcript" button so the transcript panel loads (YouTube's
 * own code does the loading). Nothing is fetched by us.
 *
 * Selectors are written from knowledge of each site's markup and tested on
 * hand-written fixtures; sites change, so every reader is defensive and
 * falls back to the generic extractor.
 *
 * read(doc, info, opts) -> { extractor, title, markdown, meta } | null
 * Runs in the page (global STCSites) and in the Node tests.
 */
(function (root) {
  "use strict";

  const MD =
    typeof module !== "undefined" && module.exports ? require("./md.js") : root.STCMarkdown;

  /* ---------- helpers ---------- */

  function text(el) {
    return el ? el.textContent.replace(/[\s ]+/g, " ").trim() : "";
  }

  function q(rootEl, sel) {
    return rootEl ? rootEl.querySelector(sel) : null;
  }

  function qa(rootEl, sel) {
    return rootEl ? Array.from(rootEl.querySelectorAll(sel)) : [];
  }

  /** First non-empty text among selectors. */
  function firstText(rootEl, sels) {
    for (const s of sels) {
      const t = text(q(rootEl, s));
      if (t) return t;
    }
    return "";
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

  function md(el, extraSkip) {
    if (!el) return "";
    const skip = (n) => isHidden(n) || (extraSkip ? extraSkip(n) : false);
    return MD.htmlToMarkdown(el, { skip });
  }

  function abs(doc, href) {
    if (!href) return "";
    try {
      return MD.stripTracking(new URL(href, doc.baseURI).href);
    } catch (_) {
      return href;
    }
  }

  function attr(el, name) {
    return el ? el.getAttribute(name) || "" : "";
  }

  function hostIs(site, re) {
    return re.test(String(site || "").toLowerCase());
  }

  /** Posts/comments as a quote tree: depth 0 = no quote. */
  function renderItem(item) {
    const prefix = "> ".repeat(item.depth || 0);
    const quote = (l) => (prefix + l).replace(/\s+$/, "") || prefix.trim();
    const head = ["**" + (item.author || "[unknown]") + "**"].concat(item.meta ? [item.meta] : []).join(" · ");
    const lines = [head, ""].concat((item.body || "*[no text]*").split("\n"));
    return lines.map(quote).join("\n");
  }

  function section(title, items, countLine) {
    const out = ["## " + title, ""];
    if (countLine) out.push("*" + countLine + "*", "");
    out.push(items.map(renderItem).join("\n\n"));
    return out.join("\n");
  }

  function joinMeta(bits) {
    return bits.filter(Boolean).join(" · ");
  }

  /* ---------- YouTube ---------- */

  function isYouTubeWatch(info) {
    return hostIs(info.site, /(^|\.)youtube\.com$/) && /^\/(watch|shorts\/|live\/)/.test(pathOf(info.url));
  }

  function pathOf(url) {
    try {
      return new URL(url).pathname;
    } catch (_) {
      return "";
    }
  }

  const TRANSCRIPT_SEGMENTS = "ytd-transcript-segment-renderer, transcript-segment-view-model";
  const TIMESTAMP = /^(\d+:)?\d{1,2}:\d{2}$/;

  function transcriptSegments(doc) {
    const out = [];
    const panel = doc.querySelector('ytd-engagement-panel-section-list-renderer[target-id*="transcript"]') || doc;
    for (const seg of panel.querySelectorAll(TRANSCRIPT_SEGMENTS + ", ytd-transcript-section-header-renderer")) {
      if (seg.tagName === "YTD-TRANSCRIPT-SECTION-HEADER-RENDERER") {
        const t = text(seg);
        if (t) out.push({ chapter: t });
        continue;
      }
      let ts = text(q(seg, ".segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp"));
      let body = text(q(seg, ".segment-text, yt-formatted-string.segment-text, .yt-core-attributed-string"));
      if (!ts || !body) {
        // Unknown markup: the timestamp is the leaf that looks like 1:23.
        const leaves = qa(seg, "*").filter((e) => !e.children.length && text(e));
        const tsEl = leaves.find((e) => TIMESTAMP.test(text(e)));
        if (!ts && tsEl) ts = text(tsEl);
        if (!body) body = leaves.filter((e) => e !== tsEl).map(text).join(" ").trim();
      }
      if (body) out.push({ ts, text: body });
    }
    return out;
  }

  function findTranscriptButton(doc) {
    const inSection = q(doc, "ytd-video-description-transcript-section-renderer button");
    if (inSection) return inSection;
    for (const b of qa(doc, "ytd-watch-metadata button, #description button, button")) {
      const label = (text(b) + " " + attr(b, "aria-label")).trim();
      if (/show transcript/i.test(label)) return b;
    }
    return null;
  }

  /**
   * Open YouTube's transcript panel (the page's own button) and wait for
   * its segments, at most `maxMs`. -> "present" | "opened" | "no-button" |
   * "timeout".
   */
  async function prepareYouTube(doc, maxMs) {
    if (transcriptSegments(doc).length) return "present";
    const btn = findTranscriptButton(doc);
    if (!btn) return "no-button";
    btn.click();
    const until = Date.now() + (maxMs || 6000);
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 150));
      if (transcriptSegments(doc).length) return "opened";
    }
    return "timeout";
  }

  function ytComment(el, depth) {
    const body = q(el, "#content-text");
    return {
      depth,
      author: firstText(el, ["#author-text", "#header-author a", "#author-text span"]) || "[unknown]",
      meta: joinMeta([
        firstText(el, ["#published-time-text a", "#published-time-text"]),
        (() => {
          const v = firstText(el, ["#vote-count-middle"]);
          return v ? v + " likes" : "";
        })(),
      ]),
      body: body ? md(body) : "",
    };
  }

  function readYouTube(doc, info, opts) {
    if (!isYouTubeWatch(info)) return null;
    const meta = {};
    const title = firstText(doc, ["ytd-watch-metadata h1", "#title h1", "h1.title"]) ||
      attr(q(doc, 'meta[name="title"]'), "content") || MD.cleanTitle(doc.title, info.site);
    const channel = firstText(doc, [
      "ytd-watch-metadata ytd-channel-name a",
      "#owner ytd-channel-name a",
      "ytd-video-owner-renderer ytd-channel-name a",
      "#channel-name a",
    ]) || attr(q(doc, 'span[itemprop="author"] link[itemprop="name"]'), "content");
    const infoLine = firstText(doc, ["ytd-watch-metadata #info-container #info", "#info-container", "#info-strings yt-formatted-string"]);
    const parts = [joinMeta([channel ? "**" + channel + "**" : "", infoLine]), "Video: <" + info.url + ">"];
    if (channel) meta.channel = channel;

    const descEl = q(doc, "ytd-watch-metadata #description-inline-expander #expanded yt-attributed-string") ||
      q(doc, "ytd-watch-metadata #description-inline-expander yt-attributed-string") ||
      q(doc, "#description-inline-expander") ||
      q(doc, "#description yt-formatted-string");
    let desc = descEl ? md(descEl, (n) => n.matches("tp-yt-paper-button, #collapse, #expand, ytd-video-description-transcript-section-renderer")) : "";
    if (!desc) desc = attr(q(doc, 'meta[name="description"]'), "content");
    if (desc) parts.push("## Description\n\n" + desc);

    const segs = transcriptSegments(doc);
    if (segs.length) {
      const lines = segs.map((s) => (s.chapter ? "\n### " + s.chapter + "\n" : (s.ts ? "[" + s.ts + "] " : "") + s.text));
      parts.push("## Transcript\n\n" + lines.join("\n").replace(/^\n+/, ""));
      meta.transcript_segments = segs.filter((s) => !s.chapter).length;
    } else {
      meta.transcript = (opts && opts.transcript) || "not available";
      parts.push("## Transcript\n\n*No transcript on the page (" + meta.transcript + ").*");
    }

    const comments = [];
    for (const thread of qa(doc, "ytd-comment-thread-renderer")) {
      const top = q(thread, "#comment") || q(thread, "ytd-comment-view-model, ytd-comment-renderer");
      if (top) comments.push(ytComment(top, 0));
      for (const r of qa(thread, "#replies ytd-comment-view-model, #replies ytd-comment-renderer")) comments.push(ytComment(r, 1));
    }
    if (comments.length) {
      const total = firstText(doc, ["ytd-comments-header-renderer #count", "ytd-comments-header-renderer h2"]);
      parts.push(section("Comments", comments, comments.length + " comments loaded" + (total ? " (page says: " + total + ")" : "")));
      meta.comments_loaded = comments.length;
    }
    return { extractor: "youtube", title, markdown: parts.filter(Boolean).join("\n\n"), meta };
  }

  /* ---------- Hacker News ---------- */

  function readHackerNews(doc, info) {
    if (!hostIs(info.site, /^news\.ycombinator\.com$/) || !q(doc, ".fatitem, tr.athing.comtr")) return null;
    const fat = q(doc, ".fatitem");
    const meta = {};
    const parts = [];
    const titleA = q(fat, ".titleline > a");
    const title = text(titleA) || MD.cleanTitle(doc.title, info.site).replace(/\s+\|\s+Hacker News$/, "");
    if (fat) {
      const score = text(q(fat, ".score"));
      const user = text(q(fat, ".hnuser"));
      const age = q(fat, ".age");
      parts.push(joinMeta([score, user ? "by " + user : "", text(age), attr(age, "title").split(" ")[0]]));
      const href = titleA ? abs(doc, attr(titleA, "href")) : "";
      if (href && !/news\.ycombinator\.com\/item/.test(href)) parts.push("Link: <" + href + ">");
      const top = q(fat, ".toptext") || q(fat, ".commtext");
      if (top && text(top)) parts.push(md(top));
      if (user) meta.author = user;
    }
    const comments = [];
    for (const row of qa(doc, "tr.athing.comtr")) {
      const ind = q(row, "td.ind");
      let depth = parseInt(attr(ind, "indent"), 10);
      if (!Number.isFinite(depth)) {
        const img = q(ind, "img");
        depth = img ? Math.round((parseInt(attr(img, "width"), 10) || 0) / 40) : 0;
      }
      const bodyEl = q(row, ".commtext");
      const age = q(row, ".age");
      comments.push({
        depth,
        author: text(q(row, ".hnuser")) || "[deleted]",
        meta: joinMeta([text(q(age, "a")) || text(age)]),
        body: bodyEl ? md(bodyEl, (n) => n.matches(".reply")) : text(q(row, ".comment")) || "",
      });
    }
    const total = (text(q(fat, ".subline")) || text(q(fat, ".subtext"))).match(/(\d+)\s+comments?/);
    parts.push(section("Comments", comments, comments.length + " comments loaded" + (total ? " of " + total[1] : "")));
    meta.comments_loaded = comments.length;
    if (!title && !comments.length) return null;
    return { extractor: "hackernews", title, markdown: parts.filter(Boolean).join("\n\n"), meta };
  }

  /* ---------- Lemmy ---------- */

  function isLemmy(doc, info) {
    return /^\/post\/\d+/.test(pathOf(info.url)) && !!q(doc, ".post-listing") &&
      (!!q(doc, "li.comment, .comment-node, .comments") || !!q(doc, '#app, meta[name="Description"]'));
  }

  function ownWithin(li, sel) {
    return qa(li, sel).find((e) => e.closest("li.comment") === li) || null;
  }

  function readLemmy(doc, info) {
    if (!isLemmy(doc, info)) return null;
    const post = q(doc, ".post-listing");
    const title = firstText(post, [".post-title h1", ".post-title", "h1"]) || MD.cleanTitle(doc.title, info.site);
    const community = firstText(post, ["a.community-link", '[href*="/c/"]']);
    const author = firstText(post, ["a.person-listing", '[href*="/u/"]']);
    const score = firstText(post, [".post-score", ".vote-bar .unselectable"]);
    const linkEl = q(post, "a.post-title-link, .post-title a[href^='http']") ;
    const parts = [joinMeta([community ? "**" + community + "**" : "", author ? "by " + author : "", score ? score + " points" : "", attr(q(post, "time"), "datetime")])];
    const link = linkEl ? abs(doc, attr(linkEl, "href")) : "";
    if (link && !/\/post\/\d+/.test(link)) parts.push("Link: <" + link + ">");
    const body = q(doc, "#postContent .md-div") || q(post, ".md-div");
    if (body) parts.push(md(body));
    const comments = qa(doc, "li.comment").map((li) => {
      let depth = 0;
      for (let p = li.parentElement; p; p = p.parentElement) if (p.matches("li.comment")) depth++;
      const bodyEl = ownWithin(li, ".md-div, .comment-content");
      return {
        depth,
        author: (ownWithin(li, "a.person-listing, .person-listing") ? text(ownWithin(li, "a.person-listing, .person-listing")) : "") || "[deleted]",
        meta: joinMeta([
          (() => {
            const s = ownWithin(li, ".comment-score, .vote-bar .unselectable");
            return s ? text(s) + " points" : "";
          })(),
          attr(ownWithin(li, "time"), "datetime") || text(ownWithin(li, ".moment-time")),
        ]),
        body: bodyEl ? md(bodyEl) : "",
      };
    });
    parts.push(section("Comments", comments, comments.length + " comments loaded"));
    return { extractor: "lemmy", title, markdown: parts.filter(Boolean).join("\n\n"), meta: { community, author, comments_loaded: comments.length } };
  }

  /* ---------- Steam ---------- */

  function readSteamStore(doc, info) {
    if (!hostIs(info.site, /^store\.steampowered\.com$/) || !/^\/app\//.test(pathOf(info.url))) return null;
    const title = firstText(doc, ["#appHubAppName", ".apphub_AppName"]);
    if (!title) return null;
    const meta = {};
    const parts = [];
    const facts = [];
    const dev = qa(doc, "#developers_list a").map(text).filter(Boolean);
    if (dev.length) facts.push("Developer: " + dev.join(", "));
    const release = firstText(doc, [".release_date .date"]);
    if (release) facts.push("Released: " + release);
    const price = firstText(doc, [".game_purchase_action .discount_final_price", ".game_purchase_price"]);
    if (price) facts.push("Price: " + price);
    if (facts.length) parts.push(facts.map((f) => "- " + f).join("\n"));
    const reviews = qa(doc, ".user_reviews_summary_row").map((row) => {
      const label = firstText(row, [".subtitle"]).replace(/:$/, "");
      const summary = firstText(row, [".game_review_summary"]);
      const count = firstText(row, [".responsive_hidden"]).replace(/[()]/g, "").trim();
      const tip = attr(row, "data-tooltip-html").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      return "- " + joinMeta([label ? "**" + label + "**" : "", summary, count ? count + " reviews" : "", tip]);
    });
    if (reviews.length) {
      parts.push("## Reviews\n\n" + reviews.join("\n"));
      meta.review_summary = firstText(doc, [".user_reviews_summary_row .game_review_summary"]);
    }
    const tags = qa(doc, ".glance_tags.popular_tags a.app_tag").filter((a) => !a.matches(".add_button") && !isHidden(a)).map(text).filter(Boolean);
    if (tags.length) {
      parts.push("## Tags\n\n" + tags.join(", "));
      meta.tags = tags;
    }
    const snippet = firstText(doc, [".game_description_snippet"]);
    if (snippet) parts.push("## Summary\n\n" + snippet);
    const about = q(doc, "#game_area_description");
    if (about) parts.push(md(about).replace(/^#+ About This Game\s*/i, "## About This Game\n\n"));
    return { extractor: "steam-store", title, markdown: parts.join("\n\n"), meta };
  }

  function readSteamCommunity(doc, info) {
    if (!hostIs(info.site, /^steamcommunity\.com$/)) return null;
    const path = pathOf(info.url);

    // A single user review: /id/<name>/recommended/<appid>/
    if (/\/recommended\/\d+/.test(path)) {
      const review = q(doc, "#ReviewText") || q(doc, ".review_box .content");
      if (!review) return null;
      const game = firstText(doc, [".profile_small_header_location", ".game_name a", ".apphub_AppName"]);
      const author = firstText(doc, [".profile_small_header_name a", ".profile_small_header_name"]);
      const rating = firstText(doc, [".ratingSummary"]);
      const hours = firstText(doc, [".playTime", ".hours"]);
      const date = firstText(doc, [".recommendation_date"]);
      const title = joinMeta([rating, game]) || MD.cleanTitle(doc.title, info.site);
      const parts = [joinMeta([author ? "**" + author + "**" : "", hours, date]), md(review)];
      return { extractor: "steam-review", title, markdown: parts.filter(Boolean).join("\n\n"), meta: { game, author, rating } };
    }

    // Reviews list of an app hub: /app/<id>/reviews/
    if (/^\/app\/\d+\/reviews/.test(path) || qa(doc, ".apphub_Card").length) {
      const cards = qa(doc, ".apphub_Card");
      if (!cards.length) return null;
      const items = cards.map((c) => {
        const content = q(c, ".apphub_CardTextContent");
        let body = "";
        if (content) body = md(content, (n) => n.matches(".date_posted, .early_access_review, .received_compensation"));
        return {
          depth: 0,
          author: firstText(c, [".apphub_CardContentAuthorName a", ".apphub_CardContentAuthorName"]) || "[unknown]",
          meta: joinMeta([firstText(c, [".title"]), firstText(c, [".hours"]), firstText(c, [".date_posted"])]),
          body,
        };
      });
      const title = firstText(doc, [".apphub_AppName"]) || MD.cleanTitle(doc.title, info.site);
      return { extractor: "steam-reviews", title, markdown: section("Reviews", items, items.length + " reviews loaded"), meta: { reviews_loaded: items.length } };
    }

    // Discussion thread: /app/<id>/discussions/<n>/<thread>/ and forums.
    if (/\/discussions\//.test(path)) {
      const op = q(doc, ".forum_op");
      if (!op) return null;
      const title = firstText(op, [".topic"]) || MD.cleanTitle(doc.title, info.site);
      const items = [
        {
          depth: 0,
          author: firstText(op, [".forum_op_author", ".authorline a"]) || "[unknown]",
          meta: firstText(op, [".date"]),
          body: md(q(op, ".content")),
        },
      ];
      for (const c of qa(doc, ".commentthread_comment")) {
        items.push({
          depth: 0,
          author: firstText(c, [".commentthread_author_link", ".commentthread_comment_author a"]) || "[unknown]",
          meta: firstText(c, [".commentthread_comment_timestamp"]),
          body: md(q(c, ".commentthread_comment_text")),
        });
      }
      const forum = firstText(doc, [".forum_breadcrumbs", ".apphub_AppName"]);
      return {
        extractor: "steam-discussion",
        title,
        markdown: (forum ? forum + "\n\n" : "") + section("Posts", items, items.length + " posts loaded (this page)"),
        meta: { posts_loaded: items.length },
      };
    }
    return null;
  }

  /* ---------- Discourse ---------- */

  function isDiscourse(doc) {
    return !!q(doc, 'meta[name="generator"][content^="Discourse"], #data-discourse-setup, .topic-post article[data-post-id], .crawler-post');
  }

  function discourseTime(el) {
    const t = q(el, ".post-date [data-time], .relative-date[data-time], [data-time]");
    if (t) {
      const n = Number(attr(t, "data-time"));
      if (Number.isFinite(n) && n > 0) return new Date(n).toISOString();
    }
    return attr(q(el, "time"), "datetime") || text(q(el, ".post-date"));
  }

  function readDiscourse(doc, info) {
    if (!isDiscourse(doc)) return null;
    const title = firstText(doc, ["#topic-title .fancy-title", "#topic-title h1", ".fancy-title", "h1"]) || MD.cleanTitle(doc.title, info.site);
    const items = [];
    for (const a of qa(doc, ".topic-post article[data-post-id], article.boxed[data-post-id]")) {
      const num = attr(a.closest(".topic-post") || a, "data-post-number") || attr(a, "data-post-number");
      items.push({
        depth: 0,
        author: firstText(a, [".names .first a", ".names .username a", ".names a", "[data-user-card]"]) || "[unknown]",
        meta: joinMeta([num ? "#" + num : "", discourseTime(a), firstText(a, [".reply-to-tab"]) ? "reply to " + firstText(a, [".reply-to-tab"]) : ""]),
        body: md(q(a, ".cooked")),
      });
    }
    if (!items.length) {
      // No-JS / crawler markup.
      for (const p of qa(doc, ".crawler-post, [itemprop='comment']")) {
        items.push({
          depth: 0,
          author: firstText(p, [".creator span[itemprop='name']", "[itemprop='author'] [itemprop='name']", ".creator a"]) || "[unknown]",
          meta: joinMeta([attr(q(p, "[itemprop='position']"), "content") ? "#" + attr(q(p, "[itemprop='position']"), "content") : "", attr(q(p, "time"), "datetime") || text(q(p, "time"))]),
          body: md(q(p, ".post[itemprop='text'], [itemprop='text'], .post")),
        });
      }
    }
    if (!items.length) return null;
    const category = firstText(doc, ["#topic-title .badge-category__name", ".topic-category .badge-category__name"]);
    return {
      extractor: "discourse",
      title,
      markdown: (category ? "**" + category + "**\n\n" : "") + section("Posts", items, items.length + " posts loaded (Discourse loads long topics as you scroll)"),
      meta: { posts_loaded: items.length, category: category || null },
    };
  }

  /* ---------- phpBB ---------- */

  function readPhpBB(doc, info) {
    const posts = qa(doc, "div.post").filter((p) => q(p, ".postbody"));
    if (!posts.length || !(q(doc, "body#phpbb") || q(doc, ".postprofile") || q(doc, "p.author"))) return null;
    const title = firstText(doc, ["h2.topic-title a", "h2.topic-title", "h2 a", "h2"]) || MD.cleanTitle(doc.title, info.site);
    const items = posts.map((p) => {
      const authorP = q(p, "p.author");
      let time = attr(q(authorP, "time"), "datetime") || text(q(authorP, "time"));
      if (!time && authorP) time = text(authorP).replace(/^.*?»\s*/, "").replace(/^by\s+\S+\s*/i, "");
      return {
        depth: 0,
        author: firstText(p, [".postprofile .username", ".postprofile .username-coloured", "p.author .username", "p.author .username-coloured", "p.author strong a"]) || "[unknown]",
        meta: joinMeta([firstText(p, [".postbody h3 a", ".postbody h3"]), time]),
        body: md(q(p, ".postbody .content, .content")),
      };
    });
    const forum = qa(doc, ".breadcrumbs .crumb a, #nav-breadcrumbs .crumb a").map(text).filter(Boolean).join(" › ");
    return {
      extractor: "phpbb",
      title,
      markdown: (forum ? forum + "\n\n" : "") + section("Posts", items, items.length + " posts on this page"),
      meta: { posts_loaded: items.length },
    };
  }

  /* ---------- X / Twitter ---------- */

  function readTwitter(doc, info) {
    if (!hostIs(info.site, /(^|\.)(x|twitter)\.com$/)) return null;
    const articles = qa(doc, 'article[data-testid="tweet"]');
    if (!articles.length) return null;
    const focusId = (pathOf(info.url).match(/\/status\/(\d+)/) || [])[1];
    const items = [];
    let title = "";
    for (const a of articles) {
      const nameBox = q(a, '[data-testid="User-Name"]');
      const spans = qa(nameBox, "span").map(text).filter(Boolean);
      const handle = spans.find((s) => s.startsWith("@")) || "";
      const name = spans.find((s) => !s.startsWith("@") && s !== "·") || "";
      const time = q(a, "time");
      const link = time && time.closest("a") ? abs(doc, attr(time.closest("a"), "href")) : "";
      const texts = qa(a, '[data-testid="tweetText"]');
      let body = texts[0] ? md(texts[0]) : "";
      const photos = qa(a, '[data-testid="tweetPhoto"] img').map((img) => "![" + (attr(img, "alt") || "image").replace(/[[\]]/g, "") + "](" + abs(doc, attr(img, "src")) + ")");
      if (photos.length) body += (body ? "\n\n" : "") + photos.join("\n");
      if (texts[1]) body += "\n\n> Quoted: " + md(texts[1]).split("\n").join("\n> ");
      const stats = attr(q(a, '[role="group"][aria-label]'), "aria-label");
      const isFocus = focusId && link.includes("/status/" + focusId);
      if (isFocus && !title) title = (name || handle) + ": " + text(texts[0]).slice(0, 80);
      items.push({
        depth: 0,
        author: joinMeta([name, handle]) || "[unknown]",
        meta: joinMeta([attr(time, "datetime"), isFocus ? "this post" : "", stats, link ? "<" + link + ">" : ""]),
        body,
      });
    }
    if (!title) title = MD.cleanTitle(doc.title, info.site);
    return { extractor: "twitter", title, markdown: section("Posts", items, items.length + " posts loaded on the page"), meta: { posts_loaded: items.length } };
  }

  /* ---------- Bluesky ---------- */

  function readBluesky(doc, info) {
    if (!hostIs(info.site, /^bsky\.app$/)) return null;
    const nodes = qa(doc, '[data-testid^="postThreadItem-by-"], [data-testid^="feedItem-by-"]');
    if (!nodes.length) return null;
    const items = nodes.map((n) => {
      const handle = attr(n, "data-testid").replace(/^(postThreadItem|feedItem)-by-/, "");
      const profile = qa(n, 'a[href^="/profile/"]').map(text).find((t) => t && !t.startsWith("@")) || "";
      const postLink = q(n, 'a[href*="/post/"][data-tooltip], a[href*="/post/"][aria-label]');
      const when = attr(postLink, "data-tooltip") || attr(postLink, "aria-label") || text(postLink);
      const body = q(n, '[data-testid="postText"]');
      const imgs = qa(n, 'img[alt]').filter((i) => /cdn\.bsky\.app\/img\/feed/.test(attr(i, "src"))).map((i) => "![" + attr(i, "alt").replace(/[[\]]/g, "") + "](" + attr(i, "src") + ")");
      return {
        depth: 0,
        author: joinMeta([profile, "@" + handle]),
        meta: joinMeta([when, postLink ? "<" + abs(doc, attr(postLink, "href")) + ">" : ""]),
        body: (body ? md(body) : "") + (imgs.length ? "\n\n" + imgs.join("\n") : ""),
      };
    });
    const first = items[0];
    const title = MD.cleanTitle(doc.title, info.site) || first.author;
    return { extractor: "bluesky", title, markdown: section("Posts", items, items.length + " posts loaded on the page"), meta: { posts_loaded: items.length } };
  }

  /* ---------- Amazon ---------- */
  // All Amazon storefronts (.com, .co.uk, .de, .co.jp, .com.br, ...) share
  // the markup; links are built on the page's own host. Currency strings are
  // kept exactly as the page shows them.

  const AMAZON_HOST = /(^|\.)amazon\.[a-z.]+$/i;
  const ASIN_IN_HREF = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=[/?#]|$)/i;
  const ORDER_NO = /\b([0-9D]\d{2}-\d{7}-\d{7})\b/;

  function amzOrigin(info) {
    return "https://" + info.site;
  }

  function dpLink(info, asin) {
    return amzOrigin(info) + "/dp/" + asin;
  }

  function asinOf(href) {
    const m = String(href || "").match(ASIN_IN_HREF);
    return m ? m[1].toUpperCase() : "";
  }

  function clean(t) {
    return String(t || "").replace(/[‎‏]/g, "").replace(/\s+/g, " ").trim();
  }

  /** Items in `scope`: one per ASIN, title = the longest link text. */
  function productLinks(scope, within) {
    const byAsin = new Map();
    for (const a of qa(scope, 'a[href*="/dp/"], a[href*="/gp/product/"], a[href*="/gp/aw/d/"]')) {
      if (within && !within(a)) continue;
      const asin = asinOf(attr(a, "href"));
      if (!asin) continue;
      const t = text(a);
      const cur = byAsin.get(asin) || { asin, title: "", links: [] };
      cur.links.push(a);
      if (t.length > cur.title.length && !/^(buy it again|view your item|write a (product )?review)$/i.test(t)) cur.title = t;
      byAsin.set(asin, cur);
    }
    return Array.from(byAsin.values());
  }

  /** The nearest element around an item's links that holds its own details. */
  function itemBox(item, sels) {
    for (const a of item.links) {
      const box = a.closest(sels);
      if (box) return box;
    }
    return item.links[0].parentElement;
  }

  function mdLink(label, href) {
    return "[" + String(label).replace(/[[\]]/g, "") + "](" + href.replace(/[()\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()) + ")";
  }

  /** Top-level matches only (Amazon nests order-card__* inside .order-card). */
  function outermost(els) {
    const set = new Set(els);
    return els.filter((el) => {
      for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false;
      return true;
    });
  }

  function uniq(arr) {
    return Array.from(new Set(arr.filter(Boolean)));
  }

  function selectedOption(sel) {
    if (!sel) return "";
    const o = sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : q(sel, "option[selected]");
    return text(o);
  }

  function paginationInfo(doc) {
    const cur = firstText(doc, [".a-pagination li.a-selected", ".s-pagination-selected", ".a-pagination .a-selected"]);
    const nums = qa(doc, ".a-pagination li, .s-pagination-item").map(text).filter((t) => /^\d+$/.test(t)).map(Number);
    const last = nums.length ? Math.max(...nums) : 0;
    if (!cur) return "";
    return "page " + cur + (last && last >= Number(cur) ? " of " + last : "");
  }

  function numPart(s) {
    const m = String(s || "").match(/\d[\d.,\s]*/);
    return m ? m[0].trim() : "";
  }

  function starNum(s) {
    const m = String(s || "").match(/(\d+[.,]\d|\d)/);
    return m ? m[1] : "";
  }

  function shipmentStatuses(scope) {
    return uniq(qa(scope, [
      ".delivery-box__primary-text", ".yohtmlc-shipment-status-primaryText", ".js-shipment-info-container .a-size-medium",
      ".shipment-top-row .a-text-bold", "[data-component='shipmentStatus']", ".od-status-message",
      ".a-box.shipment .a-row .a-size-medium",
    ].join(", ")).map(text));
  }

  /* -- robot check -- */

  function readAmazonCaptcha(doc, info) {
    const path = pathOf(info.url);
    const form = q(doc, 'form[action*="validateCaptcha"]');
    const small = doc.body && doc.body.textContent.length < 20000 && !q(doc, "#productTitle, #nav-orders");
    const body = small ? text(doc.body) : "";
    if (!/\/errors\/validateCaptcha/i.test(path) && !form && !/enter the characters you see|type the characters you see/i.test(body)) return null;
    return {
      extractor: "amazon-captcha",
      title: "Amazon robot check",
      summary: "Amazon robot-check page (captcha), not the page you wanted",
      markdown: "**This is Amazon's robot-check (captcha) page**, not the page that was meant to be sent. " +
        "Amazon showed \"Enter the characters you see\" instead of the content. Solve it in the browser, then send the page again.",
      meta: { amazon_page: "captcha" },
    };
  }

  /* -- order history -- */

  const LABEL_DATE = /order placed|bestellung aufgegeben|commande (effectuée|passée)|ordine effettuato|pedido realizado|pedido efetuado|pedido hecho|注文日|order date/i;
  const LABEL_TOTAL = /^(total|summe|gesamt|totale|合計|valor total|importe)/i;
  const LABEL_SHIP = /ship to|deliver to|lieferung an|versand an|livraison|spedizione|enviar a|enviado a|entregar a|お届け先/i;

  function headerFacts(card) {
    const out = { date: "", total: "", shipTo: "" };
    const cells = qa(card, ".order-header__header-list-item, .order-header .a-column, .order-info .a-column, .a-box.order-header .a-col-left .a-column, .a-col-right .a-row");
    for (const c of cells) {
      const label = firstText(c, [".a-text-caps", ".label", ".a-color-secondary"]);
      if (!label) continue;
      if (LABEL_SHIP.test(label) && !out.shipTo) {
        // The name only; the address sits in a hidden popover.
        out.shipTo = firstText(c, [".a-popover-trigger", ".yohtmlc-recipient a", "a", ".a-size-base"]).replace(/\s*$/, "");
        continue;
      }
      let value = clean(text(c).replace(label, ""));
      if (!value) continue;
      if (LABEL_DATE.test(label) && !out.date) out.date = value;
      else if (LABEL_TOTAL.test(label) && !out.total) out.total = value;
    }
    // Unknown layout: a caps label followed by its value.
    for (const l of qa(card, ".a-text-caps")) {
      const lt = text(l);
      const next = l.nextElementSibling || (l.parentElement && l.parentElement.nextElementSibling);
      const v = next ? text(next) : "";
      if (!v || v.length > 60) continue;
      if (!out.date && LABEL_DATE.test(lt)) out.date = v;
      else if (!out.total && LABEL_TOTAL.test(lt)) out.total = v;
    }
    return out;
  }

  function readAmazonOrders(doc, info) {
    const path = pathOf(info.url);
    if (!/\/gp\/css\/order-history|\/your-orders\/orders|\/gp\/your-account\/order-history/i.test(path)) return null;
    const cards = outermost(qa(doc, ".order-card, .js-order-card, [class*='order-card']")).filter((c) => text(c));
    if (!cards.length) return null;
    const orders = cards.map((card) => {
      const h = headerFacts(card);
      const no = firstText(card, [".yohtmlc-order-id span[dir='ltr']", ".yohtmlc-order-id .value", "bdi[dir='ltr']"]).match(ORDER_NO) || text(card).match(ORDER_NO);
      const statuses = shipmentStatuses(card);
      const items = productLinks(card).filter((it) => it.title).map((it) => {
        const box = itemBox(it, ".yohtmlc-item, .item-box, .a-fixed-left-grid, .a-fixed-right-grid, li");
        const qty = firstText(box, [".product-image__qty", ".item-view-qty", ".od-item-view-qty"]);
        return "- " + mdLink(it.title, dpLink(info, it.asin)) + (qty && /^\d+$/.test(qty) && qty !== "1" ? " ×" + qty : "");
      });
      const detailsA = qa(card, 'a[href*="order-details"]')[0];
      const details = detailsA ? abs(doc, attr(detailsA, "href")) : "";
      const lines = ["### " + joinMeta([h.date || "Order", h.total])];
      const facts = [];
      if (no) facts.push("Order # " + no[1]);
      if (h.shipTo) facts.push("Ship to: " + h.shipTo);
      if (facts.length) lines.push(facts.join(" · "));
      if (statuses.length) lines.push("", statuses.map((s) => "**" + s + "**").join("  \n"));
      if (items.length) lines.push("", items.join("\n"));
      if (details) lines.push("", mdLink("Order details", details));
      return { md: lines.join("\n"), no: no ? no[1] : "" };
    });
    const range = selectedOption(q(doc, "#time-filter, select[name='timeFilter'], select[name='orderFilter']")) ||
      firstText(doc, ["#time-filter + .a-dropdown-container .a-dropdown-prompt", ".time-filter .a-dropdown-prompt", "#a-autoid-1-announce .a-dropdown-prompt"]);
    const count = firstText(doc, [".num-orders", ".your-orders-content-container .num-orders-for-orders-by-date"]);
    const page = paginationInfo(doc);
    const head = joinMeta([count, range && !(count && count.includes(range)) ? "filter: " + range : "", page]);
    const summary = joinMeta(["Amazon order history", orders.length + " orders", range, page]);
    return {
      extractor: "amazon-orders",
      title: firstText(doc, ["h1"]) || "Your Orders",
      summary,
      markdown: (head ? "*" + head + "*\n\n" : "") + orders.map((o) => o.md).join("\n\n"),
      meta: { amazon_page: "order-history", orders_loaded: orders.length, time_filter: range || undefined, page: page || undefined },
    };
  }

  /* -- order details -- */

  function summaryTable(block) {
    if (!block) return "";
    const rows = [];
    for (const r of qa(block, ".od-line-item-row, #od-subtotals .a-row, .a-row")) {
      if (r.querySelector(".a-row, .od-line-item-row")) continue; // only leaf rows
      const label = firstText(r, [".od-line-item-row-label", ".a-column:not(.a-span-last)", ".a-span7", ".a-text-left"]);
      const value = firstText(r, [".od-line-item-row-content", ".a-span-last", ".a-text-right"]);
      if (label && value && label !== value && /\d/.test(value)) rows.push([label.replace(/:$/, ""), value]);
    }
    if (!rows.length) return "";
    const seen = new Set();
    const uniqRows = rows.filter((r) => (seen.has(r.join("|")) ? false : seen.add(r.join("|"))));
    return "| | |\n| --- | --- |\n" + uniqRows.map((r) => "| " + r[0].replace(/\|/g, "\\|") + " | " + r[1].replace(/\|/g, "\\|") + " |").join("\n");
  }

  function addressLines(el) {
    if (!el) return [];
    const lis = qa(el, "li");
    let lines = lis.length ? lis.map(text) : md(el).split(/\n+/).map((l) => l.replace(/\s+$/, "").trim());
    lines = lines.filter((l) => l && !/^(shipping address|ship to|lieferadresse|adresse de livraison|indirizzo di spedizione|dirección de envío|お届け先住所)$/i.test(l.replace(/:$/, "")));
    return lines;
  }

  function paymentLines(el) {
    if (!el) return [];
    const types = uniq(qa(el, "img[alt]").map((i) => attr(i, "alt").trim()));
    const t = text(el);
    const out = [];
    const re = /(?:ending in|endet (?:mit|auf)|se terminant par|terminant par|che termina (?:con|in)|terminada en|terminado em|末尾が?)\s*[:\s]*(\d{4})/gi;
    let m;
    while ((m = re.exec(t))) out.push(m[0].replace(/\s+/g, " "));
    const masked = t.match(/[•*]{2,}\s*(\d{4})/g) || [];
    for (const x of masked) out.push("ending in " + x.replace(/\D/g, ""));
    if (!out.length) return types.length ? [types.join(", ")] : [];
    return uniq(out).map((x, i) => (types[i] ? types[i] + " " : "") + x);
  }

  function readAmazonOrderDetails(doc, info) {
    const path = pathOf(info.url);
    if (!/order-details|\/gp\/css\/summary/i.test(path)) return null;
    const root = q(doc, "#orderDetails, [data-component='orderDetails'], .your-orders-content-container, #a-page") || doc.body;
    const all = text(root);
    const noMatch = firstText(root, ["[data-component='orderId']", ".order-date-invoice-item bdi", "bdi"]).match(ORDER_NO) || all.match(ORDER_NO);
    const date = firstText(root, ["[data-component='orderDate']", ".order-date-invoice-item"]).replace(ORDER_NO, "").replace(/\s*\|\s*$/, "").trim();
    const items = productLinks(root, (a) => !a.closest("[data-component='recommendations'], .a-carousel, #rhf")).filter((it) => it.title).map((it) => {
      const box = itemBox(it, "[data-component='purchasedItems'] .a-fixed-left-grid, .yohtmlc-item, .a-fixed-left-grid, li");
      const price = firstText(box, ["[data-component='unitPrice'] .a-offscreen", ".a-price .a-offscreen", ".a-color-price", "[data-component='unitPrice']"]);
      const qty = firstText(box, [".od-item-view-qty", ".product-image__qty", ".item-view-qty"]);
      return "- " + mdLink(it.title, dpLink(info, it.asin)) + (price ? " · " + price : "") + (qty && qty !== "1" ? " ×" + qty : "");
    });
    const addr = addressLines(q(root, "[data-component='shippingAddress'] .a-unordered-list, [data-component='shippingAddress'], .od-shipping-address-container .displayAddressUL, .displayAddressUL, .od-shipping-address-container"));
    const pay = paymentLines(q(root, "[data-component='paymentMethods'], .pmts-payments-instrument-list, .od-payment-method, #od-payment-method"));
    const table = summaryTable(q(root, "[data-component='chargeSummary'], #od-subtotals, .od-line-item-container"));
    const statuses = shipmentStatuses(root);
    const total = (table.match(/\| (?:grand total|order total|total|gesamtsumme|montant total|totale ordine|total del pedido)[^|]*\| ([^|]+) \|/i) || [])[1] || "";

    const out = [];
    const no = noMatch ? noMatch[1] : "";
    out.push(joinMeta([date, no ? "Order # " + no : ""]));
    if (statuses.length) out.push("## Shipments\n\n" + statuses.map((s) => "- " + s).join("\n"));
    if (items.length) out.push("## Items\n\n" + items.join("\n"));
    if (addr.length) out.push("## Shipping address\n\n" + addr.join("  \n"));
    if (pay.length) out.push("## Payment method\n\n" + pay.map((p) => "- " + p).join("\n"));
    if (table) out.push("## Order summary\n\n" + table);
    if (!items.length && !no) return null;
    return {
      extractor: "amazon-order-details",
      title: "Amazon order" + (no ? " " + no : ""),
      summary: joinMeta(["Amazon order details", date, items.length + " items", total.trim()]),
      markdown: out.filter(Boolean).join("\n\n"),
      meta: { amazon_page: "order-details", order_id: no || undefined },
    };
  }

  /* -- search / browse results -- */

  function readAmazonSearch(doc, info) {
    const path = pathOf(info.url);
    const results = qa(doc, "[data-component-type='s-search-result']");
    if (!/^\/s(\/|$)|^\/b(\/|$)|\/s\?|^\/gp\/browse/i.test(path) && !results.length) return null;
    if (!results.length) return null;
    let query = attr(q(doc, "#twotabsearchtextbox"), "value");
    if (!query) {
      try {
        query = new URL(info.url).searchParams.get("k") || "";
      } catch (_) {
        /* ignore */
      }
    }
    const list = [];
    let sponsored = 0;
    for (const r of results) {
      if (r.closest(".a-carousel, [class*='carousel'], [data-component-type='s-searchgrid-carousel']")) continue;
      const asin = attr(r, "data-asin") || asinOf(attr(q(r, "a[href*='/dp/']"), "href"));
      const title = firstText(r, ["h2 a span", "h2 span", "h2", "[data-cy='title-recipe'] span"]) || attr(q(r, "h2"), "aria-label");
      if (!asin || !title) continue;
      const isSp = !!q(r, ".puis-sponsored-label-text, .s-sponsored-label-text, [data-component-type='sp-sponsored-result']") || /^Sponsored\b/.test(text(r));
      if (isSp) sponsored++;
      const price = firstText(r, [".a-price:not(.a-text-price) .a-offscreen", ".a-price .a-offscreen", ".a-color-price"]);
      const stars = firstText(r, [".a-icon-star-small .a-icon-alt", ".a-icon-star-mini .a-icon-alt", "i[class*='a-star'] .a-icon-alt", ".a-icon-alt"]);
      const count = (attr(q(r, "a[aria-label][href*='customerReviews']"), "aria-label") || firstText(r, ["a[href*='customerReviews'] span", ".s-underline-text"])).trim();
      const prime = q(r, ".a-icon-prime, [aria-label='Amazon Prime']") ? "Prime" : "";
      const delivery = firstText(r, ["[data-cy='delivery-recipe']", ".s-align-children-center"]);
      const rating = starNum(stars) ? starNum(stars) + "★" + (numPart(count) ? " (" + numPart(count) + ")" : "") : "";
      list.push(list.length + 1 + ". " + mdLink(title, dpLink(info, asin)) + (isSp ? " (sponsored)" : "") +
        "  \n   " + (joinMeta([price, rating, prime, delivery]) || "no price shown"));
    }
    if (!list.length) return null;
    const count = firstText(doc, ["[data-component-type='s-result-info-bar'] h1 .a-section span", "[data-component-type='s-result-info-bar'] span"]);
    const page = paginationInfo(doc);
    return {
      extractor: "amazon-search",
      title: "Amazon search: " + (query || MD.cleanTitle(doc.title, info.site)),
      summary: joinMeta(["Amazon search", query ? "\"" + query + "\"" : "", list.length + " results", page]),
      markdown: [joinMeta([query ? "Query: **" + query + "**" : "", count, page]), list.join("\n")].filter(Boolean).join("\n\n"),
      meta: { amazon_page: "search", query: query || undefined, results_loaded: list.length, sponsored: sponsored || undefined },
    };
  }

  /* -- reviews -- */

  function amazonReviews(doc) {
    return qa(doc, "[data-hook='review']").map((r) => ({
      author: firstText(r, [".a-profile-name"]) || "[unknown]",
      meta: joinMeta([
        (firstText(r, ["[data-hook='review-star-rating'] .a-icon-alt", "[data-hook='cmps-review-star-rating'] .a-icon-alt", ".review-rating .a-icon-alt"]) || "").replace(/ out of 5 stars/, "/5"),
        firstText(r, ["[data-hook='review-title'] span:not(.a-icon-alt):not(.a-letter-space)", "[data-hook='review-title']"]).replace(/^\d\.\d out of 5 stars\s*/, ""),
        firstText(r, ["[data-hook='review-date']"]),
        firstText(r, ["[data-hook='avp-badge']"]),
        firstText(r, ["[data-hook='helpful-vote-statement']"]),
      ]),
      body: text(q(r, "[data-hook='review-body']")),
      depth: 0,
    }));
  }

  function histogram(doc) {
    const rows = qa(doc, "#histogramTable tr, #cm_cr_dp_d_rating_histogram li, ul#histogramTable li, .a-histogram-row");
    const out = [];
    for (const r of rows) {
      const aria = attr(q(r, "a[aria-label], [aria-label]"), "aria-label");
      const t = aria || text(r);
      const m = t.match(/(\d)\s*[^\d%]*?(\d{1,3})\s?%/);
      if (m) out.push("- " + m[1] + "★: " + m[2] + "%");
    }
    return uniq(out);
  }

  function readAmazonReviews(doc, info) {
    if (!/\/product-reviews\//i.test(pathOf(info.url))) return null;
    const asin = (pathOf(info.url).match(/\/product-reviews\/([A-Z0-9]{10})/i) || [])[1] || "";
    const title = firstText(doc, ["[data-hook='product-link']", ".product-title", "h1"]) || MD.cleanTitle(doc.title, info.site);
    const rating = firstText(doc, ["[data-hook='rating-out-of-text']"]);
    const total = firstText(doc, ["[data-hook='total-review-count']", "[data-hook='cr-filter-info-review-rating-count']"]);
    const hist = histogram(doc);
    const reviews = amazonReviews(doc);
    if (!hist.length && !reviews.length) return null;
    const out = [joinMeta([asin ? mdLink("Product", dpLink(info, asin)) : "", rating, total])];
    if (hist.length) out.push("## Ratings\n\n" + hist.join("\n"));
    const page = paginationInfo(doc);
    if (reviews.length) out.push(section("Reviews", reviews, reviews.length + " reviews loaded on the page" + (page ? " (" + page + ")" : "")));
    return {
      extractor: "amazon-reviews",
      title: "Reviews: " + title,
      summary: joinMeta(["Amazon reviews", starNum(rating) ? starNum(rating) + "★" + (numPart(total) ? " (" + numPart(total) + ")" : "") : "", reviews.length + " reviews loaded"]),
      markdown: out.filter(Boolean).join("\n\n"),
      meta: { amazon_page: "reviews", asin: asin || undefined, reviews_loaded: reviews.length },
    };
  }

  /* -- cart -- */

  function cartItems(info, scope) {
    return qa(scope, ".sc-list-item[data-asin], [data-asin].sc-list-item, div[data-asin][data-itemtype]").map((it) => {
      const asin = attr(it, "data-asin");
      const title = firstText(it, [".sc-product-title .a-truncate-full", ".sc-product-title", ".a-truncate-full", ".sc-product-link"]);
      if (!asin || !title) return "";
      const price = firstText(it, [".sc-product-price", ".sc-item-price-block .a-offscreen", ".a-price .a-offscreen"]) || attr(it, "data-price");
      const qty = attr(it, "data-quantity") || attr(q(it, "input[name='quantityBox']"), "value") || firstText(it, [".a-dropdown-prompt", "[data-a-selector='value']"]);
      return "- " + mdLink(title, dpLink(info, asin)) + (price ? " · " + price : "") + (qty ? " · qty " + qty : "");
    }).filter(Boolean);
  }

  function readAmazonCart(doc, info) {
    if (!/^\/(gp\/cart|cart)/i.test(pathOf(info.url))) return null;
    const active = q(doc, "#sc-active-cart, [data-name='Active Items']") || doc;
    const items = cartItems(info, active);
    const savedRoot = q(doc, "#sc-saved-cart, [data-name='Saved Items']");
    const saved = savedRoot ? cartItems(info, savedRoot) : [];
    if (!items.length && !saved.length) return null;
    const label = firstText(doc, ["#sc-subtotal-label-activecart", "#sc-subtotal-label-buybox"]);
    const amount = firstText(doc, ["#sc-subtotal-amount-activecart", "#sc-subtotal-amount-buybox"]);
    const out = [];
    if (items.length) out.push("## Cart\n\n" + items.join("\n"));
    if (amount) out.push("**" + (label || "Subtotal").replace(/:?\s*$/, ":") + "** " + amount);
    if (saved.length) out.push("## Saved for later\n\n" + saved.join("\n"));
    return {
      extractor: "amazon-cart",
      title: "Amazon cart",
      summary: joinMeta(["Amazon cart", items.length + " items", amount]),
      markdown: out.join("\n\n"),
      meta: { amazon_page: "cart", items: items.length, saved_for_later: saved.length || undefined },
    };
  }

  /* -- wish lists -- */

  function readAmazonWishlist(doc, info) {
    if (!/^\/(hz\/wishlist|gp\/registry\/wishlist)/i.test(pathOf(info.url))) return null;
    const rows = qa(doc, "li[data-itemid], #g-items li[data-id], .g-item-sortable");
    const items = rows.map((li) => {
      const a = q(li, "a[id^='itemName_']") || q(li, "h2 a, h3 a, a[href*='/dp/']");
      const title = text(a) || attr(a, "title");
      const asin = asinOf(attr(a, "href")) || (attr(li, "data-reposition-action-params").match(/ASIN:([A-Z0-9]{10})/i) || [])[1] || "";
      if (!title) return "";
      const price = firstText(li, ["span[id^='itemPrice_'] .a-offscreen", ".a-price .a-offscreen", ".itemUsedAndNewPrice"]) || attr(li, "data-price");
      const added = firstText(li, ["span[id^='itemAddedDate_']", ".dateAddedText"]);
      const href = asin ? dpLink(info, asin) : a ? abs(doc, attr(a, "href")) : "";
      return "- " + (href ? mdLink(title, href) : title) + (price && price !== "-Infinity" ? " · " + price : "") + (added ? " · " + added : "");
    }).filter(Boolean);
    if (!items.length) return null;
    const name = firstText(doc, ["#profile-list-name", "#wl-list-info h2", "#listTitle", "h1"]) || "Wish list";
    return {
      extractor: "amazon-wishlist",
      title: name,
      summary: joinMeta(["Amazon wish list", items.length + " items"]),
      markdown: "*" + items.length + " items loaded (the list loads more as you scroll)*\n\n" + items.join("\n"),
      meta: { amazon_page: "wishlist", items: items.length },
    };
  }

  /* -- product pages -- */

  function formatSwatches(doc) {
    return qa(doc, "#tmmSwatches li, #tmmSwatches .swatchElement").filter((sw) => !sw.parentElement.closest("#tmmSwatches li")).map((sw) => {
      const format = firstText(sw, [".slot-title", ".a-button-text > span:first-child", "a > span:first-child", "span"]);
      const price = firstText(sw, [".slot-price", ".a-color-price", ".a-color-secondary", ".a-button-text > span:nth-child(2)"]);
      if (!format) return "";
      const sel = sw.matches(".selected, .a-button-selected") || !!q(sw, ".a-button-selected, .selected");
      return "- " + format + (price && price !== format ? ": " + price : "") + (sel ? " (this page)" : "");
    }).filter(Boolean);
  }

  function readAmazonProduct(doc, info) {
    const title = firstText(doc, ["#productTitle", "#title"]);
    if (!title) return null; // not a product page: generic reader
    const asinMatch = (info.url || "").match(/\/dp\/([A-Z0-9]{10})/i);
    const asin = attr(q(doc, "#ASIN, input[name='ASIN']"), "value") || (asinMatch ? asinMatch[1] : "");
    const link = asin ? dpLink(info, asin) : info.url;
    const price = firstText(doc, [
      "#corePrice_feature_div .a-price .a-offscreen", "#corePriceDisplay_desktop_feature_div .a-price .a-offscreen",
      "#apex_desktop .a-price .a-offscreen", "#price_inside_buybox", "#priceblock_ourprice", "#kindle-price", "#tmm-grid-swatch-KINDLE .slot-price", ".a-price .a-offscreen",
    ]);
    const listPrice = firstText(doc, ["#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen", ".basisPrice .a-offscreen"]);
    const rating = (attr(q(doc, "#acrPopover"), "title") || firstText(doc, ["#acrPopover .a-icon-alt", "[data-hook='rating-out-of-text']"])).trim();
    const ratings = firstText(doc, ["#acrCustomerReviewText"]);
    const authors = qa(doc, "#bylineInfo .author").map((a) => joinMeta([firstText(a, ["a", ".contributorNameID"]) || text(a).replace(/\(.*\)/, "").replace(/,\s*$/, ""), firstText(a, [".contribution"])])).filter(Boolean);
    const byline = authors.length ? "By " + authors.join(", ").replace(/ · /g, " ") : firstText(doc, ["#bylineInfo"]);
    const edition = firstText(doc, ["#productSubtitle", "#bookEdition"]);
    const avail = firstText(doc, ["#availability"]);
    const outOfStock = !!q(doc, "#outOfStock, #outOfStockBuyBox_feature_div #outOfStock") ||
      /currently unavailable|out of stock|temporarily out|derzeit nicht verfügbar|actuellement indisponible|non disponibile|no disponible|indisponível|現在在庫切れ/i.test(avail);
    const preorder = !!q(doc, "#preorder-button, [name='submit.preorder'], #preOrderButton, #preorder_price_guarantee_feature_div") || /pre-?order|vorbestell|précommande|preordina|preventa|pré-venda|予約/i.test(avail);
    const release = (text(q(doc, "#availability")) + " " + text(q(doc, "#preorder_price_guarantee_feature_div")) + " " + text(q(doc, "#productSubtitle")))
      .match(/(?:released on|release date|will be released on|erscheint am|erscheinungstermin|date de sortie|sortira le|data di uscita|fecha de lanzamiento|発売日)[:\s]*([^.|]+)/i);
    const delivery = firstText(doc, ["#mir-layout-DELIVERY_BLOCK", "#deliveryBlockMessage"]);
    const seller = firstText(doc, [
      "[offer-display-feature-name='desktop-merchant-info'] .offer-display-feature-text-message",
      "#merchantInfoFeature_feature_div .offer-display-feature-text", "#sellerProfileTriggerId", "#merchant-info",
    ]);
    const shipsFrom = firstText(doc, [
      "[offer-display-feature-name='desktop-fulfiller-info'] .offer-display-feature-text-message",
      "#fulfillerInfoFeature_feature_div .offer-display-feature-text",
    ]);
    const used = firstText(doc, ["#usedBuySection", "#usedAccordionRow .a-accordion-row"]);
    const others = firstText(doc, ["#dynamic-aod-ingress-box", "#olpLinkWidget_feature_div", "[data-csa-c-content-id='odf-desktop-other-sellers']"]);
    const badges = [firstText(doc, ["#acBadge_feature_div .ac-badge-text-primary", "#acBadge_feature_div"]), firstText(doc, ["#social-proofing-faceout-title-tk_bought"])].filter(Boolean);
    const dealBadge = firstText(doc, ["#dealBadge_feature_div .a-badge-text", "#dealBadgeSupportingText", "#dealBadge_feature_div"]);
    const savings = firstText(doc, ["#corePriceDisplay_desktop_feature_div .savingsPercentage", ".savingsPercentage"]);
    const endsIn = firstText(doc, ["#dealExpiryTimerRemaining_feature_div", "[id*='dealExpiry'] .a-color-secondary", "[id*='DealExpiry']", ".dealCountdownTimer"]);
    const coupon = firstText(doc, ["#couponBadge_feature_div .couponLabelText", "[id^='couponText']", "#promoPriceBlockMessage_feature_div label", "#couponBadge_feature_div", "#promoPriceBlockMessage_feature_div"])
      .replace(/\s*(Terms|Shop items|Details)\s*$/i, "").replace(/\s*\|\s*$/, "");
    const sns = firstText(doc, ["#sns-base-price", "#subscriptionPrice", "#snsAccordionRowMiddle .a-price .a-offscreen", "[id*='snsAccordionRow'] .a-price .a-offscreen", "#snsPrice"]);
    const renewed = /\((renewed|reconditionné|generalüberholt|ricondizionato|reacondicionado)\)/i.test(title) || !!q(doc, "#renewedProgramDescriptionBtf_feature_div, #renewedTier2AccordionRow, #certified-refurbished-version");
    const thirdParty = seller && !/amazon/i.test(seller);

    const out = [];
    const state = [];
    if (outOfStock) state.push("**Unavailable / out of stock**" + (avail ? ": " + avail : ""));
    if (preorder) state.push("**Pre-order**" + (release ? ": release " + clean(release[1]) : ""));
    if (renewed) state.push("**Renewed** (refurbished, not new)");
    out.push(joinMeta([byline, edition, asin ? "ASIN " + asin : ""]));
    out.push("Link: <" + link + ">");
    if (state.length) out.push(state.join("  \n"));
    const facts = [
      ["Price", price + (listPrice && listPrice !== price ? " (list " + listPrice + ")" : "")],
      ["Deal", joinMeta([dealBadge, savings, endsIn])],
      ["Coupon", coupon],
      ["Subscribe & Save", sns],
      ["Rating", joinMeta([rating, ratings])],
      ["Availability", outOfStock ? "" : avail],
      ["Delivery", delivery],
      ["Ships from", shipsFrom],
      ["Sold by", seller ? seller + (thirdParty ? " (third-party seller)" : "") : ""],
      ["Used", used],
      ["Other sellers", others],
      ["Badges", badges.join(" · ")],
    ].filter((f) => f[1] && f[1].trim());
    if (facts.length) out.push(facts.map((f) => "- **" + f[0] + ":** " + f[1].replace(/\s+/g, " ").trim()).join("\n"));

    const formats = formatSwatches(doc);
    if (formats.length) out.push("## Formats\n\n" + formats.join("\n"));

    const variants = qa(doc, "#twister .a-row, #inline-twister-row-color_name, #inline-twister-row-size_name, #inline-twister-row-style_name")
      .map((r) => text(r)).filter((t) => t && t.length < 200);
    if (variants.length) out.push("## Options\n\n" + variants.map((v) => "- " + v).join("\n"));

    const bullets = qa(doc, "#feature-bullets li, #featurebullets_feature_div li").map((li) => text(li)).filter(Boolean);
    if (bullets.length) out.push("## About this item\n\n" + bullets.map((b) => "- " + b).join("\n"));

    const desc = q(doc, "#productDescription") || q(doc, "#bookDescription_feature_div");
    if (desc && text(desc)) out.push("## Description\n\n" + md(desc));

    // A+ content ("From the manufacturer"): text, image alt texts, tables.
    const COMPARE = "#HLCXComparisonTable, table.apm-tablemodule-table, .aplus-v2 table, table[class*='comparison']";
    const aplus = qa(doc, "#aplus, #aplus_feature_div, #aplusBrandStory_feature_div").filter((el, i, arr) => !arr.some((o) => o !== el && o.contains(el)));
    for (const block of aplus) {
      const body = md(block, (n) => n.tagName === "IMG" || n.tagName === "TABLE" || n.matches(".a-carousel-controls, .apm-tablemodule"));
      const alts = uniq(qa(block, "img[alt]").map((i) => clean(attr(i, "alt"))).filter((a) => a.length > 2 && !/^(image|aplus|placeholder)$/i.test(a)));
      const label = /BrandStory/.test(block.id) ? "From the brand" : "From the manufacturer";
      const parts = [];
      if (body) parts.push(body.replace(/^#+ (From the (manufacturer|brand)|Product description)\s*\n+/i, ""));
      if (alts.length) parts.push("Images:\n\n" + alts.map((a) => "- " + a).join("\n"));
      if (parts.length) out.push("## " + label + "\n\n" + parts.join("\n\n"));
    }
    const tables = qa(doc, COMPARE).filter((t, i, arr) => !arr.some((o) => o !== t && o.contains(t)));
    for (const t of tables) {
      const tm = md(t, (n) => n.tagName === "IMG" || n.matches(".a-icon-alt + *"));
      if (tm && /\|/.test(tm)) out.push("## Comparison\n\n" + tm);
    }

    const specRows = qa(doc, "#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productOverview_feature_div tr, #poExpander tr")
      .map((tr) => [text(q(tr, "th, td:first-child")), text(q(tr, "td:last-child"))])
      .filter((r) => r[0] && r[1] && r[0] !== r[1]);
    const detailBullets = qa(doc, "#detailBullets_feature_div li").map((li) => text(li).replace(/\s*:\s*/, ": ")).filter(Boolean);
    const specs = specRows.map((r) => "- **" + clean(r[0]) + ":** " + clean(r[1]))
      .concat(detailBullets.map((d) => "- " + clean(d)));
    if (specs.length) out.push("## Details\n\n" + Array.from(new Set(specs)).join("\n"));

    const custSay = firstText(doc, ["[data-hook='cr-insights-widget-summary']", "#product-summary"]);
    if (custSay) out.push("## Customers say\n\n" + custSay);

    const hist = histogram(doc);
    if (hist.length) out.push("## Ratings\n\n" + hist.join("\n"));

    const reviews = amazonReviews(doc);
    if (reviews.length) out.push(section("Reviews", reviews, reviews.length + " reviews loaded on the page"));

    const stateWord = outOfStock ? "unavailable" : preorder ? "pre-order" : "";
    return {
      extractor: "amazon",
      title,
      summary: joinMeta([
        "Amazon product", stateWord, price, renewed ? "Renewed" : "",
        starNum(rating) ? starNum(rating) + "★" + (numPart(ratings) ? " (" + numPart(ratings) + ")" : "") : "",
      ]),
      markdown: out.filter(Boolean).join("\n\n"),
      meta: { asin, price: price || undefined, rating: rating || undefined, availability: stateWord || undefined, reviews_loaded: reviews.length },
    };
  }

  /** Amazon router: robot check, orders, order details, search, reviews, cart, wish lists, products. */
  function readAmazon(doc, info) {
    if (!hostIs(info.site, AMAZON_HOST)) return null;
    for (const fn of [readAmazonCaptcha, readAmazonOrders, readAmazonOrderDetails, readAmazonReviews, readAmazonCart, readAmazonWishlist, readAmazonSearch, readAmazonProduct]) {
      const res = fn(doc, info);
      if (res && res.markdown && res.markdown.trim()) return res;
    }
    return null;
  }

  /* ---------- MediaWiki (Wikipedia) ---------- */

  const WIKI_CLUTTER = [
    ".mw-editsection", "sup.reference", ".reference", ".navbox", ".vertical-navbox", ".navbox-styles",
    ".mw-jump-link", "#toc", ".toc", ".vector-toc", ".hatnote", ".dablink", ".noprint", ".mw-empty-elt",
    ".ambox", ".sistersitebox", ".catlinks", ".printfooter", ".mw-cite-backlink", "#siteSub", "#contentSub",
  ].join(", ");

  function readMediaWiki(doc, info) {
    const isWiki = q(doc, 'meta[name="generator"][content^="MediaWiki"]') || q(doc, "body.mediawiki");
    const content = q(doc, "#mw-content-text .mw-parser-output") || q(doc, "#mw-content-text");
    if (!isWiki || !content) return null;
    const title = firstText(doc, ["#firstHeading", "h1"]) || MD.cleanTitle(doc.title, info.site);
    const markdown = md(content, (n) => n.matches(WIKI_CLUTTER) || n.matches("table.infobox ~ style"));
    if (!markdown) return null;
    return { extractor: "mediawiki", title, markdown, meta: {} };
  }

  /* ---------- Discord (discord.js) ---------- */

  // Looked up at call time: discord.js is injected before this file.
  const discord = () =>
    typeof module !== "undefined" && module.exports ? require("./discord.js") : root.STCDiscord;

  function readDiscord(doc, info, opts) {
    const D = discord();
    return D ? D.read(doc, info, opts) : null;
  }

  /* ---------- entry points ---------- */

  const READERS = [
    { name: "amazon", read: readAmazon },
    { name: "youtube", read: readYouTube },
    { name: "hackernews", read: readHackerNews },
    { name: "steam-store", read: readSteamStore },
    { name: "steam-community", read: readSteamCommunity },
    { name: "twitter", read: readTwitter },
    { name: "bluesky", read: readBluesky },
    { name: "lemmy", read: readLemmy },
    { name: "discourse", read: readDiscourse },
    { name: "phpbb", read: readPhpBB },
    { name: "mediawiki", read: readMediaWiki },
    { name: "discord", read: readDiscord },
  ];

  /**
   * The first reader that recognises the page and finds content, or null.
   * Errors go to notes (array) and the next reader is tried.
   */
  function read(doc, info, opts, notes) {
    for (const r of READERS) {
      try {
        const res = r.read(doc, info, opts || {});
        if (res && res.markdown && res.markdown.trim()) return res;
      } catch (e) {
        if (notes) notes.push(r.name + " failed: " + ((e && e.message) || e));
      }
    }
    return null;
  }

  /** Page interaction before reading (YouTube transcript). -> { transcript } */
  async function prepare(doc, info) {
    const i = info || { url: doc.URL, site: (doc.location && doc.location.hostname) || "" };
    if (isYouTubeWatch(i)) return { transcript: await prepareYouTube(doc) };
    return {};
  }

  const api = {
    READERS,
    read,
    prepare,
    prepareYouTube,
    transcriptSegments,
    readYouTube,
    readHackerNews,
    readLemmy,
    readSteamStore,
    readSteamCommunity,
    readDiscourse,
    readPhpBB,
    readTwitter,
    readBluesky,
    readMediaWiki,
    readDiscord,
    readAmazon,
    readAmazonProduct,
    readAmazonOrders,
    readAmazonOrderDetails,
    readAmazonSearch,
    readAmazonReviews,
    readAmazonCart,
    readAmazonWishlist,
    readAmazonCaptcha,
    renderItem,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCSites = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
