"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const C = require("../extension/capture.js");
const M = require("../extension/md.js");

const DATE = new Date(2026, 9, 15, 9, 5);

/* ---------- tiling and caps ---------- */

test("planCapture: short page is one tile at the screen's ratio", () => {
  const p = C.planCapture({ x: 0, y: 0, width: 1280, height: 900 }, { dpr: 2 });
  assert.equal(p.scale, 2);
  assert.deepEqual(p.tiles, [{ x: 0, y: 0, width: 1280, height: 900 }]);
  assert.equal(p.truncated, false);
});

test("planCapture: tall page splits into tiles of at most 4000 px that cover it exactly", () => {
  const p = C.planCapture({ x: 0, y: 0, width: 1000, height: 9500 }, { dpr: 1 });
  assert.equal(p.scale, 1);
  assert.deepEqual(
    p.tiles.map((t) => [t.y, t.height]),
    [[0, 4000], [4000, 4000], [8000, 1500]]
  );
  for (const t of p.tiles) assert.ok(t.height <= 4000);
  assert.equal(p.tiles.reduce((s, t) => s + t.height, 0), 9500);
  assert.equal(p.truncated, false);
});

test("planCapture: total height capped at 30000 px and marked truncated", () => {
  const p = C.planCapture({ x: 0, y: 0, width: 1000, height: 52000 }, { dpr: 1 });
  assert.equal(p.truncated, true);
  assert.equal(p.truncatedHeight, true);
  assert.equal(p.truncatedWidth, false);
  assert.equal(p.captured.height, 30000);
  assert.equal(p.requested.height, 52000);
  const last = p.tiles[p.tiles.length - 1];
  assert.equal(last.y + last.height, 30000);
  assert.equal(p.tiles.length, 8);
});

test("planCapture: tiles start at the area's own offset", () => {
  const p = C.planCapture({ x: 40, y: 12000, width: 600, height: 5000 }, { dpr: 1 });
  assert.deepEqual(p.tiles, [
    { x: 40, y: 12000, width: 600, height: 4000 },
    { x: 40, y: 16000, width: 600, height: 1000 },
  ]);
});

test("planCapture: scale capped at 2, dropped to 1x for huge areas, tiles kept under the pixel budget", () => {
  assert.equal(C.planCapture({ x: 0, y: 0, width: 800, height: 600 }, { dpr: 3 }).scale, 2);
  const big = C.planCapture({ x: 0, y: 0, width: 1920, height: 20000 }, { dpr: 2 });
  assert.equal(big.scale, 1);
  const mid = C.planCapture({ x: 0, y: 0, width: 1920, height: 4000 }, { dpr: 2 });
  assert.equal(mid.scale, 2);
  for (const t of mid.tiles) {
    assert.ok(t.width * t.height * mid.scale * mid.scale <= C.LIMITS.maxTilePixels, "tile within pixel budget");
  }
  assert.ok(mid.tiles.length > 1);
});

test("planCapture: zoomed-out page keeps its ratio; very wide areas are clipped", () => {
  assert.equal(C.planCapture({ x: 0, y: 0, width: 800, height: 600 }, { dpr: 0.8 }).scale, 0.8);
  const wide = C.planCapture({ x: 0, y: 0, width: 25000, height: 500 }, { dpr: 1 });
  assert.equal(wide.captured.width, C.LIMITS.maxWidth);
  assert.equal(wide.truncatedWidth, true);
  assert.equal(wide.truncated, true);
});

test("planCapture: empty area gives no tiles", () => {
  assert.equal(C.planCapture({ x: 0, y: 0, width: 0, height: 100 }).tiles.length, 0);
});

/* ---------- rect math ---------- */

test("elementPageRect: adds scroll offsets and rounds outwards", () => {
  const r = C.elementPageRect({ left: 10.4, top: 20.6, width: 100.2, height: 50.1 }, { x: 0, y: 3000 });
  assert.deepEqual(r, { x: 10, y: 3020, width: 101, height: 51 });
  const h = C.elementPageRect({ left: 5, top: -200, width: 50, height: 400 }, { x: 120, y: 1000 });
  assert.deepEqual(h, { x: 125, y: 800, width: 50, height: 400 });
});

