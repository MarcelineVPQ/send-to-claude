/*
 * sites.js - site readers: YouTube watch pages (with the transcript),
 * Hacker News, Lemmy, Steam (store, reviews, discussions), Discourse,
 * phpBB, X/Twitter, Bluesky and MediaWiki (Wikipedia). Each reader turns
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

  /* ---------- Amazon product pages ---------- */

  function readAmazon(doc, info) {
    if (!hostIs(info.site, /(^|\.)amazon\.[a-z.]+$/i)) return null;
    const title = firstText(doc, ["#productTitle", "#title"]);
    if (!title) return null; // not a product page: generic reader
    const asinMatch = (info.url || "").match(/\/dp\/([A-Z0-9]{10})/i);
    const asin = attr(q(doc, "#ASIN, input[name='ASIN']"), "value") || (asinMatch ? asinMatch[1] : "");
    const link = asin ? "https://" + info.site + "/dp/" + asin : info.url;
    const price = firstText(doc, [
      "#corePrice_feature_div .a-price .a-offscreen", "#corePriceDisplay_desktop_feature_div .a-price .a-offscreen",
      "#apex_desktop .a-price .a-offscreen", "#price_inside_buybox", "#priceblock_ourprice", ".a-price .a-offscreen",
    ]);
    const listPrice = firstText(doc, ["#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen", ".basisPrice .a-offscreen"]);
    const rating = (attr(q(doc, "#acrPopover"), "title") || firstText(doc, ["#acrPopover .a-icon-alt", "[data-hook='rating-out-of-text']"])).trim();
    const ratings = firstText(doc, ["#acrCustomerReviewText"]);
    const byline = firstText(doc, ["#bylineInfo"]);
    const avail = firstText(doc, ["#availability"]);
    const delivery = firstText(doc, ["#mir-layout-DELIVERY_BLOCK", "#deliveryBlockMessage"]);
    const seller = firstText(doc, ["#merchantInfoFeature_feature_div .offer-display-feature-text", "#sellerProfileTriggerId", "#merchant-info"]);
    const used = firstText(doc, ["#usedBuySection", "#usedAccordionRow .a-accordion-row"]);
    const others = firstText(doc, ["#dynamic-aod-ingress-box", "#olpLinkWidget_feature_div", "[data-csa-c-content-id='odf-desktop-other-sellers']"]);
    const badges = [firstText(doc, ["#acBadge_feature_div .ac-badge-text-primary", "#acBadge_feature_div"]), firstText(doc, ["#social-proofing-faceout-title-tk_bought"])].filter(Boolean);

    const out = [];
    out.push(joinMeta([byline, asin ? "ASIN " + asin : ""]));
    out.push("Link: <" + link + ">");
    const facts = [
      ["Price", price + (listPrice && listPrice !== price ? " (list " + listPrice + ")" : "")],
      ["Rating", joinMeta([rating, ratings])],
      ["Availability", avail],
      ["Delivery", delivery],
      ["Sold by", seller],
      ["Used", used],
      ["Other sellers", others],
      ["Badges", badges.join(" · ")],
    ].filter((f) => f[1] && f[1].trim());
    if (facts.length) out.push(facts.map((f) => "- **" + f[0] + ":** " + f[1].replace(/\s+/g, " ").trim()).join("\n"));

    const variants = qa(doc, "#twister .a-row, #inline-twister-row-color_name, #inline-twister-row-size_name, #inline-twister-row-style_name")
      .map((r) => text(r)).filter((t) => t && t.length < 200);
    if (variants.length) out.push("## Options\n\n" + variants.map((v) => "- " + v).join("\n"));

    const bullets = qa(doc, "#feature-bullets li, #featurebullets_feature_div li").map((li) => text(li)).filter(Boolean);
    if (bullets.length) out.push("## About this item\n\n" + bullets.map((b) => "- " + b).join("\n"));

    const desc = q(doc, "#productDescription") || q(doc, "#bookDescription_feature_div");
    if (desc && text(desc)) out.push("## Description\n\n" + md(desc));

    const specRows = qa(doc, "#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productOverview_feature_div tr, #poExpander tr")
      .map((tr) => [text(q(tr, "th, td:first-child")), text(q(tr, "td:last-child"))])
      .filter((r) => r[0] && r[1] && r[0] !== r[1]);
    const detailBullets = qa(doc, "#detailBullets_feature_div li").map((li) => text(li).replace(/\s*:\s*/, ": ")).filter(Boolean);
    const specs = specRows.map((r) => "- **" + r[0].replace(/[‎‏]/g, "") + ":** " + r[1].replace(/[‎‏]/g, ""))
      .concat(detailBullets.map((d) => "- " + d.replace(/[‎‏]/g, "")));
    if (specs.length) out.push("## Details\n\n" + Array.from(new Set(specs)).join("\n"));

    const summary = firstText(doc, ["[data-hook='cr-insights-widget-summary']", "#product-summary"]);
    if (summary) out.push("## Customers say\n\n" + summary);

    const reviews = qa(doc, "[data-hook='review']").map((r) => ({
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
    if (reviews.length) out.push(section("Reviews", reviews, reviews.length + " reviews loaded on the page"));

    return {
      extractor: "amazon",
      title,
      markdown: out.filter(Boolean).join("\n\n"),
      meta: { asin, price: price || undefined, rating: rating || undefined, reviews_loaded: reviews.length },
    };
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
    readAmazon,
    renderItem,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCSites = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
