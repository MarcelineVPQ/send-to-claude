"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const E = require("../extension/expand.js");
const X = require("../extension/extract.js");
const M = require("../extension/md.js");

// Very fast timings for tests; production presets are in E.PRESETS.
const FAST = { clickDelayMin: 1, clickDelayMax: 2, idleMs: 30, settleMaxMs: 500 };

let uid = 0;

function comment(doc, author, depth) {
  const c = doc.createElement("shreddit-comment");
  c.setAttribute("author", author);
  c.setAttribute("score", "1");
  c.setAttribute("depth", String(depth));
  c.setAttribute("thingid", "t1_" + ++uid);
  const body = doc.createElement("div");
  body.setAttribute("slot", "comment");
  body.innerHTML = "<p>text by " + author + "</p>";
  c.appendChild(body);
  return c;
}

/**
 * A "N more replies" loader. On click it loads `perClick` replies after
 * `delay` ms (like the page's own fetch would) and, while `levels` > 1,
 * another loader inside the last reply.
 */
function moreLoader(doc, parent, depth, levels, perClick, opts) {
  const o = Object.assign({ delay: 5, bursts: 1, log: null }, opts);
  const fp = doc.createElement("faceplate-partial");
  fp.setAttribute("loading", "action");
  const b = doc.createElement("button");
  b.textContent = perClick + " more replies";
  fp.appendChild(b);
  b.addEventListener("click", () => {
    if (o.log) o.log.push(b.textContent);
    for (let burst = 0; burst < o.bursts; burst++) {
      setTimeout(() => {
        const host = doc.createElement("div");
        for (let i = 0; i < perClick; i++) host.appendChild(comment(doc, "u" + ++uid, depth));
        if (burst === 0) fp.replaceWith(host);
        else parent.appendChild(host);
        if (burst === o.bursts - 1 && levels > 1) {
          moreLoader(doc, host.lastChild, depth + 1, levels - 1, perClick, o);
        }
      }, o.delay * (burst + 1));
    }
  });
  parent.appendChild(fp);
  return fp;
}