test("elementPageRect: clips to the document and rejects empty rects", () => {
  const r = C.elementPageRect({ left: -30, top: -10, width: 200, height: 100 }, { x: 0, y: 0 }, { width: 150, height: 1000 });
  assert.deepEqual(r, { x: 0, y: 0, width: 150, height: 90 });
  assert.equal(C.elementPageRect({ left: 10, top: 10, width: 0, height: 20 }, { x: 0, y: 0 }), null);
  assert.equal(C.elementPageRect({ left: 500, top: 0, width: 20, height: 20 }, { x: 0, y: 0 }, { width: 400, height: 400 }), null);
});

test("elementPageRect + planCapture: a tall picked element is tiled from its page position", () => {
  const rect = C.elementPageRect({ left: 0, top: -500, width: 700, height: 9000 }, { x: 0, y: 2500 });
  const p = C.planCapture(rect, { dpr: 1 });
  assert.equal(p.tiles[0].y, 2000);
  assert.equal(p.tiles.length, 3);
  assert.equal(p.tiles[2].y + p.tiles[2].height, 11000);
});

test("measurePage: reads scroll size, viewport and ratio", () => {
  const dom = new JSDOM("<!doctype html><body><p>x</p></body>", { url: "https://example.com/" });
  const win = dom.window;
  Object.defineProperty(win.document.documentElement, "scrollHeight", { value: 5400 });
  Object.defineProperty(win.document.documentElement, "scrollWidth", { value: 1200 });
  Object.defineProperty(win, "devicePixelRatio", { value: 1.5 });
  const m = C.measurePage(win);
  assert.equal(m.height, 5400);
  assert.equal(m.width, 1200);
  assert.equal(m.dpr, 1.5);
  assert.equal(typeof m.viewportWidth, "number");
});

/* ---------- names and the companion file ---------- */

test("file naming: one shot, tiles, companion", () => {
  const stem = M.makeStem("Hello, World!", DATE);
  assert.equal(stem, "claude-inbox/2026-10-15-0905-hello-world");
  assert.equal(M.makeFilename("Hello, World!", DATE), stem + ".md");
  assert.deepEqual(C.shotFilenames(stem, 1), [stem + "-shot.png"]);
  assert.deepEqual(C.shotFilenames(stem, 3), [stem + "-shot-01.png", stem + "-shot-02.png", stem + "-shot-03.png"]);
  assert.equal(C.shotFilenames(stem, 12)[11], stem + "-shot-12.png");
  assert.equal(C.companionFilename(stem), stem + "-shot.md");
  assert.equal(C.basename("/home/m/Downloads/claude-inbox/a-shot(1).png"), "a-shot(1).png");
});

function frontMatterOf(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, "has front matter");
  return m[1];
}

test("companion .md: front matter and image list for a truncated full page", () => {
  const plan = C.planCapture({ x: 0, y: 0, width: 1000, height: 40000 }, { dpr: 1 });
  const images = C.shotFilenames("x", plan.tiles.length).map((n) => n.replace(/^x/, "2026-10-15-0905-page"));
  images[1] = "2026-10-15-0905-page-shot-02(1).png";
  const md = C.buildShotDocument({
    url: "https://example.com/a",
    title: "A \"quoted\" page",
    site: "example.com",
    capturedAt: "2026-10-15T07:05:00.000Z",
    mode: "full-page",
    images,
    tiles: plan.tiles,
    scale: plan.scale,
    page: { width: 1000, height: 40000 },
    captured: plan.captured,
    requested: plan.requested,
    truncated: plan.truncated,
  });
  const fm = frontMatterOf(md);
  assert.match(fm, /^source: "https:\/\/example\.com\/a"$/m);
  assert.match(fm, /^title: "A \\"quoted\\" page"$/m);
  assert.match(fm, /^captured_at: "2026-10-15T07:05:00\.000Z"$/m);
  assert.match(fm, /^kind: "screenshot"$/m);
  assert.match(fm, /^mode: "full-page"$/m);
  assert.match(fm, /^tiles: 8$/m);
  assert.match(fm, /^page_size: "1000x40000"$/m);
  assert.match(fm, /^area: "1000x30000 at 0,0"$/m);
  assert.match(fm, /^scale: 1$/m);
  assert.match(fm, /^truncated: true$/m);
  assert.match(fm, /^images:\n {2}- "2026-10-15-0905-page-shot-01\.png"\n {2}- "2026-10-15-0905-page-shot-02\(1\)\.png"/m);
  assert.match(md, /!\[tile 1 of 8 \(y 0-4000\)\]\(2026-10-15-0905-page-shot-01\.png\)/);
  assert.match(md, /\(2026-10-15-0905-page-shot-02%281%29\.png\)/);
  assert.match(md, /\*Truncated: captured 1000x30000 of 1000x40000 CSS px\.\*/);
});

