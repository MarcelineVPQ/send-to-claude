"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const X = require("../extension/extract.js");
const M = require("../extension/md.js");

function load(name, url) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", name + ".html"), "utf8");
  return new JSDOM(html, { url }).window.document;
}

const SHREDDIT_URL = "https://www.reddit.com/r/PixelArt/comments/abc123/best_way/";
const OLD_URL = "https://old.reddit.com/r/PixelArt/comments/abc123/best_way/";
const ARTICLE_URL = "https://blog.example.com/posts/sprites";

/* ---------- shreddit ---------- */

test("shreddit: post fields, body and comment counts", () => {
  const cap = X.capture(load("shreddit", SHREDDIT_URL));
  assert.equal(cap.extractor, "reddit-shreddit");
  assert.equal(cap.title, "Best way to learn pixel art?");
  assert.equal(cap.meta.comments_loaded, 4);
  assert.equal(cap.meta.comments_total, 57);
  assert.match(cap.markdown, /\*\*r\/PixelArt\*\* · u\/pixel_marcy · 1234 points · 57 comments/);
  assert.match(cap.markdown, /I have been \*\*drawing\*\* for a year\./);
  assert.match(cap.markdown, /- Tried \[Lospec\]\(https:\/\/lospec\.com\/\)/);
  assert.match(cap.markdown, /\*4 comments loaded of 57\*/);
  assert.doesNotMatch(cap.markdown, /Share|Popular|tracking/);
});

test("shreddit: comments nest by depth as quotes", () => {
  const md = X.capture(load("shreddit", SHREDDIT_URL)).markdown;
  assert.match(md, /^\*\*u\/alice\*\* \(250 points\)$/m);
  assert.match(md, /^> \*\*u\/bob\*\* \(40 points\)$/m);
  assert.match(md, /^> Second paragraph from bob\.$/m);
  assert.match(md, /^> > \*\*u\/carol\*\* \(-3 points\)$/m);
  assert.match(md, /^> > Hard disagree\.$/m);
  assert.match(md, /^\*\*u\/dave\*\* \(12 points\)$/m);
  // A parent's body must not swallow its replies.
  const alice = md.slice(md.indexOf("**u/alice**"), md.indexOf("**u/bob**"));
  assert.doesNotMatch(alice, /Agreed|Hard disagree/);
  // Order follows the DOM.
  const order = ["u/alice", "u/bob", "u/carol", "u/dave"].map((a) => md.indexOf(a));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // Relative links become absolute.
  assert.match(md, /\[the wiki\]\(https:\/\/www\.reddit\.com\/r\/PixelArt\/wiki\)/);
});

test("shreddit: link post shows its outbound link", () => {
  const cap = X.capture(load("shreddit-link", "https://www.reddit.com/r/gamedev/comments/zzz/cool_tool/"));
  assert.equal(cap.extractor, "reddit-shreddit");
  assert.match(cap.markdown, /Link: <https:\/\/example\.com\/tool>/);
  assert.match(cap.markdown, /\*0 comments loaded of 0\*/);
});

test("renderComment indents every line to its depth", () => {
  const out = X.renderComment({ depth: 3, author: "x", score: "1", body: "a\n\nb" });
  assert.equal(out, "> > > **u/x** (1 point)\n> > >\n> > > a\n> > >\n> > > b");
  const hidden = X.renderComment({ depth: 0, author: "y", score: null, body: "" });
  assert.equal(hidden, "**u/y** (score hidden)\n\n*[no text]*");
});

/* ---------- old reddit ---------- */

test("old reddit: post and nested comments", () => {
  const cap = X.capture(load("old-reddit", OLD_URL));
  assert.equal(cap.extractor, "reddit-old");
  assert.equal(cap.title, "Best way to learn pixel art?");
  assert.equal(cap.meta.comments_loaded, 4);
  assert.equal(cap.meta.comments_total, 57);
  const md = cap.markdown;
  assert.match(md, /I have been drawing for a year\./);
  assert.match(md, /^\*\*u\/alice\*\* \(250 points\)$/m);
  assert.match(md, /^> \*\*u\/bob\*\* \(40 points\)$/m);
  assert.match(md, /^> > \*\*u\/carol\*\* \(-3 points\)$/m);
  assert.match(md, /^\*\*u\/dave\*\* \(12 points\)$/m);
  assert.doesNotMatch(md, /load more comments|Sidebar stuff/);
  assert.doesNotMatch(md, /^Link:/m, "self posts have no outbound link");
});

test("old design served on www.reddit.com uses the old-reddit extractor", () => {
  const cap = X.capture(load("old-reddit", SHREDDIT_URL));
  assert.equal(cap.extractor, "reddit-old");
});

/* ---------- generic ---------- */