function shredditDoc(extraHtml) {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Thread : r/test</title></head><body>
     <shreddit-post post-title="Thread" author="op" score="10" comment-count="99"
       subreddit-prefixed-name="r/test" permalink="/r/test/comments/x/thread/"></shreddit-post>
     <shreddit-comment-tree id="tree">${extraHtml || ""}</shreddit-comment-tree>
     </body></html>`,
    { url: "https://www.reddit.com/r/test/comments/x/thread/" }
  );
  return dom.window.document;
}

test("shreddit: expands chained 'more replies' loaders and collapsed comments, then captures", async () => {
  const doc = shredditDoc();
  const tree = doc.getElementById("tree");
  const top = comment(doc, "alice", 0);
  tree.appendChild(top);
  moreLoader(doc, top, 1, 3, 2); // 3 levels deep, 2 replies each
  const collapsed = comment(doc, "hidden", 0);
  collapsed.setAttribute("collapsed", "");
  const toggle = doc.createElement("button");
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => collapsed.removeAttribute("collapsed"));
  collapsed.prepend(toggle);
  tree.appendChild(collapsed);
  // Controls that must never be clicked.
  let bad = 0;
  const reply = doc.createElement("button");
  reply.textContent = "Reply";
  reply.addEventListener("click", () => bad++);
  top.appendChild(reply);

  const stats = await E.expandAll(doc, FAST);
  assert.equal(stats.kind, "shreddit");
  assert.equal(stats.stopped, "done");
  assert.equal(stats.clicks, 4); // 3 loaders + 1 collapsed toggle
  assert.equal(stats.rounds, 3);
  assert.equal(bad, 0);
  assert.equal(collapsed.hasAttribute("collapsed"), false);
  assert.equal(doc.querySelectorAll("shreddit-comment").length, 2 + 6);

  const note = E.describe(stats);
  assert.equal(note, "expanded: 3 rounds, 4 clicks");
  const cap = X.capture(doc, { useSelection: false, note });
  assert.match(cap.markdown, /\*8 comments loaded of 99 · expanded: 3 rounds, 4 clicks\*/);
  assert.match(M.buildDocument(cap, "t"), /comments_loaded: 8/);
});

test("shreddit: a collapsed comment without a toggle is uncollapsed directly", async () => {
  const doc = shredditDoc();
  const c = comment(doc, "x", 0);
  c.setAttribute("collapsed", "");
  doc.getElementById("tree").appendChild(c);
  const stats = await E.expandAll(doc, FAST);
  assert.equal(stats.clicks, 1);
  assert.equal(c.hasAttribute("collapsed"), false);
});

test("old reddit: clicks .morecomments and collapsed .expand, never navigating links", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Thread : test</title></head><body>
     <div id="siteTable"><div class="thing link" data-author="op" data-comments-count="9">
       <a class="title" href="/r/test/comments/x/">Thread</a></div></div>
     <div class="commentarea"><div class="sitetable nestedlisting" id="top">
       <div class="thing comment collapsed" data-author="sleepy">
         <div class="entry"><p class="tagline"><a class="expand" href="javascript:void(0)">[+]</a>
           <a class="author">sleepy</a></p>
           <div class="usertext-body"><div class="md"><p>zzz</p></div></div></div>
       </div>
       <div class="thing morechildren"><span class="morecomments">
         <a href="javascript:void(0)" id="more">load more comments (2 replies)</a></span></div>
       <div class="deepthread"><a href="/r/test/comments/x/y/" id="deep">continue this thread</a></div>
     </div></div></body></html>`,
    { url: "https://old.reddit.com/r/test/comments/x/" }
  );
  const doc = dom.window.document;
  doc.querySelector(".expand").addEventListener("click", (e) => {
    e.preventDefault();
    e.target.closest(".comment").classList.remove("collapsed");
  });
  doc.getElementById("more").addEventListener("click", (e) => {
    e.preventDefault();
    setTimeout(() => {
      const thing = e.target.closest(".morechildren");
      for (const name of ["new1", "new2"]) {
        const d = doc.createElement("div");
        d.className = "thing comment";
        d.setAttribute("data-author", name);
        d.innerHTML = '<div class="entry"><div class="usertext-body"><div class="md"><p>hi</p></div></div></div>';
        thing.before(d);
      }
      thing.remove();
    }, 5);
  });
  let deepClicked = false;
  doc.getElementById("deep").addEventListener("click", (e) => {
    e.preventDefault();
    deepClicked = true;
  });

  const stats = await E.expandAll(doc, FAST);
  assert.equal(stats.kind, "old");
  assert.equal(stats.clicks, 2);
  assert.equal(stats.stopped, "done");
  assert.equal(deepClicked, false);
  assert.equal(doc.querySelectorAll(".comment.collapsed").length, 0);
  const cap = X.capture(doc, { useSelection: false, note: E.describe(stats) });
  assert.match(cap.markdown, /\*3 comments loaded of 9 \(deep threads behind 'continue this thread' are not followed; the total also counts deleted and removed comments\) · expanded: 1 round, 2 clicks\*/);
});

/* ---------- caps ---------- */

function manyButtons(doc, count, onClick) {
  const tree = doc.getElementById("tree");
  for (let i = 0; i < count; i++) {
    const fp = doc.createElement("faceplate-partial");
    fp.setAttribute("loading", "action");
    const b = doc.createElement("button");
    b.textContent = "1 more reply";
    b.addEventListener("click", () => onClick(fp));
    fp.appendChild(b);
    tree.appendChild(fp);
  }
}

test("cap: at most 25 clicks per round", async () => {
  const doc = shredditDoc();
  let clicks = 0;
  manyButtons(doc, 40, (fp) => {
    clicks++;
    fp.replaceWith(comment(doc, "c", 0));
  });
  const stats = await E.expandAll(doc, Object.assign({}, FAST, { maxRounds: 1 }));
  assert.equal(stats.clicks, 25);
  assert.equal(clicks, 25);
  assert.equal(stats.rounds, 1);
  assert.equal(stats.stopped, "round-limit");
  // Without the round cap the rest is picked up in round 2.
  const stats2 = await E.expandAll(doc, FAST);
  assert.equal(stats2.clicks, 15);
});

// Every click adds a new loader: never finishes on its own.
function endless(doc) {
  const tree = doc.getElementById("tree");
  const add = () => {
    const fp = doc.createElement("faceplate-partial");
    fp.setAttribute("loading", "action");
    const b = doc.createElement("button");
    b.textContent = "View more comments";
    b.addEventListener("click", () => {
      setTimeout(() => {
        fp.replaceWith(comment(doc, "e", 0));
        add();
      }, 2);
    });
    fp.appendChild(b);
    tree.appendChild(fp);
  };
  add();
}