test("companion .md: visible shot is a single image, not truncated; links a related page", () => {
  const md = C.buildShotDocument({
    url: "https://example.com/",
    title: "Home",
    capturedAt: "t",
    mode: "visible",
    images: ["2026-10-15-0905-home-shot.png"],
    tiles: [{ x: 0, y: 300, width: 1280, height: 800 }],
    scale: 1,
    page: { width: 1280, height: 5000 },
    captured: { x: 0, y: 300, width: 1280, height: 800 },
    truncated: false,
    related: "2026-10-15-0905-home.md",
  });
  const fm = frontMatterOf(md);
  assert.match(fm, /^tiles: 1$/m);
  assert.match(fm, /^truncated: false$/m);
  assert.match(fm, /^page: "2026-10-15-0905-home\.md"$/m);
  assert.match(md, /!\[visible area\]\(2026-10-15-0905-home-shot\.png\)/);
  assert.doesNotMatch(md, /Truncated/);
});

test("page + screenshot: the page file links the screenshot in front matter and body", () => {
  const cap = { url: "https://e.com/", title: "E", site: "e.com", extractor: "generic-body", markdown: "Hi", meta: { screenshots: ["2026-10-15-0905-e-shot.png"] } };
  cap.markdown += C.screenshotFooter(cap.meta.screenshots);
  const md = M.buildDocument(cap, "t");
  assert.match(frontMatterOf(md), /^screenshots:\n {2}- "2026-10-15-0905-e-shot\.png"$/m);
  assert.match(md, /Hi\n\n---\n\n!\[screenshot\]\(2026-10-15-0905-e-shot\.png\)\n$/);
});

test("dataUrlToBytes decodes base64 locally", () => {
  const bytes = C.dataUrlToBytes("data:image/png;base64," + Buffer.from([137, 80, 78, 71]).toString("base64"));
  assert.deepEqual(Array.from(bytes), [137, 80, 78, 71]);
  assert.throws(() => C.dataUrlToBytes("https://example.com/x.png"));
});

/* ---------- names from tab titles ---------- */

test("old Reddit tab title: the ' : subreddit' suffix does not end up in the file name", () => {
  // Live report: "...-greebles-greebles-shot.png" came from the tab title
  // "Donna is calling the greebles : greebles" (post title : subreddit).
  const title = M.cleanTitle("Donna is calling the greebles : greebles", "old.reddit.com");
  assert.equal(title, "Donna is calling the greebles");
  const [png] = C.shotFilenames(M.makeStem(title, new Date(2026, 9, 15, 20, 17)), 1);
  assert.equal(png, "claude-inbox/2026-10-15-2017-donna-is-calling-the-greebles-shot.png");
  assert.equal(C.companionFilename(M.makeStem(title, new Date(2026, 9, 15, 20, 17))), "claude-inbox/2026-10-15-2017-donna-is-calling-the-greebles-shot.md");
});

test("cleanTitle: new Reddit, YouTube and X suffixes; other sites untouched", () => {
  assert.equal(M.cleanTitle("Best way? : r/PixelArt", "www.reddit.com"), "Best way?");
  assert.equal(M.cleanTitle("(3) My video - YouTube", "www.youtube.com"), "My video");
  assert.equal(M.cleanTitle('Ann on X: "hi" / X', "x.com"), 'Ann on X: "hi"');
  assert.equal(M.cleanTitle("Ratio : 2", "example.com"), "Ratio : 2");
});

