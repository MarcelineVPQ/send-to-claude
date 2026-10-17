"use strict";

// Site readers on hand-written fixtures. The fixtures follow each site's
// markup as known from memory; they are NOT verified against the live sites.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const X = require("../extension/extract.js");
const S = require("../extension/sites.js");

function load(name, url) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", name + ".html"), "utf8");
  return new JSDOM(html, { url }).window.document;
}

function inline(html, url) {
  return new JSDOM("<!doctype html><html><head><title>T</title></head><body>" + html + "</body></html>", { url }).window.document;
}

/* ---------- YouTube ---------- */

const YT = "https://www.youtube.com/watch?v=abc123";

/** Like YouTube: clicking "Show transcript" fills the panel shortly after. */
function wireTranscript(doc, delay) {
  doc.getElementById("show-transcript").addEventListener("click", () => {
    setTimeout(() => {
      const box = doc.getElementById("segments-container");
      const header = doc.createElement("ytd-transcript-section-header-renderer");
      header.textContent = "Intro";
      box.appendChild(header);
      for (const [ts, t] of [["0:00", "Hi, welcome back."], ["0:04", "Today: hue shifting."], ["1:02:03", "Thanks for watching."]]) {
        const seg = doc.createElement("ytd-transcript-segment-renderer");
        seg.innerHTML = '<div class="segment"><div class="segment-start-offset"><div class="segment-timestamp">' + ts +
          '</div></div><yt-formatted-string class="segment-text">' + t + "</yt-formatted-string></div>";
        box.appendChild(seg);
      }
    }, delay);
  });
}

test("youtube: prepare clicks the page's own Show transcript and waits for segments", async () => {
  const doc = load("youtube", YT);
  wireTranscript(doc, 50);
  assert.equal(S.transcriptSegments(doc).length, 0);
  const prep = await S.prepare(doc);
  assert.deepEqual(prep, { transcript: "opened" });
  const cap = X.capture(doc, { transcript: prep.transcript });
  assert.equal(cap.extractor, "youtube");
  assert.equal(cap.title, "Pixel art shading in 10 minutes");
  assert.equal(cap.meta.channel, "Sprite Lab");
  assert.equal(cap.meta.transcript_segments, 3);
  assert.match(cap.markdown, /\*\*Sprite Lab\*\* · 48K views 3 months ago/);
  assert.match(cap.markdown, /## Description\n\nLearn hue shifting and \[Lospec\]\(https:\/\/lospec\.com\/\) palettes\./);
  assert.doesNotMatch(cap.markdown, /utm_source|\.\.\.more/);
  assert.match(cap.markdown, /## Transcript\n\n### Intro\n\n\[0:00\] Hi, welcome back\.\n\[0:04\] Today: hue shifting\.\n\[1:02:03\] Thanks for watching\./);
  assert.match(cap.markdown, /\*2 comments loaded \(page says: 1,204 Comments\)\*/);
  assert.match(cap.markdown, /^\*\*@ann\*\* · 2 months ago · 312 likes$/m);
  assert.match(cap.markdown, /^> \*\*@spritelab\*\* · 2 months ago · 40 likes$/m);
  assert.match(cap.markdown, /^> Glad it helped!$/m);
});

test("youtube: no transcript button -> says so; transcript already open -> 'present'", async () => {
  const doc = load("youtube", YT);
  doc.querySelector("ytd-video-description-transcript-section-renderer").remove();
  const prep = await S.prepare(doc);
  assert.equal(prep.transcript, "no-button");
  const cap = X.capture(doc, { transcript: prep.transcript });
  assert.match(cap.markdown, /\*No transcript on the page \(no-button\)\.\*/);
  const doc2 = load("youtube", YT);
  wireTranscript(doc2, 0);
  doc2.getElementById("show-transcript").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await S.prepare(doc2)).transcript, "present");
});

test("youtube: a transcript that never loads times out", async () => {
  const doc = load("youtube", YT);
  assert.equal(await S.prepareYouTube(doc, 200), "timeout");
});