test("cap: stops after 15 rounds by default", async () => {
  const doc = shredditDoc();
  endless(doc);
  const stats = await E.expandAll(doc, FAST);
  assert.equal(E.DEFAULTS.maxRounds, 15);
  assert.equal(stats.rounds, 15);
  assert.equal(stats.clicks, 15);
  assert.equal(stats.stopped, "round-limit");
  assert.match(E.describe(stats), /^expanded: 15 rounds, 15 clicks \(stopped: round-limit\)$/);
});

test("cap: total time limit", async () => {
  const doc = shredditDoc();
  endless(doc);
  const t0 = Date.now();
  const stats = await E.expandAll(doc, Object.assign({}, FAST, { maxMs: 150, maxRounds: 1000 }));
  const elapsed = Date.now() - t0;
  assert.equal(stats.stopped, "time-limit");
  assert.ok(elapsed >= 150 && elapsed < 700, "elapsed " + elapsed);
  assert.ok(stats.rounds > 1 && stats.rounds < 1000);
  assert.equal(E.DEFAULTS.maxMs, 60000);
});

test("production defaults match the spec", () => {
  assert.deepEqual(
    [E.DEFAULTS.maxRounds, E.DEFAULTS.maxMs, E.DEFAULTS.maxClicksPerRound, E.DEFAULTS.idleMs],
    [15, 60000, 25, 400]
  );
  assert.ok(E.DEFAULTS.clickDelayMin >= 80 && E.DEFAULTS.clickDelayMax <= 140);
});

/* ---------- cancel ---------- */

test("cancel: isCancelled stops between rounds and keeps what is loaded", async () => {
  const doc = shredditDoc();
  endless(doc);
  let rounds = 0;
  let cancel = false;
  const stats = await E.expandAll(
    doc,
    Object.assign({}, FAST, {
      isCancelled: () => cancel,
      onProgress: (r) => {
        rounds = r;
        if (r === 2) cancel = true;
      },
    })
  );
  assert.equal(stats.stopped, "cancelled");
  assert.equal(stats.rounds, 2);
  assert.equal(rounds, 2);
  assert.ok(doc.querySelectorAll("shreddit-comment").length >= 1);
});