test("generic: picks the article and converts structure", () => {
  const cap = X.capture(load("article", ARTICLE_URL));
  assert.equal(cap.extractor, "generic-article");
  const md = cap.markdown;
  assert.match(md, /^# How Sprites Work$/m);
  assert.match(md, /^## Steps$/m);
  assert.match(md, /Sprites are \*\*small images\*\* drawn \*many times\*\./);
  assert.match(md, /\[the docs\]\(https:\/\/blog\.example\.com\/docs\/sprites\)/);
  assert.match(md, /^1\. Load the sheet\n2\. Pick a frame\n {3}- by index\n {3}- by name$/m);
  assert.match(md, /^> Pixels are honest\.$/m);
  assert.match(md, /```js\nconst frame = sheet\[3\];\nif \(frame\) draw\(frame\);\n```/);
  assert.match(md, /Inline `draw\(\)` call\./);
  assert.match(md, /!\[A sprite sheet\]\(https:\/\/blog\.example\.com\/img\/sheet\.png\)/);
  assert.match(md, /\| Size \| Use \|\n\| --- \| --- \|\n\| 16x16 \| Items \|\n\| 32x32 \| Characters \\\| NPCs \|/);
});

test("generic: strips chrome, hidden elements, forms and scripts", () => {
  const md = X.capture(load("article", ARTICLE_URL)).markdown;
  for (const junk of [
    "Home", "About", "Subscribe", "Secret hidden", "Invisible inline", "Aria hidden",
    "Form text", "Search", "console.log", "Share this article", "Copyright", "color:red",
  ]) {
    assert.ok(!md.includes(junk), "should not contain: " + junk);
  }
  assert.match(md, /By Marcy/, "the article's own header is kept");
});

test("fallback: reddit host with no reddit markup uses generic", () => {
  const cap = X.capture(load("article", "https://www.reddit.com/settings/"));
  assert.equal(cap.extractor, "generic-article");
  assert.match(cap.markdown, /How Sprites Work/);
});

test("fallback: a throwing site extractor falls back to generic and notes it", () => {
  const doc = load("shreddit", SHREDDIT_URL);
  const orig = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (sel) => {
    if (sel === "shreddit-post" || sel === ".thing.link") throw new Error("boom");
    return orig(sel);
  };
  const cap = X.capture(doc);
  assert.match(cap.extractor, /^generic-/);
  assert.match(cap.meta.extractor_notes, /extractShreddit failed: boom/);
});

test("generic: short page falls back to body", () => {
  const doc = new JSDOM("<html><head><title>Tiny</title></head><body><p>Just this.</p></body></html>", {
    url: "https://tiny.example/",
  }).window.document;
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "generic-body");
  assert.equal(cap.markdown, "Just this.");
});

/* ---------- selection ---------- */

test("selection: only the selected content is sent", () => {
  const doc = load("article", ARTICLE_URL);
  const range = doc.createRange();
  const list = doc.querySelector("ol");
  range.selectNodeContents(list);
  doc.getSelection().addRange(range);
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "selection");
  assert.equal(cap.title, "How Sprites Work | Example Blog");
  assert.match(cap.markdown, /Load the sheet/);
  assert.match(cap.markdown, /- by index/);
  assert.doesNotMatch(cap.markdown, /Sprites are|Pixels are honest/);
});

test("selection: works on reddit too, and inside text nodes", () => {
  const doc = load("shreddit", SHREDDIT_URL);
  const p = doc.querySelector('[slot="comment"] p');
  const range = doc.createRange();
  range.setStart(p.firstChild, 6);
  range.setEnd(p.firstChild, 10);
  doc.getSelection().addRange(range);
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "selection");
  assert.equal(cap.markdown, "with");
});

test("selection: falls back to menu selectionText when the DOM has none", () => {
  const cap = X.capture(load("article", ARTICLE_URL), { selectionText: "  from the menu  " });
  assert.equal(cap.extractor, "selection");
  assert.equal(cap.markdown, "from the menu");
});

test("selection inside <pre> keeps a code fence", () => {
  const doc = load("article", ARTICLE_URL);
  const code = doc.querySelector("pre code").firstChild;
  const range = doc.createRange();
  range.setStart(code, 0);
  range.setEnd(code, code.length);
  doc.getSelection().addRange(range);
  const cap = X.capture(doc);
  assert.match(cap.markdown, /^```\nconst frame = sheet\[3\];\nif \(frame\) draw\(frame\);\n```$/);
});

/* ---------- md helpers ---------- */

