"use strict";

// Discord reader on a hand-written fixture of the message list (see the
// comment in fixtures/discord.html). NOT verified against the live site.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const X = require("../extension/extract.js");
const D = require("../extension/discord.js");

const CH = "https://discord.com/channels/900000000000000001/1100000000000000001";
const ID = (n) => "130000000000000000" + n;

function load(url) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", "discord.html"), "utf8");
  return new JSDOM(html, { url: url || CH }).window.document;
}

test("discord: channel capture with front matter fields", () => {
  const cap = X.capture(load());
  assert.equal(cap.extractor, "discord");
  assert.equal(cap.title, "#dev-chat - 42 Pixel Studios");
  assert.equal(cap.meta.server, "42 Pixel Studios");
  assert.equal(cap.meta.channel, "dev-chat");
  assert.equal(cap.meta.thread, undefined);
  assert.equal(cap.meta.discord_page, "channel");
  assert.equal(cap.meta.messages_loaded, 9);
  assert.equal(cap.meta.oldest_message, "2026-10-16T15:00:00.000Z");
  assert.equal(cap.summary, "Discord · 42 Pixel Studios · #dev-chat · 9 messages · 2026-10-16");
});

test("discord: grouped messages go to the right author", () => {
  const doc = load();
  const msgs = D.assemble(D.harvest(D.pickList(doc, CH), doc));
  const who = Object.fromEntries(msgs.map((m) => [m.id.slice(-1), m.system ? "system" : m.author]));
  assert.deepEqual(who, { 1: "system", 2: "Alice", 3: "Alice", 4: "Alice", 5: "Bob", 6: "Bob", 7: "system", 8: "Carol Bot", 9: "Carol Bot" });
  const md = X.capture(doc).markdown;
  // One header per group; grouped messages get only their time.
  assert.equal((md.match(/^\*\*Alice\*\*/gm) || []).length, 1);
  assert.equal((md.match(/^\*\*Bob\*\*/gm) || []).length, 1);
  assert.match(md, /\*\*Alice\*\* · 2026-10-16T15:04:05\.123Z · edited 2026-10-16T15:06:00\.000Z\n/);
  assert.match(md, /\n\*2026-10-16T15:05:10\.000Z\*\n\nFix for the spawn bug:\n\n```js\nconst spawn = \(x\) => world\.add\(x\);\nif \(a && b\) spawn\(1\);\n```/);
  assert.match(md, /\*\*Carol Bot\*\* \[APP\] · 2026-10-16T15:20:00\.000Z/);
});

test("discord: text, mentions, emoji, links, reactions, edited", () => {
  const md = X.capture(load()).markdown;
  assert.match(md, /Hey @Bob, the \*\*new build\*\* is up: <https:\/\/42pixelstudios\.com\/builds\/0\.4> :pepeLaugh: also \[patch notes\]\(https:\/\/example\.com\/notes\) 😭\n/);
  assert.doesNotMatch(md, /\(edited\)/);
  assert.match(md, /\nreactions: 👍 2, 😭 2, :pepeLaugh: 1\n/);
  assert.doesNotMatch(md, /Add Reaction/);
});

test("discord: reply, inline code, quote, spoiler, underline", () => {
  const md = X.capture(load()).markdown;
  assert.match(md, /↪ replying to @Alice: Hey @Bob, the new build is up: https:\/\/42pixelstudios\.com\/builds\/0\.4\n\nNice\. Did you bump `MAX_ENEMIES`\?\n\n> the boss still clips\n> through the floor\n\nEnding: \|\|the cat did it\|\|, __really__\./);
});

test("discord: attachments, embed, system messages, unknown markup kept raw", () => {
  const md = X.capture(load()).markdown;
  assert.match(md, /- attachment: \[screenshot_2026\.png\]\(https:\/\/cdn\.discordapp\.com\/attachments\/1100000000000000001\/1400000000000000001\/screenshot_2026\.png\?ex=aa&is=bb&hm=cc&\)\n- attachment: \[design_notes\.pdf\]\(https:\/\/cdn\.discordapp\.com\/attachments\/[^)]+design_notes\.pdf[^)]*\)\n/);
  assert.equal((md.match(/design_notes\.pdf\]/g) || []).length, 1);
  assert.doesNotMatch(md, /media\.discordapp\.net/);
  assert.match(md, /- embed: YouTube · Godot Engine · \[PS2-style rendering in Godot 4\]\(https:\/\/www\.youtube\.com\/watch\?v=xyz789\)\n  Vertex snapping, \*\*affine\*\* textures and dithering\.\n  - Length: 18:42\n/);
  assert.match(md, /\*— Welcome, Bob\. We hope you brought pizza\. \(2026-10-16T15:00:00\.000Z\)\*/);
  assert.match(md, /\*— Bob pinned a message to this channel\. See all pinned messages\. \(2026-10-16T15:12:00\.000Z\)\*/);
  assert.match(md, /\*\*Build report\*\*\n\nPosted in #releases:\n\n- Linux: \*ok\*\n- Windows: ~~failed~~ ok/);
  assert.match(md, /\[unparsed\] Poll-ish thing: Ship Friday\?/);
});