test("cancel: Esc in the page stops the run", async () => {
  const doc = shredditDoc();
  endless(doc);
  const win = doc.defaultView;
  setTimeout(() => win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" })), 60);
  const stats = await E.expandAll(doc, Object.assign({}, FAST, { maxRounds: 1000 }));
  assert.equal(stats.stopped, "cancelled");
  assert.ok(stats.rounds >= 1 && stats.rounds < 1000);
});

/* ---------- settle detection ---------- */

test("settle: waits until a burst of mutations has gone quiet", async () => {
  const doc = shredditDoc();
  const top = comment(doc, "alice", 0);
  doc.getElementById("tree").appendChild(top);
  // One click loads replies in 4 bursts, 20 ms apart; idle threshold 50 ms.
  moreLoader(doc, top, 1, 1, 1, { delay: 20, bursts: 4 });
  const stats = await E.expandAll(doc, Object.assign({}, FAST, { idleMs: 50 }));
  assert.equal(stats.clicks, 1);
  assert.equal(doc.querySelectorAll("shreddit-comment").length, 1 + 4, "all bursts landed before finishing");
});

test("waitForIdle: idle only after the last mutation, timeout when it never settles", async () => {
  const doc = new JSDOM("<body><div id=a></div></body>").window.document;
  const a = doc.getElementById("a");
  let n = 0;
  const t0 = Date.now();
  const iv = setInterval(() => {
    a.appendChild(doc.createElement("p"));
    if (++n === 8) clearInterval(iv);
  }, 10);
  assert.equal(await E.waitForIdle(doc, 50, 2000), "idle");
  assert.ok(Date.now() - t0 >= 80 + 50 - 15, "resolved too early: " + (Date.now() - t0));
  assert.equal(n, 8);

  const busy = setInterval(() => a.appendChild(doc.createElement("p")), 5);
  const t1 = Date.now();
  assert.equal(await E.waitForIdle(doc, 50, 200), "timeout");
  clearInterval(busy);
  assert.ok(Date.now() - t1 >= 190);

  let stop = false;
  setTimeout(() => (stop = true), 30);
  const busy2 = setInterval(() => a.appendChild(doc.createElement("p")), 5);
  assert.equal(await E.waitForIdle(doc, 50, 2000, () => stop), "stopped");
  clearInterval(busy2);
});

/* ---------- generic ---------- */

test("generic pages are not expanded", async () => {
  const doc = new JSDOM("<body><article><p>Hello</p><button>Load more</button></article></body>", {
    url: "https://example.com/",
  }).window.document;
  let clicked = false;
  doc.querySelector("button").addEventListener("click", () => (clicked = true));
  const stats = await E.expandAll(doc, FAST);
  assert.equal(stats.stopped, "not-supported");
  assert.equal(stats.clicks, 0);
  assert.equal(clicked, false);
  assert.equal(E.describe(stats), "");
});

/* ---------- speed presets and loading-aware settling ---------- */

test("speed presets: fast is the default, normal keeps the 1.1 timings", () => {
  assert.deepEqual(E.speedOptions("normal"), { clickDelayMin: 150, clickDelayMax: 250, idleMs: 800, settleMaxMs: 10000 });
  assert.deepEqual(E.speedOptions("fast"), { clickDelayMin: 80, clickDelayMax: 140, idleMs: 400, settleMaxMs: 4000 });
  assert.deepEqual(E.speedOptions("bogus"), E.speedOptions("fast"));
  assert.equal(E.DEFAULTS.clickDelayMin, 80);
  assert.equal(E.DEFAULTS.idleMs, 400);
});

test("waitForIdle keeps waiting while a clicked loader still says loading", async () => {
  const dom = new JSDOM('<div class="morecomments"><a href="javascript:void 0">loading...</a></div>');
  const doc = dom.window.document;
  const a = doc.querySelector("a");
  assert.equal(E.stillLoading(a), true);
  // The page's code finishes loading after 120 ms without any further DOM noise.
  setTimeout(() => (a.textContent = "load more comments (3 replies)"), 120);
  const t0 = Date.now();
  const res = await E.waitForIdle(doc, 20, 2000, null, () => E.stillLoading(a));
  assert.equal(res, "idle");
  assert.ok(Date.now() - t0 >= 110, "waited for the loader, not just the idle gap");
  assert.equal(E.stillLoading(a), false);
});

test("stillLoading: new Reddit spinner inside the clicked partial; gone partial is done", () => {
  const dom = new JSDOM('<faceplate-partial loading="action"><button>3 more replies</button><faceplate-loader></faceplate-loader></faceplate-partial>');
  const doc = dom.window.document;
  const b = doc.querySelector("button");
  assert.equal(E.stillLoading(b), true);
  doc.querySelector("faceplate-loader").remove();
  assert.equal(E.stillLoading(b), false);
  const p = doc.querySelector("faceplate-partial");
  p.setAttribute("aria-busy", "true");
  assert.equal(E.stillLoading(b), true);
  p.remove();
  assert.equal(E.stillLoading(b), false);
});

test("settle is capped per round even if a loader never finishes", async () => {
  const dom = new JSDOM('<div class="morecomments"><a href="javascript:void 0">loading...</a></div>');
  const t0 = Date.now();
  const res = await E.waitForIdle(dom.window.document, 10, 150, null, () => true);
  assert.equal(res, "timeout");
  assert.ok(Date.now() - t0 < 600);
});

test("old Reddit: 'continue this thread' links explain why fewer comments are loaded", () => {
  const html = `<!doctype html><html><head><title>T : sub</title></head><body>
    <div id="siteTable"><div class="thing link" data-author="op" data-score="5" data-comments-count="2461" data-subreddit="sub" data-permalink="/r/sub/comments/x/t/">
      <a class="title" href="/r/sub/comments/x/t/">T</a></div></div>
    <div class="commentarea"><div class="sitetable">
      <div class="thing comment" data-author="a"><div class="entry"><div class="usertext-body"><div class="md"><p>hi</p></div></div></div>
        <div class="child"><div class="sitetable"><div class="deepthread"><a href="/r/sub/comments/x/t/abc/">continue this thread</a></div></div></div>
      </div>
    </div></div></body></html>`;
  const doc = new JSDOM(html, { url: "https://old.reddit.com/r/sub/comments/x/t/" }).window.document;
  const cap = X.capture(doc);
  assert.match(cap.markdown, /\*1 comments loaded of 2461 \(deep threads behind 'continue this thread' are not followed; the total also counts deleted and removed comments\)\*/);
  assert.equal(cap.meta.deep_threads_not_followed, 1);
});