test("buildTabsIndex: links each saved tab, lists failures, front matter", () => {
  const md = C.buildTabsIndex({
    capturedAt: "2026-10-15T12:00:00.000Z",
    savedVia: "helper",
    items: [
      { title: "First [page]", url: "https://a.com/", file: "2026-10-15-1200-first page.md" },
      { title: "Second", url: "about:addons", error: "Missing host permission" },
      { title: "Third", url: "https://c.com/x", file: "2026-10-15-1200-third.md" },
    ],
  });
  assert.match(md, /^kind: "tabs"$/m);
  assert.match(md, /^tabs: 3$/m);
  assert.match(md, /^saved: 2$/m);
  assert.match(md, /^failed: 1$/m);
  assert.match(md, /^files:\n {2}- "2026-10-15-1200-first page\.md"\n {2}- "2026-10-15-1200-third\.md"$/m);
  assert.match(md, /^1\. \[First page\]\(2026-10-15-1200-first%20page\.md\) {2}\n {3}<https:\/\/a\.com\/>$/m);
  assert.match(md, /^2\. Second - not saved: Missing host permission/m);
});

/* ---------- linked files ---------- */

test("linkedFileName: from the URL path, else from the MIME type", () => {
  assert.deepEqual(C.linkedFileName("https://arxiv.org/pdf/2401.01234v2.pdf"), { base: "2401.01234v2", ext: "pdf" });
  assert.deepEqual(C.linkedFileName("https://x.com/files/My%20Report.PDF?dl=1"), { base: "My Report", ext: "pdf" });
  assert.deepEqual(C.linkedFileName("https://x.com/download?id=3", "application/pdf"), { base: "download", ext: "pdf" });
  assert.deepEqual(C.linkedFileName("https://x.com/", null), { base: "linked-file", ext: "" });
  assert.equal(C.linkedFilename("claude-inbox/2026-10-15-1200-report", "pdf"), "claude-inbox/2026-10-15-1200-report.pdf");
  const stem = M.makeStem(C.linkedFileName("https://x.com/files/My%20Report.PDF").base, DATE);
  assert.equal(stem, "claude-inbox/2026-10-15-0905-my-report");
});

test("overCap: by announced size or bytes received, 100 MB default", () => {
  const MB = 1024 * 1024;
  assert.equal(C.LINK_MAX_BYTES, 100 * MB);
  assert.equal(C.overCap({ totalBytes: -1, bytesReceived: 5 * MB }), false);
  assert.equal(C.overCap({ totalBytes: 101 * MB, bytesReceived: 0 }), true);
  assert.equal(C.overCap({ totalBytes: -1, bytesReceived: 100 * MB + 1 }), true);
  assert.equal(C.overCap({ totalBytes: 2 * MB }, MB), true);
});

test("buildFileDocument: front matter and a relative link to the file", () => {
  const md = C.buildFileDocument({
    url: "https://arxiv.org/pdf/2401.01234v2.pdf",
    linkText: "PDF",
    pageUrl: "https://arxiv.org/abs/2401.01234",
    pageTitle: "Some paper",
    site: "arxiv.org",
    capturedAt: "2026-10-15T12:00:00.000Z",
    file: "2026-10-15-1200-2401-01234v2.pdf",
    bytes: 123456,
    mime: "application/pdf",
    savedVia: "helper",
  });
  assert.match(md, /^kind: "file"$/m);
  assert.match(md, /^mime: "application\/pdf"$/m);
  assert.match(md, /^linked_from: "https:\/\/arxiv\.org\/abs\/2401\.01234"$/m);
  assert.match(md, /^saved_via: "helper"$/m);
  assert.match(md, /Linked file: \[2026-10-15-1200-2401-01234v2\.pdf\]\(2026-10-15-1200-2401-01234v2\.pdf\) \(123456 bytes, application\/pdf\)/);
});