test("discord: messages kept by id when the list drops them (virtualized list)", () => {
  const doc = load();
  const list = D.pickList(doc, CH);
  const map = D.harvest(list, doc);
  // Discord removes far-away messages: the group head (2) and 3 leave the DOM.
  for (const n of [2, 3]) doc.getElementById("chat-messages-1100000000000000001-" + ID(n)).remove();
  D.harvest(list, doc, map);
  const msgs = D.assemble(map);
  assert.equal(msgs.length, 9);
  assert.equal(msgs.find((m) => m.id === ID(4)).author, "Alice");
});

test("discord: thread side panel, DM and non-Discord pages", () => {
  const doc = load(CH + "/threads/1500000000000000001");
  const panel = doc.createElement("section");
  panel.setAttribute("aria-label", "Thread");
  panel.innerHTML = '<h1>Boss clipping</h1><ol data-list-id="chat-messages" aria-label="Messages in Boss clipping">' +
    '<li id="chat-messages-1500000000000000001-1600000000000000001"><div role="article" aria-labelledby="message-username-1600000000000000001">' +
    '<h3><span id="message-username-1600000000000000001" data-text="Dana">Dana</span><time id="message-timestamp-1600000000000000001" datetime="2026-10-16T16:00:00.000Z">x</time></h3>' +
    '<div id="message-content-1600000000000000001"><span>Repro in level 3.</span></div></div></li></ol>';
  doc.body.appendChild(panel);
  const cap = X.capture(doc);
  assert.equal(cap.extractor, "discord");
  assert.equal(cap.meta.thread, "Boss clipping");
  assert.equal(cap.meta.channel, "dev-chat");
  assert.equal(cap.meta.discord_page, "thread");
  assert.equal(cap.meta.messages_loaded, 1);
  assert.match(cap.markdown, /\*\*Dana\*\* · 2026-10-16T16:00:00\.000Z\n\nRepro in level 3\./);

  const dm = load("https://discord.com/channels/@me/1700000000000000001");
  const dcap = X.capture(dm);
  assert.equal(dcap.meta.server, "Direct Messages");
  assert.equal(dcap.meta.discord_page, "dm");

  assert.equal(D.read(load("https://example.com/channels/1/2"), { url: "https://example.com/channels/1/2", site: "example.com" }), null);
  assert.deepEqual(D.parseUrl(CH + "/1300000000000000005"), { guild: "900000000000000001", dm: false, channel: "1100000000000000001", thread: "", message: "1300000000000000005" });
});

/**
 * A list that behaves like Discord's: scrolling to the top loads 10 older
 * messages and drops the newest ones beyond 25 from the DOM.
 */
function fakeChannel(total) {
  const dom = new JSDOM('<!doctype html><title>#general | Test</title><div class="scroller_x1" style="overflow-y: scroll"><ol data-list-id="chat-messages" aria-label="Messages in general"></ol></div>', { url: "https://discord.com/channels/1/2" });
  const doc = dom.window.document;
  const scroller = doc.querySelector(".scroller_x1");
  const ol = doc.querySelector("ol");
  const item = (n) => {
    const li = doc.createElement("li");
    const id = String(1000 + n);
    li.id = "chat-messages-2-" + id;
    li.innerHTML = '<div role="article"><h3><span id="message-username-' + id + '" data-text="U' + (n % 3) + '">U</span>' +
      '<time id="message-timestamp-' + id + '" datetime="2026-10-16T10:00:' + String(n % 60).padStart(2, "0") + '.000Z">t</time></h3>' +
      '<div id="message-content-' + id + '"><span>message ' + n + "</span></div></div>";
    return li;
  };
  let oldest = total - 10; // the newest 10 are on the page
  for (let n = oldest; n < total; n++) ol.appendChild(item(n));
  let top = 1000;
  Object.defineProperty(scroller, "clientHeight", { get: () => 200 });
  Object.defineProperty(scroller, "scrollHeight", { get: () => ol.children.length * 100 + 200 });
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set: (v) => {
      top = Math.max(0, v);
      if (top === 0 && oldest > 0) {
        setTimeout(() => {
          const from = Math.max(0, oldest - 10);
          for (let n = oldest - 1; n >= from; n--) ol.insertBefore(item(n), ol.firstChild);
          top += (oldest - from) * 100;
          oldest = from;
          while (ol.children.length > 25) ol.lastChild.remove();
        }, 30);
      }
    },
  });
  return { doc, ol };
}

const FAST = { stepIdleMs: 20, stepMaxMs: 200, topWaitMs: 200 };

test("discord history: scrolls up until N messages, keeps dropped ones", async () => {
  const { doc, ol } = fakeChannel(100);
  const hist = await D.collectHistory(doc, Object.assign({ maxMessages: 40 }, FAST));
  assert.equal(hist.stopped, "count");
  assert.ok(hist.map.size >= 40, "saw " + hist.map.size);
  assert.ok(ol.children.length <= 25);
  assert.ok(hist.map.has("1099"), "newest message kept after the list dropped it");
  const cap = X.capture(doc, { useSelection: false, discord: hist });
  assert.equal(cap.meta.messages_loaded, hist.map.size);
  assert.equal(cap.meta.history_start_reached, false);
  assert.match(cap.markdown, /message 99$/);
});

test("discord history: stops at the start of the channel", async () => {
  const { doc } = fakeChannel(18);
  const hist = await D.collectHistory(doc, Object.assign({ maxMessages: 200 }, FAST));
  assert.equal(hist.stopped, "start");
  assert.equal(hist.startReached, true);
  assert.equal(hist.map.size, 18);
  assert.equal(hist.restored, "bottom");
});