test("youtube: unknown segment markup still finds the timestamp leaf", () => {
  const doc = inline(
    '<ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript"><transcript-segment-view-model><div><span>2:05</span></div><div><span>New layout text</span></div></transcript-segment-view-model></ytd-engagement-panel-section-list-renderer>',
    YT
  );
  assert.deepEqual(S.transcriptSegments(doc), [{ ts: "2:05", text: "New layout text" }]);
});

test("youtube: channel pages and the home page use the generic extractor", () => {
  const doc = inline("<main><p>" + "Channel about text. ".repeat(20) + "</p></main>", "https://www.youtube.com/@spritelab");
  assert.equal(X.capture(doc).extractor, "generic-main");
});

/* ---------- Hacker News ---------- */

test("hackernews: story, link, text and comment tree by indent", () => {
  const cap = X.capture(load("hackernews", "https://news.ycombinator.com/item?id=4100"));
  assert.equal(cap.extractor, "hackernews");
  assert.equal(cap.title, "Show HN: A tiny sprite editor");
  assert.match(cap.markdown, /^87 points · by pixeldev · 4 hours ago · 2026-10-15T08:00:00$/m);
  assert.match(cap.markdown, /^Link: <https:\/\/sprites\.example\.dev\/>$/m);
  assert.match(cap.markdown, /I built this over a weekend\.\n\nFeedback welcome\./);
  assert.match(cap.markdown, /\*3 comments loaded of 23\*/);
  assert.match(cap.markdown, /^\*\*alice\*\* · 3 hours ago\n\nNice! Does it support \*palettes\*\?$/m);
  assert.match(cap.markdown, /^> \*\*pixeldev\*\* · 3 hours ago$/m);
  assert.match(cap.markdown, /^> > \*\*bob\*\* · 2 hours ago$/m, "depth from the spacer width when indent is missing");
  assert.doesNotMatch(cap.markdown, /\breply\b/);
});

test("hackernews: front page (no item) falls back to generic", () => {
  const doc = inline('<table><tr class="athing submission"><td><span class="titleline"><a href="x">A story</a></span></td></tr></table>', "https://news.ycombinator.com/news");
  assert.match(X.capture(doc).extractor, /^generic-/);
});

/* ---------- Lemmy ---------- */

test("lemmy: post, body and nested comments", () => {
  const cap = X.capture(load("lemmy", "https://lemmy.world/post/123"));
  assert.equal(cap.extractor, "lemmy");
  assert.equal(cap.title, "Favourite dithering patterns?");
  assert.match(cap.markdown, /^\*\*pixelart\*\* · by marcy · 42 points · 2026-10-14T10:00:00Z$/m);
  assert.match(cap.markdown, /Bayer or \*\*blue noise\*\*\?/);
  assert.match(cap.markdown, /^\*\*ditherfan\*\* · 12 points · 2026-10-14T11:00:00Z$/m);
  assert.match(cap.markdown, /^> \*\*marcy\*\* · 5 points$/m);
  assert.match(cap.markdown, /^> Agreed\.$/m);
  assert.match(cap.markdown, /^\*\*noise\*\* · 3 points$/m);
  assert.equal(cap.meta.comments_loaded, 3);
});

/* ---------- Steam ---------- */