test("front matter: fields, quoting and order", () => {
  const cap = X.capture(load("shreddit", SHREDDIT_URL));
  const doc = M.buildDocument(cap, "2026-10-15T12:00:00.000Z");
  const fm = doc.split("\n---\n")[0] + "\n---";
  assert.ok(doc.startsWith("---\nsource: \"" + SHREDDIT_URL + "\"\n"));
  assert.match(fm, /^title: "Best way to learn pixel art\?"$/m);
  assert.match(fm, /^site: "www\.reddit\.com"$/m);
  assert.match(fm, /^captured_at: "2026-10-15T12:00:00\.000Z"$/m);
  assert.match(fm, /^extractor: "reddit-shreddit"$/m);
  assert.match(fm, /^comments_loaded: 4$/m);
  assert.match(doc, /\n---\n\n# Best way to learn pixel art\?\n\n/);

  const tricky = M.frontMatter({ title: 'He said "hi"\nnew: line', empty: "", gone: null, n: 3 });
  assert.equal(tricky, '---\ntitle: "He said \\"hi\\"\\nnew: line"\nn: 3\n---');
});

test("front matter: no duplicate H1 when content has its own", () => {
  const doc = M.buildDocument({ title: "T", url: "u", site: "s", extractor: "e", markdown: "# Real\n\nx" }, "now");
  assert.ok(doc.endsWith("---\n\n# Real\n\nx\n"));
});

test("slugify sanitises titles", () => {
  assert.equal(M.slugify("Best way to learn pixel art? : r/PixelArt"), "best-way-to-learn-pixel-art-r-pixelart");
  assert.equal(M.slugify("Crème brûlée / naïve café"), "creme-brulee-naive-cafe");
  assert.equal(M.slugify("../../etc/passwd"), "etc-passwd");
  assert.equal(M.slugify('a<b>c:"d"|e?*f\\g'), "a-b-c-d-e-f-g");
  assert.equal(M.slugify("日本語のみ"), "page");
  assert.equal(M.slugify(""), "page");
  assert.equal(M.slugify(null), "page");
  const long = M.slugify("word ".repeat(40));
  assert.ok(long.length <= 60 && !long.endsWith("-"), long);
  assert.equal(M.slugify("x".repeat(100)).length, 60);
});

test("makeFilename: inbox folder, local timestamp, slug", () => {
  const d = new Date(2026, 9, 5, 7, 3); // local time 2026-10-05 07:03
  assert.equal(M.makeFilename("Hello, World!", d), "claude-inbox/2026-10-05-0703-hello-world.md");
  assert.equal(M.makeFilename("", d), "claude-inbox/2026-10-05-0703-page.md");
  assert.match(M.makeFilename("../../evil", d), /^claude-inbox\/[0-9-]+-evil\.md$/);
});

test("md: inline code with backticks, links equal to their text, skipped data images", () => {
  const doc = new JSDOM(
    '<p>Use <code>a`b</code> and <a href="https://x.dev/">https://x.dev/</a> <img src="data:image/png;base64,AAAA" alt="dot"></p>',
    { url: "https://x.dev/" }
  ).window.document;
  assert.equal(M.htmlToMarkdown(doc.body), "Use ``a`b`` and <https://x.dev/> [image: dot]");
});

test("generic: utm_* stripped from links and images; lists in table cells joined with '; '", () => {
  const doc = new JSDOM(
    '<!doctype html><html><head><title>T</title></head><body><main><p>' + "Words here. ".repeat(30) +
      '<a href="https://shop.example.com/p?id=7&utm_source=news&UTM_Medium=mail#top">product</a>' +
      '<img alt="pic" src="https://img.example.com/a.png?utm_campaign=x"></p>' +
      "<table><tr><th>K</th><th>V</th></tr><tr><td>x</td><td><ol><li>one</li><li>two</li></ol></td></tr></table></main></body></html>",
    { url: "https://blog.example.com/" }
  ).window.document;
  const md = X.capture(doc).markdown;
  assert.match(md, /\[product\]\(https:\/\/shop\.example\.com\/p\?id=7#top\)/);
  assert.match(md, /!\[pic\]\(https:\/\/img\.example\.com\/a\.png\)/);
  assert.match(md, /^\| x \| one; two \|$/m);
});

test("generic: a page of several articles (search results) keeps every one", () => {
  const items = [1, 2, 3, 4]
    .map((n) => `<article><h2><a href="https://site${n}.example/page">Result ${n} title</a></h2><p>Snippet ${n}: some words about trigger effects that make this result long enough.</p></article>`)
    .join("");
  const html = `<html><body><header><form role="search"><input value="ds5 trigger lab"></form></header><main><section>${items}</section></main><footer>Footer stuff</footer></body></html>`;
  const cap = X.capture(new JSDOM(html, { url: "https://duckduckgo.com/?q=ds5+trigger+lab" }).window.document);
  assert.equal(cap.extractor, "generic-list");
  for (const n of [1, 2, 3, 4]) {
    assert.match(cap.markdown, new RegExp(`\\[Result ${n} title\\]\\(https://site${n}\\.example/page\\)`));
    assert.match(cap.markdown, new RegExp(`Snippet ${n}:`));
  }
  assert.doesNotMatch(cap.markdown, /Footer stuff/);
});
