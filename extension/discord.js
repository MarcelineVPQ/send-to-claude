/*
 * discord.js - Discord reader (discord.com/channels/... in Firefox; the
 * desktop app cannot run extensions).
 *
 * Reads the message list the user is looking at: author, time, reply
 * context, text with Discord markdown, attachments, embeds, reactions,
 * edited marker and system messages. Cozy grouping (repeated headers hidden)
 * is resolved to the right author.
 *
 * collectHistory() is the Discord side of "Expand all, then send": it
 * scrolls the page's own message list up so Discord loads older history,
 * and keeps every message it sees by its id (Discord removes messages from
 * the DOM when they scroll far away), then puts the scroll position back.
 * No Discord API calls, no tokens, nothing is sent: DOM reading and
 * scrolling only.
 *
 * Discord's class names are hashed and change, so this anchors on ids
 * (chat-messages-*, message-content-*, message-username-*,
 * message-accessories-*), data-list-id, role, aria-* and time[datetime],
 * and uses class substrings (class*="embed") only as a second choice. When
 * a message cannot be parsed, its raw text is kept.
 *
 * read(doc, info, opts) -> { extractor, title, summary, markdown, meta } | null
 * Runs in the page (global STCDiscord) and in the Node tests.
 */
(function (root) {
  "use strict";

  const LIST_SEL = 'ol[data-list-id="chat-messages"], [data-list-id="chat-messages"]';
  const ITEM_ID = /^chat-messages-(\d+)-(\d+)$/;
  const HIDDEN_SEL = '[class*="hiddenVisually"]';

  const HISTORY = {
    maxMessages: 200,
    maxRounds: 80,
    maxMs: 60000,
    stepIdleMs: 300, // list settled after this long without changes
    stepMaxMs: 2000, // never wait longer for one scroll step
    topWaitMs: 4000, // at the top: wait this long for older messages
  };

  /* ---------- helpers ---------- */

  function q(rootEl, sel) {
    return rootEl ? rootEl.querySelector(sel) : null;
  }

  function qa(rootEl, sel) {
    return rootEl ? Array.from(rootEl.querySelectorAll(sel)) : [];
  }

  function attr(el, name) {
    return el ? el.getAttribute(name) || "" : "";
  }

  function byId(rootEl, id) {
    return q(rootEl, '[id="' + id + '"]');
  }

  /** Visible text without screen-reader-only spans, whitespace collapsed. */
  function plain(el) {
    if (!el) return "";
    let out = "";
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1 && !c.matches(HIDDEN_SEL) && c.tagName !== "svg" && c.tagName !== "SVG") {
          if (c.tagName === "IMG") out += isEmoji(c) ? emojiText(c) : "";
          else walk(c);
        }
      }
    };
    walk(el);
    return out.replace(/[\s ]+/g, " ").trim();
  }

  function joinMeta(bits) {
    return bits.filter(Boolean).join(" · ");
  }

  function absUrl(doc, href) {
    if (!href) return "";
    try {
      return new URL(href, doc.baseURI).href;
    } catch (_) {
      return href;
    }
  }

  function linkTarget(href) {
    return String(href).replace(/[()\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  }

  function mdLink(label, href) {
    return "[" + String(label).replace(/[[\]]/g, "") + "](" + linkTarget(href) + ")";
  }

  function oneLine(s, max) {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return max && t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
  }

  /** Snowflake ids in time order (decimal strings, no leading zeros). */
  function cmpId(a, b) {
    return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  }

  /** Emoji image -> text: custom emoji as :name:, Unicode emoji as itself. */
  function emojiText(img) {
    const alt = attr(img, "alt").trim();
    const name = attr(img, "data-name").trim() || attr(img, "aria-label").trim();
    if (/^:[^:\s]+:$/.test(alt)) return alt;
    const custom = attr(img, "data-id") || /\/emojis\//.test(attr(img, "src"));
    if (custom) {
      const n = (alt || name).replace(/^:|:$/g, "");
      return n ? ":" + n + ":" : ":emoji:";
    }
    return alt || name;
  }

  function isEmoji(el) {
    return el.tagName === "IMG" && (attr(el, "data-type") === "emoji" || /(^|\s|_)emoji/i.test(attr(el, "class")) || /\/emojis\//.test(attr(el, "src")));
  }

  /* ---------- URL and names ---------- */

  function isDiscordHost(site) {
    return /(^|\.)discord\.com$/i.test(String(site || "")) || /(^|\.)discordapp\.com$/i.test(String(site || ""));
  }

  /**
   * /channels/<guild>/<channel>                  channel (or a thread/forum post in full view)
   * /channels/<guild>/<channel>/<message>        jump link to a message
   * /channels/<guild>/<channel>/threads/<thread> thread open in the side panel
   * /channels/@me/<channel>                      DM or group DM
   */
  function parseUrl(url) {
    let path = "";
    try {
      path = new URL(url).pathname;
    } catch (_) {
      return null;
    }
    const m = path.match(/^\/channels\/(@me|\d+)(?:\/(\d+))?(?:\/(threads)\/(\d+)|\/(\d+))?/);
    if (!m) return null;
    return {
      guild: m[1] === "@me" ? "" : m[1],
      dm: m[1] === "@me",
      channel: m[2] || "",
      thread: m[4] || "",
      message: m[5] || "",
    };
  }

  function isDiscordPage(doc, info) {
    const url = (info && info.url) || doc.URL || "";
    let site = info && info.site;
    if (!site) {
      try {
        site = new URL(url).hostname;
      } catch (_) {
        site = "";
      }
    }
    return isDiscordHost(site) && !!parseUrl(url);
  }

  function itemIds(li) {
    const m = String(li.id || "").match(ITEM_ID);
    if (m) return { channel: m[1], id: m[2] };
    const art = q(li, "[data-list-item-id]");
    const d = (attr(li, "data-list-item-id") || attr(art, "data-list-item-id")).match(/chat-messages-(\d+)-(\d+)$/);
    return d ? { channel: d[1], id: d[2] } : null;
  }

  function listItems(list) {
    const items = qa(list, 'li[id^="chat-messages-"]');
    if (items.length) return items;
    // Fallback: articles that carry the list item id.
    return qa(list, '[data-list-item-id^="chat-messages___"]').map((a) => a.closest("li") || a);
  }

  /** The message list for the conversation in the URL (thread panel first). */
  function pickList(doc, url) {
    const lists = qa(doc, LIST_SEL).filter((l) => !l.parentElement || !l.parentElement.closest(LIST_SEL));
    if (!lists.length) {
      // No list marker: the parent of the first message item.
      const li = q(doc, 'li[id^="chat-messages-"]');
      return li ? li.parentElement : null;
    }
    const u = parseUrl(url) || {};
    const want = u.thread || u.channel;
    if (want) {
      const hit = lists.find((l) => q(l, 'li[id^="chat-messages-' + want + '-"]'));
      if (hit) return hit;
    }
    return lists.find((l) => listItems(l).length) || lists[0];
  }

  function cleanDocTitle(t) {
    return String(t || "")
      .replace(/^\(\d+\)\s*/, "")
      .replace(/^•\s*/, "")
      .replace(/^Discord\s*\|\s*/i, "")
      .replace(/\s*[|-]\s*Discord$/i, "")
      .trim();
  }

  /** Server, channel and thread names from what the page shows. */
  function names(doc, list, url) {
    const u = parseUrl(url) || {};
    const out = { server: "", channel: "", thread: "", page: u.dm ? "dm" : "channel" };
    const nav = qa(doc, "nav[aria-label]").find((n) => / \(server\)$/i.test(attr(n, "aria-label")));
    if (nav) out.server = attr(nav, "aria-label").replace(/ \(server\)$/i, "").trim();
    if (u.dm) out.server = "Direct Messages";

    const listLabel = attr(list, "aria-label").replace(/^Messages in\s+/i, "").trim();
    const header = q(doc, 'section[aria-label="Channel header"]') || q(doc, 'section[class*="title_"]') || q(doc, "main section");
    const h1 = header ? plain(q(header, "h1") || q(header, "h2") || q(header, '[class*="title"]')) : "";
    const parent = header ? plain(q(header, '[class*="parentChannel"]')) : "";

    const fromTitle = cleanDocTitle(doc.title).split(/\s+\|\s+/);
    const titleChannel = fromTitle.length > 1 ? fromTitle[0] : "";
    if (!out.server && fromTitle.length > 1) out.server = fromTitle[fromTitle.length - 1];

    if (u.thread) {
      // Thread in the side panel: the list is the thread, the header is the channel.
      out.thread = listLabel || plain(q(list && list.closest("section"), "h1, h2"));
      out.channel = h1 || titleChannel;
      out.page = "thread";
    } else if (parent) {
      // Thread or forum post in full view: "parent › thread" in the header.
      out.channel = parent;
      out.thread = h1 || listLabel;
      out.page = "thread";
    } else {
      out.channel = h1 || listLabel || titleChannel;
    }
    out.channel = out.channel.replace(/^#\s*/, "");
    out.thread = out.thread.replace(/^#\s*/, "");
    if (out.thread && out.thread === out.channel) out.thread = "";
    return out;
  }

  /* ---------- message markup -> Markdown ---------- */

  function fenceFor(t) {
    let n = 3;
    for (const m of t.match(/`+/g) || []) n = Math.max(n, m.length + 1);
    return "`".repeat(n);
  }

  function inlineCode(t) {
    let n = 1;
    for (const m of t.match(/`+/g) || []) n = Math.max(n, m.length + 1);
    const tick = "`".repeat(n);
    const pad = /^`|`$/.test(t) ? " " : "";
    return tick + pad + t + pad + tick;
  }

  function codeLang(code, pre) {
    const tokens = (attr(code, "class") + " " + attr(pre, "class")).split(/\s+/);
    for (const t of tokens) {
      const m = t.match(/^(?:language|lang)-([\w+#.-]+)$/);
      if (m) return m[1];
    }
    const i = tokens.indexOf("hljs");
    if (i >= 0) {
      const rest = tokens.slice(i + 1).find((t) => t && !/_|^scrollbar/i.test(t));
      if (rest) return rest;
    }
    return "";
  }

  function wrap(s, marker) {
    const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[2] ? m[1] + marker + m[2] + marker + m[3] : s;
  }

  /**
   * Discord message markup (div#message-content-*, embed descriptions) to
   * Markdown. Whitespace is kept (Discord keeps newlines in text nodes).
   * skip(el) -> true leaves an element out.
   */
  function renderMarkup(el, doc, skip) {
    if (!el) return "";
    // Blocks get blank lines around them (a quote must not swallow the next line).
    const block = (s) => "\n\n" + s.replace(/^\n+|\n+$/g, "") + "\n\n";

    function kids(n) {
      let out = "";
      for (const c of n.childNodes) out += node(c);
      return out;
    }

    function node(n) {
      if (n.nodeType === 3) return n.nodeValue;
      if (n.nodeType !== 1) return "";
      if (skip && skip(n)) return "";
      if (n.matches(HIDDEN_SEL)) return "";
      const tag = n.tagName.toUpperCase();
      const cls = attr(n, "class");
      if (tag === "SVG" || tag === "SCRIPT" || tag === "STYLE" || tag === "BUTTON") return "";
      if (/blockquoteDivider/.test(cls)) return "";
      if (/spoiler/i.test(cls) || attr(n, "aria-label") === "Spoiler") {
        if (n.parentElement && n.parentElement.closest('[class*="spoiler"], [aria-label="Spoiler"]')) return kids(n);
        return "||" + kids(n) + "||";
      }
      if (/channelMention/.test(cls)) {
        const t = plain(n);
        return t.startsWith("#") ? t : "#" + t;
      }
      if (/(^|\s)mention(\s|$)/.test(cls) || /\bmention_/.test(cls)) return plain(n);
      switch (tag) {
        case "BR":
          return "\n";
        case "IMG":
          if (isEmoji(n)) return emojiText(n);
          return attr(n, "src") ? "![" + attr(n, "alt").replace(/[[\]]/g, "") + "](" + linkTarget(absUrl(doc, attr(n, "src"))) + ")" : "";
        case "STRONG":
        case "B":
          return wrap(kids(n), "**");
        case "EM":
        case "I":
          return wrap(kids(n), "*");
        case "U":
          return wrap(kids(n), "__");
        case "S":
        case "DEL":
          return wrap(kids(n), "~~");
        case "CODE":
          return n.closest("pre") ? n.textContent : inlineCode(n.textContent);
        case "PRE": {
          const code = q(n, "code") || n;
          const t = code.textContent.replace(/\n$/, "");
          const f = fenceFor(t);
          return block(f + codeLang(code, n) + "\n" + t + "\n" + f);
        }
        case "BLOCKQUOTE": {
          const inner = kids(n).replace(/^\n+|\n+$/g, "");
          return block(inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
        }
        case "A": {
          const label = kids(n);
          const href = absUrl(doc, attr(n, "href"));
          if (!href || /^(javascript|data):/i.test(href)) return label;
          const l = label.trim();
          if (!l || l === href || l === attr(n, "href")) return "<" + href + ">";
          return mdLink(l, href);
        }
        case "H1":
        case "H2":
        case "H3":
          // Bold, not "#": a heading in a message must not break the file's outline.
          return block(wrap(kids(n).trim(), "**"));
        case "SMALL":
          return block("-# " + kids(n).trim());
        case "UL":
        case "OL": {
          let i = parseInt(attr(n, "start") || "1", 10) || 1;
          const items = Array.from(n.children).filter((c) => c.tagName === "LI").map((li) => {
            const marker = tag === "OL" ? i++ + ". " : "- ";
            return marker + kids(li).trim().replace(/\n/g, "\n" + " ".repeat(marker.length));
          });
          return block(items.join("\n"));
        }
        default:
          return kids(n);
      }
    }

    return kids(el)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /* ---------- one message ---------- */

  function authorName(el) {
    if (!el) return "";
    const named = q(el, "[data-text]") || (el.hasAttribute("data-text") ? el : null);
    let name = named ? attr(named, "data-text").trim() : "";
    if (!name) {
      const u = q(el, '[class*="username"]') || el;
      name = plain(u);
    }
    return name.replace(/\s*(APP|BOT)$/, "").trim();
  }

  function editedMarker(content) {
    if (!content) return null;
    for (const t of qa(content, "time")) {
      if (/^edited/i.test(attr(t, "aria-label")) || /\(edited\)/i.test(t.textContent)) {
        return { el: t.closest('span[class*="timestamp"]') || t, at: attr(t, "datetime") };
      }
    }
    const e = q(content, '[class*="edited"]');
    return e ? { el: e.closest('span[class*="timestamp"]') || e, at: attr(q(e, "time"), "datetime") } : null;
  }

  function replyContext(article, id) {
    const box = q(article, '[id^="message-reply-context-"]') || q(article, '[class*="repliedMessage"]');
    if (!box) return null;
    const userEl = q(box, '[class*="username"]');
    let who = userEl ? plain(userEl) : "";
    who = who.replace(/^@/, "");
    const snippetEl = q(box, '[id^="message-content-"]:not([id="message-content-' + id + '"])') ||
      q(box, '[class*="repliedTextContent"]') || q(box, '[class*="repliedTextPreview"]');
    let snippet = snippetEl ? plain(snippetEl) : "";
    if (!snippet) snippet = plain(box).replace(who, "").replace(/^@\s*/, "").trim();
    const m = String(attr(q(box, '[id^="message-content-"]'), "id")).match(/^message-content-(\d+)$/);
    return { author: who, text: oneLine(snippet, 160), id: m ? m[1] : "" };
  }

  function outermost(els) {
    const set = new Set(els);
    return els.filter((el) => {
      for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false;
      return true;
    });
  }

  function embedsOf(acc, doc) {
    const boxes = outermost(qa(acc, 'article[class*="embed"], [class*="embedWrapper"], [class*="embedFull"]'));
    return boxes.map((e) => {
      const titleEl = q(e, '[class*="embedTitle"]');
      const titleA = q(e, 'a[class*="embedTitleLink"]') || q(titleEl, "a[href]");
      const provider = plain(q(e, '[class*="embedProvider"]'));
      const author = plain(q(e, '[class*="embedAuthor"]'));
      const descEl = q(e, '[class*="embedDescription"]');
      const fields = qa(e, '[class*="embedFieldName"]').map((nameEl) => ({
        name: plain(nameEl),
        value: plain(q(nameEl.parentElement, '[class*="embedFieldValue"]')),
      }));
      const footer = plain(q(e, '[class*="embedFooter"]'));
      let url = titleA ? absUrl(doc, attr(titleA, "href")) : "";
      if (!url) {
        const a = q(e, "a[href^='http']");
        if (a) url = absUrl(doc, attr(a, "href"));
      }
      const media = q(e, '[class*="embedImage"] img, [class*="embedThumbnail"] img, [class*="embedVideo"] video, img[src], video[src]');
      return {
        provider,
        author,
        title: plain(titleEl),
        url,
        description: descEl ? renderMarkup(descEl, doc) : "",
        fields,
        footer,
        media: media ? absUrl(doc, attr(media, "src")) : "",
        raw: plain(e),
      };
    });
  }

  const ATTACH_URL = /\/attachments\/\d+\/\d+\//;

  function attachmentsOf(acc, doc, embedEls) {
    const inEmbed = (el) => embedEls.some((e) => e.contains(el));
    const byPath = new Map();
    const add = (url, name, spoiler) => {
      if (!url || !ATTACH_URL.test(url)) return;
      let key = url;
      let file = "";
      try {
        const u = new URL(url);
        key = u.pathname.split("/").slice(-3).join("/");
        file = decodeURIComponent(u.pathname.split("/").pop());
      } catch (_) {
        /* keep the raw url */
      }
      const cur = byPath.get(key);
      const cdn = /cdn\.discordapp\.com/.test(url);
      if (!cur) byPath.set(key, { url, name: name || file || "attachment", spoiler: !!spoiler || /^SPOILER_/.test(file) });
      else {
        if (cdn && !/cdn\.discordapp\.com/.test(cur.url)) cur.url = url;
        if (name && (!cur.name || cur.name === file || cur.name === "attachment")) cur.name = name;
        if (spoiler) cur.spoiler = true;
      }
    };
    for (const el of qa(acc, "a[href], img[src], video[src], video source[src], audio[src], audio source[src]")) {
      if (inEmbed(el) || isEmoji(el)) continue;
      const url = absUrl(doc, attr(el, el.tagName === "A" ? "href" : "src"));
      const label = el.tagName === "A" ? plain(el) : attr(el, "alt");
      const name = /\.[A-Za-z0-9]{1,8}$/.test(label) && !/\s{2,}/.test(label) ? label : "";
      add(url, name, !!el.closest('[class*="spoiler"]'));
    }
    return Array.from(byPath.values());
  }

  function reactionsOf(article) {
    const box = q(article, '[id^="message-reactions-"]') || q(article, '[class*="reactions"]');
    if (!box) return [];
    let items = qa(box, '[class*="reactionInner"]');
    if (!items.length) items = qa(box, '[role="button"][aria-label], [class*="reaction_"]');
    const out = [];
    for (const r of items) {
      const label = attr(r, "aria-label");
      if (/add reaction/i.test(label) || /addReaction/.test(attr(r, "class"))) continue;
      const img = q(r, "img");
      let emoji = img ? emojiText(img) : plain(q(r, '[class*="emoji"]'));
      if (!emoji && label) emoji = label.split(/,|\s+\d/)[0].trim();
      let count = plain(q(r, '[class*="reactionCount"]'));
      if (!/^\d[\d,.]*k?$/i.test(count)) {
        const m = label.match(/(\d[\d,.]*)\s+reactions?/i) || plain(r).match(/(\d[\d,.]*)\s*$/);
        count = m ? m[1] : "";
      }
      if (emoji) out.push(emoji + (count ? " " + count : ""));
    }
    return out;
  }

  /**
   * Parse one list item. -> { id, channel, author, header, headId, bot,
   * time, edited, editedAt, reply, body, attachments, embeds, stickers,
   * reactions, extra, system, raw } (null for non-message rows).
   */
  function parseItem(li, doc) {
    const ids = itemIds(li);
    if (!ids) return null;
    const id = ids.id;
    const article = q(li, '[role="article"]') || li;
    const content = byId(article, "message-content-" + id);
    const userEl = byId(article, "message-username-" + id);
    const timeEl = q(article, 'time[id="message-timestamp-' + id + '"]') ||
      qa(article, "time[datetime]").find((t) => !t.closest('[id^="message-reply-context-"], [class*="repliedMessage"]') && !/^edited/i.test(attr(t, "aria-label")));
    const msg = {
      id,
      channel: ids.channel,
      author: "",
      header: !!userEl,
      headId: "",
      bot: "",
      time: attr(timeEl, "datetime"),
      edited: false,
      editedAt: "",
      reply: null,
      body: "",
      attachments: [],
      embeds: [],
      stickers: [],
      reactions: [],
      extra: [],
      system: false,
      raw: "",
    };

    const system = /systemMessage/i.test(attr(article, "class")) || !!q(li, '[class*="systemMessage"]');
    if (system && !userEl) {
      msg.system = true;
      const sysEl = content || q(article, '[class*="content"]') || article;
      msg.body = oneLine(plain(sysEl).replace(plain(timeEl), ""), 500);
      msg.raw = msg.body;
      return msg;
    }

    if (userEl) {
      msg.author = authorName(userEl);
      const header = userEl.closest("h3, h2, header") || userEl.parentElement;
      msg.bot = plain(q(header, '[class*="botTag"]'));
    }
    const labelled = attr(article, "aria-labelledby").match(/message-username-(\d+)/);
    msg.headId = labelled ? labelled[1] : userEl ? id : "";

    msg.reply = replyContext(article, id);

    const ed = editedMarker(content);
    if (ed) {
      msg.edited = true;
      msg.editedAt = ed.at;
    }
    if (content) msg.body = renderMarkup(content, doc, ed ? (n) => n === ed.el : null);

    const acc = byId(article, "message-accessories-" + id) || q(article, '[id^="message-accessories-"]');
    if (acc) {
      const embedEls = outermost(qa(acc, 'article[class*="embed"], [class*="embedWrapper"], [class*="embedFull"]'));
      msg.embeds = embedsOf(acc, doc);
      msg.attachments = attachmentsOf(acc, doc, embedEls);
      msg.stickers = qa(acc, 'img[class*="sticker"], [class*="stickerAsset"]').map((s) => attr(s, "alt") || attr(s, "aria-label")).filter(Boolean);
      for (const t of outermost(qa(acc, '[class*="threadMessageAccessory"], [class*="threadSummary"], [class*="poll"]'))) {
        const txt = oneLine(plain(t), 300);
        if (txt) msg.extra.push(txt);
      }
    }
    msg.reactions = reactionsOf(article);

    // Nothing recognised: keep the raw text rather than drop the message.
    if (!msg.body && !msg.attachments.length && !msg.embeds.length && !msg.stickers.length && !msg.extra.length) {
      const skipRaw = (n) => n === userEl || (userEl && n.contains(userEl)) || n.matches('time, [id^="message-reply-context-"], [class*="repliedMessage"], [id^="message-reactions-"], img[class*="avatar"]');
      let raw = "";
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) raw += c.nodeValue + " ";
          else if (c.nodeType === 1 && !skipRaw(c) && !c.matches(HIDDEN_SEL)) walk(c);
        }
      };
      walk(article);
      msg.raw = oneLine(raw, 2000);
    }
    return msg;
  }

  /** Parse every message item in the list into `into` (Map id -> message). */
  function harvest(list, doc, into) {
    const map = into || new Map();
    for (const li of listItems(list)) {
      let m = null;
      try {
        m = parseItem(li, doc);
      } catch (e) {
        const ids = itemIds(li);
        if (ids) m = { id: ids.id, channel: ids.channel, author: "", header: false, headId: "", raw: oneLine(li.textContent, 2000), error: String((e && e.message) || e), attachments: [], embeds: [], stickers: [], reactions: [], extra: [] };
      }
      if (m) map.set(m.id, m);
    }
    return map;
  }

  /** Messages in time order, grouped authors filled in. */
  function assemble(map) {
    const msgs = Array.from(map.values()).sort((a, b) => cmpId(a.id, b.id));
    let prev = null;
    for (const m of msgs) {
      if (m.system) {
        prev = null;
        continue;
      }
      if (!m.author) {
        const head = m.headId && map.get(m.headId);
        if (head && head.author) m.author = head.author;
        else if (prev && prev.author) {
          m.author = prev.author;
          m.authorGuessed = true;
        } else m.author = "[unknown]";
        if (!m.bot && head) m.bot = head.bot;
      }
      prev = m;
    }
    return msgs;
  }

  /* ---------- rendering ---------- */

  function renderMessage(m, first) {
    const lines = [];
    const edited = m.edited ? "edited" + (m.editedAt ? " " + m.editedAt : "") : "";
    if (first) {
      const who = "**" + m.author + "**" + (m.bot ? " [" + m.bot + "]" : "") + (m.authorGuessed ? " (author inferred)" : "");
      lines.push(joinMeta([who, m.time, edited]));
    } else {
      lines.push("*" + joinMeta([m.time || "no time", edited]) + "*");
    }
    if (m.reply) lines.push("↪ replying to " + (m.reply.author ? "@" + m.reply.author : "a message") + (m.reply.text ? ": " + m.reply.text : ""));
    if (m.body) lines.push(m.body);
    else if (m.raw) lines.push("[unparsed] " + m.raw);
    const list = [];
    for (const a of m.attachments || []) list.push("- attachment: " + mdLink(a.name, a.url) + (a.spoiler ? " (spoiler)" : ""));
    for (const e of m.embeds || []) {
      const head = joinMeta([e.provider, e.author]);
      const title = e.title && e.url ? mdLink(e.title, e.url) : e.title || (e.url ? "<" + e.url + ">" : "");
      let line = "- embed: " + (joinMeta([head, title]) || (e.media ? "<" + e.media + ">" : oneLine(e.raw, 300)));
      if (e.description) line += "\n  " + e.description.split("\n").join("\n  ");
      for (const f of e.fields) line += "\n  - " + f.name + ": " + f.value;
      if (e.footer) line += "\n  *" + e.footer + "*";
      list.push(line);
    }
    for (const s of m.stickers || []) list.push("- sticker: " + s);
    for (const x of m.extra || []) list.push("- " + x);
    if (list.length) lines.push(list.join("\n"));
    if (m.reactions && m.reactions.length) lines.push("reactions: " + m.reactions.join(", "));
    return lines.join("\n\n");
  }

  function renderAll(msgs) {
    const out = [];
    let prev = null;
    for (const m of msgs) {
      if (m.system) {
        out.push("*— " + (m.body || m.raw || "system message") + (m.time ? " (" + m.time + ")" : "") + "*");
        prev = null;
        continue;
      }
      const first = !prev || prev.author !== m.author || m.header || !!m.reply;
      out.push(renderMessage(m, first));
      prev = m;
    }
    return out.join("\n\n");
  }

  /* ---------- reader ---------- */

  function read(doc, info, opts) {
    const i = info || {};
    if (!isDiscordPage(doc, i)) return null;
    const url = i.url || doc.URL;
    const list = pickList(doc, url);
    if (!list) return null;
    const collected = opts && opts.discord;
    const map = collected && collected.map ? collected.map : harvest(list, doc);
    if (!map.size) return null;
    const msgs = assemble(map);
    const n = names(doc, list, url);
    const where = (n.channel ? (n.page === "dm" ? "@" : "#") + n.channel : "") + (n.thread ? " › " + n.thread : "");
    const title = n.page === "dm"
      ? "Discord DM: " + (n.channel || "conversation")
      : (n.thread ? n.thread + " (#" + n.channel + ")" : "#" + (n.channel || "channel")) + (n.server ? " - " + n.server : "");
    const times = msgs.map((m) => m.time).filter(Boolean).sort();
    const oldest = times[0] || "";
    const newest = times[times.length - 1] || "";
    const range = oldest ? oldest.slice(0, 10) + (newest.slice(0, 10) !== oldest.slice(0, 10) ? " to " + newest.slice(0, 10) : "") : "";

    let countLine = msgs.length + " messages loaded";
    if (collected) {
      countLine += collected.startReached ? " (start of the conversation reached)" : " (more history above)";
      if (collected.stopped && !/^(count|start)$/.test(collected.stopped)) countLine += " · stopped: " + collected.stopped;
    } else {
      countLine += " (what Discord has on the page; Expand all, then send loads older history)";
    }
    const head = joinMeta([n.server ? "**" + n.server + "**" : "", where]);
    const parts = [head, "*" + joinMeta([countLine, range]) + "*", "## Messages", renderAll(msgs)].filter(Boolean);

    const meta = {
      server: n.server || undefined,
      channel: n.channel || undefined,
      thread: n.thread || undefined,
      discord_page: n.page,
      messages_loaded: msgs.length,
      oldest_message: oldest || undefined,
      newest_message: newest || undefined,
    };
    if (collected) {
      meta.history_rounds = collected.rounds;
      meta.history_stopped = collected.stopped;
      meta.history_start_reached = !!collected.startReached;
      if (collected.restored) meta.scroll_restored = collected.restored;
    }
    return {
      extractor: "discord",
      title,
      summary: joinMeta(["Discord", n.server, where, msgs.length + " messages", range]),
      markdown: parts.join("\n\n"),
      meta,
    };
  }

  /* ---------- "Expand all": load older history ---------- */

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** The element that scrolls the message list. */
  function scrollerOf(list) {
    const win = list.ownerDocument.defaultView;
    for (let p = list.parentElement; p; p = p.parentElement) {
      const oy = win && win.getComputedStyle ? win.getComputedStyle(p).overflowY : "";
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
    }
    return list.closest('[class*="scroller"]:not([class*="scrollerContent"]):not([class*="scrollerInner"])') || list.parentElement;
  }

  function oldestId(list) {
    let best = "";
    for (const li of listItems(list)) {
      const ids = itemIds(li);
      if (ids && (!best || cmpId(ids.id, best) < 0)) best = ids.id;
    }
    return best;
  }

  /** "This is the start of the #x channel" / "Welcome to #x!" above the first message. */
  function startShown(list) {
    const scope = list.parentElement || list;
    for (const el of qa(scope, '[class*="emptyChannel"], [class*="channelStart"], [class*="welcome"], h3, h1')) {
      if (el.closest('li[id^="chat-messages-"]')) continue;
      if (/this is the (start|beginning) of|welcome to|started (a|this) thread/i.test(plain(el))) return true;
    }
    return false;
  }

  /** Resolve once `list` had no child changes for idleMs (or maxMs, or stop()). */
  function waitIdle(list, idleMs, maxMs, stop) {
    const win = list.ownerDocument.defaultView;
    const MO = (win && win.MutationObserver) || root.MutationObserver;
    return new Promise((resolve) => {
      const start = Date.now();
      let last = start;
      const obs = MO ? new MO(() => (last = Date.now())) : null;
      if (obs) obs.observe(list, { childList: true, subtree: true });
      const timer = setInterval(() => {
        const now = Date.now();
        if ((stop && stop()) || now - last >= idleMs || now - start >= maxMs) {
          clearInterval(timer);
          if (obs) obs.disconnect();
          resolve();
        }
      }, 50);
    });
  }

  /** Wait until cond() is true, at most maxMs (or stop()). -> boolean */
  async function waitFor(cond, maxMs, stop) {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      if (cond()) return true;
      if (stop && stop()) return false;
      await sleep(100);
    }
    return cond();
  }

  /**
   * Scroll the page's message list up until `maxMessages` messages were
   * seen, the start is reached, or a limit hits; then scroll back.
   * -> { map, rounds, stopped, startReached, restored } | { stopped: "not-supported" }
   * stopped: "count" | "start" | "cancelled" | "time-limit" | "round-limit"
   */
  async function collectHistory(doc, options) {
    const o = Object.assign({}, HISTORY, options || {});
    let list = pickList(doc, doc.URL);
    if (!list) return { stopped: "not-supported", rounds: 0 };
    const scroller = o.scroller || scrollerOf(list);
    const map = new Map();
    const current = () => (list.isConnected ? list : (list = pickList(doc, doc.URL) || list));
    const take = () => harvest(current(), doc, map);

    // Where the user was: the first message at least partly in view.
    const sTop = () => (scroller.getBoundingClientRect ? scroller.getBoundingClientRect().top : 0);
    let anchor = null;
    for (const li of listItems(list)) {
      const r = li.getBoundingClientRect ? li.getBoundingClientRect() : null;
      if (r && r.bottom > sTop()) {
        anchor = { id: li.id, offset: r.top - sTop() };
        break;
      }
    }
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 30;

    let escaped = false;
    const win = doc.defaultView;
    const onKey = (e) => {
      if (e.key === "Escape") escaped = true;
    };
    if (win) win.addEventListener("keydown", onKey, true);
    const start = Date.now();
    const cancelled = () => escaped || (o.isCancelled ? !!o.isCancelled() : false);
    const stop = () => cancelled() || Date.now() - start >= o.maxMs;
    const stats = { map, rounds: 0, stopped: "count", startReached: false, restored: "" };
    let topMisses = 0;

    try {
      for (;;) {
        take();
        if (o.onProgress) {
          try {
            o.onProgress(stats.rounds, map.size);
          } catch (_) {
            /* progress is best effort */
          }
        }
        if (map.size >= o.maxMessages) {
          stats.stopped = "count";
          break;
        }
        if (cancelled()) {
          stats.stopped = "cancelled";
          break;
        }
        if (Date.now() - start >= o.maxMs) {
          stats.stopped = "time-limit";
          break;
        }
        if (stats.rounds >= o.maxRounds) {
          stats.stopped = "round-limit";
          break;
        }
        stats.rounds++;
        if (scroller.scrollTop <= 1) {
          // At the top: Discord loads older messages (or this is the start).
          const before = oldestId(current());
          const h = scroller.scrollHeight;
          const grew = await waitFor(() => oldestId(current()) !== before || scroller.scrollHeight !== h, o.topWaitMs, stop);
          if (grew) {
            topMisses = 0;
            await waitIdle(current(), o.stepIdleMs, o.stepMaxMs, stop);
            continue;
          }
          if (startShown(current()) || ++topMisses >= 2) {
            take();
            stats.stopped = "start";
            stats.startReached = true;
            break;
          }
          continue;
        }
        scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.max(200, Math.floor(scroller.clientHeight * 0.85)));
        await waitIdle(current(), o.stepIdleMs, o.stepMaxMs, stop);
      }
    } finally {
      if (win) win.removeEventListener("keydown", onKey, true);
      try {
        take();
      } catch (_) {
        /* keep what we have */
      }
      stats.restored = await restore(doc, scroller, anchor, atBottom);
    }
    return stats;
  }

  /** Put the list back where the user had it. -> "exact" | "bottom" | "approximate" */
  async function restore(doc, scroller, anchor, atBottom) {
    try {
      const li = anchor && anchor.id ? doc.getElementById(anchor.id) : null;
      if (li && li.getBoundingClientRect && scroller.getBoundingClientRect) {
        const now = li.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop += now - anchor.offset;
        if (!atBottom) return "exact";
      }
      if (atBottom) {
        // Back to the newest messages: the page's own "Jump to present" if
        // Discord dropped them while we were up in the history.
        const jump = qa(doc, '[class*="jumpToPresent"] button, button[class*="jumpToPresent"]')[0];
        if (jump && !li) {
          jump.click();
          await sleep(300);
        }
        scroller.scrollTop = scroller.scrollHeight;
        return "bottom";
      }
    } catch (_) {
      /* best effort */
    }
    return "approximate";
  }

  function describe(stats) {
    if (!stats || stats.stopped === "not-supported") return "";
    return "history: " + stats.map.size + " messages seen in " + stats.rounds + (stats.rounds === 1 ? " round" : " rounds") +
      (stats.stopped !== "count" && stats.stopped !== "start" ? " (stopped: " + stats.stopped + ")" : "");
  }

  const api = {
    HISTORY,
    isDiscordPage,
    parseUrl,
    pickList,
    names,
    renderMarkup,
    parseItem,
    harvest,
    assemble,
    read,
    collectHistory,
    describe,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.STCDiscord = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