test("steam store: title, facts, review summary, tags, description", () => {
  const cap = X.capture(load("steam-store", "https://store.steampowered.com/app/4242/Star_Rally/"));
  assert.equal(cap.extractor, "steam-store");
  assert.equal(cap.title, "Star Rally");
  assert.match(cap.markdown, /- Developer: 42 Pixel Studios\n- Released: 15 Oct, 2026\n- Price: \$14\.99/);
  assert.match(cap.markdown, /- \*\*Recent Reviews\*\* · Very Positive · 120 reviews · 92% of the 120 user reviews/);
  assert.match(cap.markdown, /- \*\*All Reviews\*\* · Very Positive · 2,431 reviews/);
  assert.match(cap.markdown, /## Tags\n\nCo-op, Pixel Graphics, Shooter/);
  assert.deepEqual(cap.meta.tags, ["Co-op", "Pixel Graphics", "Shooter"]);
  assert.match(cap.markdown, /## Summary\n\nA fast co-op shooter/);
  assert.match(cap.markdown, /## About This Game\n\nScavenge, build and \*\*survive\*\*\.\n\n- Drop-in co-op/);
});

test("steam: a user review", () => {
  const cap = X.capture(load("steam-review", "https://steamcommunity.com/id/marcy/recommended/4242/"));
  assert.equal(cap.extractor, "steam-review");
  assert.equal(cap.title, "Recommended · Star Rally");
  assert.match(cap.markdown, /^\*\*marcy\*\* · 35\.2 hrs on record · Posted: 14 October$/m);
  assert.match(cap.markdown, /Great co-op\. {2}\nThe \*\*scrap\*\* economy is clever\./);
});

test("steam: app hub reviews list", () => {
  const doc = inline(
    '<div class="apphub_AppName">Star Rally</div><div class="apphub_Card"><div class="apphub_CardContentAuthorName"><a href="#">ann</a></div>' +
      '<div class="title">Recommended</div><div class="hours">12.0 hrs on record</div><div class="apphub_CardTextContent"><div class="date_posted">Posted: 1 Oct</div>Fun with friends.</div></div>',
    "https://steamcommunity.com/app/4242/reviews/"
  );
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "steam-reviews");
  assert.match(cap.markdown, /^\*\*ann\*\* · Recommended · 12\.0 hrs on record · Posted: 1 Oct\n\nFun with friends\.$/m);
});

test("steam: discussion thread with replies", () => {
  const cap = X.capture(load("steam-discussion", "https://steamcommunity.com/app/4242/discussions/0/123456/"));
  assert.equal(cap.extractor, "steam-discussion");
  assert.equal(cap.title, "Co-op desync?");
  assert.match(cap.markdown, /^\*\*op_player\*\* · 14 Oct @ 9:00pm\n\nAnyone else seeing desync/m);
  assert.match(cap.markdown, /^\*\*dev_42ps\*\* · 15 Oct @ 8:00am\n\nFixed in 1\.0\.3, \[patch notes\]\(https:\/\/example\.com\/notes\)\.$/m);
  assert.match(cap.markdown, /\*2 posts loaded \(this page\)\*/);
});

/* ---------- Discourse ---------- */

test("discourse: topic posts with author, number, time and reply-to", () => {
  const cap = X.capture(load("discourse", "https://forum.example.com/t/best-palette/77"));
  assert.equal(cap.extractor, "discourse");
  assert.equal(cap.title, "Best palette for night scenes?");
  assert.match(cap.markdown, /^\*\*Help\*\*$/m);
  assert.match(cap.markdown, /^\*\*nightowl\*\* · #1 · 2025-10-15T03:46:40\.000Z\n\nLooking for \*cold\* palettes\.$/m);
  assert.match(cap.markdown, /^\*\*ramp\*\* · #2 · 2025-10-15T04:46:40\.000Z · reply to nightowl$/m);
});

test("discourse: crawler (no-JS) markup", () => {
  const doc = inline(
    '<div id="data-discourse-setup"></div><h1>Crawler topic</h1><div class="topic-body crawler-post" itemprop="comment"><div class="crawler-post-meta"><span class="creator" itemprop="author"><a href="/u/a"><span itemprop="name">alpha</span></a></span>' +
      '<time itemprop="datePublished" datetime="2026-10-01T00:00:00Z">Oct 1</time><span itemprop="position" content="1"></span></div><div class="post" itemprop="text"><p>Crawler body.</p></div></div>',
    "https://forum.example.com/t/crawler/1"
  );
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "discourse");
  assert.match(cap.markdown, /^\*\*alpha\*\* · #1 · 2026-10-01T00:00:00Z\n\nCrawler body\.$/m);
});

/* ---------- phpBB ---------- */

test("phpbb: posts with author, subject, time; signature left out", () => {
  const cap = X.capture(load("phpbb", "https://board.example.org/viewtopic.php?t=9"));
  assert.equal(cap.extractor, "phpbb");
  assert.equal(cap.title, "Sprite scaling question");
  assert.match(cap.markdown, /^Board index › Techniques$/m);
  assert.match(cap.markdown, /^\*\*pixelpusher\*\* · Sprite scaling question · 2026-10-14T18:00:00\+00:00\n\nNearest neighbour or \*\*xBR\*\*\?$/m);
  assert.match(cap.markdown, /^\*\*ModMarcy\*\* · Re: Sprite scaling question · 2026-10-14T19:30:00\+00:00$/m);
  assert.match(cap.markdown, /^> \*pixelpusher wrote:\*Nearest neighbour or xBR\?$/m);
  assert.doesNotMatch(cap.markdown, /my sig/);
});

/* ---------- X / Twitter ---------- */

test("x: thread posts with handle, time, stats, image and quote", () => {
  const cap = X.capture(load("x-thread", "https://x.com/marcy/status/111"));
  assert.equal(cap.extractor, "twitter");
  assert.equal(cap.title, "Marcy: New sprite sheet is up: example.com/sheet");
  assert.match(cap.markdown, /^\*\*Marcy · @marcy\*\* · 2026-10-15T07:00:00\.000Z · this post · 12 replies, 30 reposts, 410 likes, 9000 views · <https:\/\/x\.com\/marcy\/status\/111>$/m);
  assert.match(cap.markdown, /!\[A sprite sheet of a robot\]\(https:\/\/pbs\.twimg\.com\/media\/X1\.png\?format=png&name=small\)/);
  assert.match(cap.markdown, /^\*\*Ann · @ann\*\* · 2026-10-15T08:00:00\.000Z · <https:\/\/x\.com\/ann\/status\/222>\n\nLove the walk cycle\n\n> Quoted: quoted text here$/m);
});

/* ---------- Bluesky ---------- */

test("bluesky: thread items with handle, time and images", () => {
  const cap = X.capture(load("bluesky", "https://bsky.app/profile/marcy.bsky.social/post/3k1"));
  assert.equal(cap.extractor, "bluesky");
  assert.match(cap.markdown, /^\*\*Marcy · @marcy\.bsky\.social\*\* · October 15, 2026 at 9:00 AM · <https:\/\/bsky\.app\/profile\/marcy\.bsky\.social\/post\/3k1>$/m);
  assert.match(cap.markdown, /Shading test, which one reads better\?\n\n!\[Two shaded spheres\]\(https:\/\/cdn\.bsky\.app\/img\/feed_thumbnail\/plain\/did:plc:x\/abc@jpeg\)/);
  assert.match(cap.markdown, /^\*\*Ann · @ann\.bsky\.social\*\* · October 15, 2026 at 9:30 AM/m);
});

/* ---------- MediaWiki ---------- */

test("wikipedia: edit links, citation markers, TOC, hatnotes and navboxes dropped; cell lists joined", () => {
  const cap = X.capture(load("wikipedia", "https://en.wikipedia.org/wiki/Pixel_art"));
  assert.equal(cap.extractor, "mediawiki");
  assert.equal(cap.title, "Pixel art");
  const md = cap.markdown;
  assert.match(md, /^\*\*Pixel art\*\* is a form of digital art drawn at the pixel level\.$/m);
  assert.match(md, /^## History$/m);
  assert.match(md, /Early \[video games\]\(https:\/\/en\.wikipedia\.org\/wiki\/Video_game\) used it\./);
  assert.match(md, /^\| 1980s \| NES; C64 \|$/m);
  assert.doesNotMatch(md, /\[edit\]|\bedit\b|\[1\]|Contents|For the album|navbox|Jump to content|From Wikipedia|utm_/);
});

/* ---------- fallbacks ---------- */

test("a reader that throws is noted and the generic extractor runs", () => {
  const doc = inline("<article><p>" + "Plain article text. ".repeat(20) + "</p></article>", "https://news.ycombinator.com/item?id=1");
  const hn = S.READERS.find((r) => r.name === "hackernews");
  const orig = hn.read;
  hn.read = () => {
    throw new Error("boom");
  };
  try {
    const cap = X.capture(doc);
    assert.equal(cap.extractor, "generic-article");
    assert.match(cap.meta.extractor_notes, /hackernews failed: boom/);
  } finally {
    hn.read = orig;
  }
});

test("selection still wins over site readers", () => {
  const doc = load("hackernews", "https://news.ycombinator.com/item?id=4100");
  const cap = X.capture(doc, { selectionText: "just this" });
  assert.equal(cap.extractor, "selection");
});
