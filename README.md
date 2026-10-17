# Send to Claude

A small Firefox extension. You read a page in your own logged-in browser, click the toolbar button (or right-click → **Send to Claude**), and the readable content of that page is saved as clean Markdown so Claude Code can read the file.

- Saved to **`~/claude-inbox/`** through the optional native helper (see [Native helper](#native-helper)), or, without it, to `~/Downloads/claude-inbox/` (your Firefox downloads folder) as in 1.1. Files are named `<YYYY-MM-DD-HHMM>-<slug>.md`.
- Every file's front matter says which path saved it: `saved_via: "helper"` or `saved_via: "downloads"`. So does the badge tooltip.
- Also copied to the clipboard.
- The toolbar badge shows **✓** for about 2 seconds, or **!** on failure (hover the button to see the reason).

It only captures when you click, from the current tab (or the tabs you highlighted). It makes no network requests of its own. The one exception is **Send linked file**, where Firefox downloads the link you right-clicked.

## Triggers and shortcuts

| Action | Toolbar / menu | Default shortcut |
|---|---|---|
| Send to Claude (several highlighted tabs: each one + an index) | toolbar button; right-click → **Send to Claude** (page or selection) | **Ctrl+Shift+L** |
| Send with note… | right-click → **Send with note…** | **Ctrl+Alt+N** |
| Expand all, then send (Reddit: expand comments; Discord: load older history) | right-click → **Expand all, then send to Claude** | **Ctrl+Shift+U** |
| Scroll to load, then send | right-click → **Scroll to load, then send** | **Ctrl+Alt+L** |
| Pick an area to send | right-click → **Pick an area to send** | **Ctrl+Alt+P** |
| Send screenshot (visible) | right-click → **Screenshot** → **Send screenshot (visible)** | **Ctrl+Alt+S** |
| Send screenshot (full page) | right-click → **Screenshot** → **Send screenshot (full page)** | **Ctrl+Alt+F** |
| Send page + screenshot | right-click → **Screenshot** → **Send page + screenshot** | none (set one if you like) |
| Save page as single file | right-click → **Save page as single file** | **Ctrl+Alt+H** |
| Send linked file to Claude | right-click a **link** | none (needs a link) |
| Settings | right-click → **Settings…**; about:addons → Send to Claude → Preferences | none |

Right-clicking the toolbar button lists the same actions. Firefox shows at most 6 extension items there, so the three screenshot actions sit in a **Screenshot** submenu.

All shortcuts can be changed in `about:addons` → gear icon → **Manage Extension Shortcuts** (the Settings page has a button for it).

Why not Ctrl+Shift+Y: on Linux, Firefox already uses Ctrl+Shift+Y to open the Downloads library. Ctrl+Shift+U is free in Firefox, but if you ever enable IBus as an input method it uses Ctrl+Shift+U for Unicode entry; remap it then.

Why Ctrl+Alt: nearly every Ctrl+Shift letter is taken by Firefox or its DevTools (Ctrl+Shift+S is Firefox's own screenshot tool). In Firefox Developer Edition 159's own key tables (omni.ja), the Ctrl+Alt shortcuts are R, X, U and Z (plus DevTools' Ctrl+Alt+Shift+I), so S, F, P, N, L and H are free. KDE's global shortcuts here use only Ctrl+Alt+T (Konsole) and Ctrl+Alt+Del. Lock Session is Meta+L, so Ctrl+Alt+L is free on this KDE (GNOME uses it to lock the screen). Sleep is Meta+Ctrl+Alt+S. On Windows Ctrl+Alt acts as AltGr, so on layouts that type a character with AltGr plus one of these letters, remap it.

## Native helper

The helper is a small Python 3 program (standard library only) that Firefox starts through native messaging. It writes captures into `~/claude-inbox/` and keeps an index of the files it wrote, so it can clean up after itself. Without it, everything still works through Firefox downloads, but there is no clean-up and no Keep.

**Install** (from the project folder; it prints exactly what it will write and asks y/N):

```sh
native/install.sh            # or: native/install.sh --yes
```

It writes two files and nothing else:

| File | What |
|---|---|
| `~/.local/share/send-to-claude/send_to_claude_host.py` | the helper (copy of `native/send_to_claude_host.py`, mode 755) |
| `<Mozilla dir>/native-messaging-hosts/send_to_claude.json` | the manifest: name `send_to_claude`, the path above, `allowed_extensions: ["send-to-claude@42pixelstudios.com"]` |

`<Mozilla dir>` is `~/.mozilla` if that folder exists, else `${XDG_CONFIG_HOME:-~/.config}/mozilla`, which is where newer Firefox keeps profiles (`~/.config/mozilla/firefox`). The script never creates `~/.mozilla`: on an XDG setup that folder could make Firefox look for profiles there. To choose the folder yourself, pass `--manifest-dir DIR`. If the Settings page still says "Helper not available" after installing, the Browser Console (Ctrl+Shift+J) shows the reason; "No such native application" means Firefox looked in the other folder.

**Uninstall:** `native/uninstall.sh` (lists what it deletes, asks y/N; `--yes` skips the prompt). It removes the two files. `~/claude-inbox/` and your captures stay.

**What it does, and what it refuses:**

- Saves atomically: a temp file in the same folder, fsync, then a hard link to the final name (never overwriting; `name(1).md` like Firefox), then the temp file is removed.
- Names are sanitised (letters, digits, `. _ - ( ) +`, no leading dot). It refuses absolute paths, `..`, symlinks on the way and paths escaping the inbox. Files are capped at 100 MB (`max_file_mb`, at most 200). Files are mode 600, folders 700.
- Moves a linked file in only from a `Downloads/claude-inbox/` staging folder (`~/Downloads`, your XDG download dir, or `downloads_dir` in the config).
- Answers only the Send to Claude extension (Firefox passes the caller's id).
- `~/claude-inbox/.index.json` lists the files it wrote (kind, size, time, pinned). `.config.json` holds the policy. `.lock` serialises concurrent saves.

**Clean-up (GC) policy**, editable in Settings:

| Setting | Default |
|---|---|
| Total size cap | 1 GB (files the helper wrote); oldest screenshots, snapshots and linked files go first, then oldest Markdown |
| Screenshots | deleted after 14 days |
| Single-file snapshots | 14 days |
| Linked files (PDFs…) | 30 days |
| Markdown | 90 days |
| Automatic | at most once a day, right after a save |

GC only ever deletes files from its index that are not kept (pinned) and are unchanged since they were saved (same size and mtime). If you edit a file, it is left alone. Files it did not write are never touched. Settings → **Clean now** shows the list first and deletes only what you confirmed. **Keep** on a recent capture pins all its files.

## Settings

Opened from the page menu (**Settings…**) or about:addons. It shows:

- where captures go: the helper and its inbox, or Firefox downloads plus how to install the helper; **Check again**
- **Expand speed**: Fast (default) or Normal (the 1.1 timings); **Discord history** (messages to load, default 200); the single-file size cap (default 50 MB)
- **Send several tabs**: Allow / Revoke for the optional permission (see below)
- the clean-up policy, **Clean now** (preview, then confirm), and the recent captures with **Keep** / **Unkeep** (helper only)
- the shortcut list and a **Change shortcuts…** button

## Send with note…

A small box over the page asks "What do you want from this?" and offers the capture to send it with: **Send page** (or **Send selection**, when text was selected; the selection is read before the box takes focus), **Screenshot**, **Full-page screenshot**, **Single file**, **Pick an area…**, **Scroll to load, then send**, and on Reddit **Expand all, then send**. **Ctrl+Enter** sends with the highlighted button (the one you used last), **Esc** or a click outside cancels. Keys typed in the box do not reach the page. The note goes into the front matter (`note:`) and as a quote at the top of the body:

```markdown
> **Note:** Summarise the main arguments
```

## Several tabs

Highlight tabs (Ctrl- or Shift-click on the tab strip), then **Send**: each tab is saved as its own Markdown file, plus `<time>-N-tabs.md` (`kind: "tabs"`) listing them with links, and any that failed and why. Firefox's activeTab grant covers only the tab you are on (checked in Firefox 159's source), and the `tabs` permission gives no access to page content. So reading the other tabs needs the optional "all websites" permission, which is **off** until you press **Allow** in Settings. If you send with several tabs highlighted and it is off, the badge says so and Settings opens; nothing is sent. Discarded (unloaded) tabs are listed as failed.

## Scroll to load, then send

Scrolls the page, or its main scrolling panel when the page itself does not scroll (Discord, Gmail…), 90% of a screen per step, waiting for the page to settle. It stops when the bottom is reached and nothing new appeared twice. Caps: 40 steps, 60 seconds. **Esc** (or clicking the button again) stops early, and what is loaded is sent. The badge shows the step. Then it runs the normal capture and scrolls back to where you were. Front matter: `scrolled:` (and `scroll_stopped:` if a cap ended it). Sites that drop off-screen items (virtualised lists such as X or Discord) only keep what is currently in the page.

## Save page as single file

Saves the page as one self-contained `.html` (SingleFile-style) plus a companion `.md`, both `kind: "snapshot"`:

```
claude-inbox/2026-10-15-1200-some-page-snapshot.html
claude-inbox/2026-10-15-1200-some-page-snapshot.md    notes + the page's readable text
```

It works only from what the page already has loaded, with no requests:

- stylesheets: their live rules are inlined, with `url()`s made absolute. Cross-origin sheets Firefox does not let the extension read are noted in a comment and kept as a `<link>`.
- images: loaded same-origin images are drawn into a canvas and inlined as data URIs (PNG; WebP for photos). Cross-origin (tainted) or not-yet-loaded images keep their absolute URL and get `data-stc-note`. Canvases are saved as images when readable.
- fonts are skipped. Scripts, event handler attributes, `javascript:` URLs, iframes (replaced by a note), refresh/CSP metas and the page's `<base>` are removed.
- typed form values are kept, never passwords. Open shadow roots become declarative `<template shadowrootmode>`.
- a `<base href>` and a banner comment (source, time) are added.

Size cap: 50 MB by default (Settings). Images past the cap stay as URLs, and the companion lists a warning. If the page is too big even without images, only the companion is saved and the badge says so.

## Send linked file to Claude

Right-click a link (PDFs are the main case) → **Send linked file to Claude**. Firefox downloads it like a normal download, with your session. It goes into `Downloads/claude-inbox/`, and the badge shows the percentage. Over 100 MB it is cancelled and removed. The helper then moves it into `~/claude-inbox/` and the download history entry is erased; without the helper it stays in `Downloads/claude-inbox/`. A companion `<name>-file.md` (`kind: "file"`) records the URL, the page it was linked from, size and MIME type. The extension makes no request itself and needs no host permission for this. Container tabs: the download uses the default cookie store.

## Screenshots

- **Visible**: the part of the page you can see, at your screen's pixel ratio (`tabs.captureVisibleTab`).
- **Full page**: the whole scrollable page (`tabs.captureTab` with a rectangle). The extension measures the page size, then captures it in vertical tiles of at most 4000 CSS px each, up to 30000 px in total; anything below that is cut off and the file says `truncated: true`. Scale is your screen's pixel ratio capped at 2, dropping to 1x for very large pages, and each tile stays under 16 megapixels so a PNG is a few MB at most. Pages that scroll inside an inner panel (Discord, Gmail) have no taller "page", so you get the visible area; lazy images that were never scrolled into view stay blank because the extension does not scroll.
- **Page + screenshot**: the normal Markdown capture plus a visible screenshot, saved together. The page file lists the image under `screenshots:` in its front matter and links it at the end.

Files (same naming as the Markdown captures):

```
claude-inbox/2026-10-15-1200-some-page-shot.png        one image
claude-inbox/2026-10-15-1200-some-page-shot-01.png     tiles: -01, -02, ...
claude-inbox/2026-10-15-1200-some-page-shot.md         companion, lists the images
```

The companion `.md` has front matter like this, then the images as Markdown image links (relative to the folder):

```yaml
---
source: "https://…"
title: "…"
site: "www.example.com"
captured_at: "2026-10-15T12:00:00.000Z"
kind: "screenshot"
mode: "full-page"          # visible | full-page | picker
tiles: 3
page_size: "1280x9500"     # CSS px
area: "1280x9500 at 0,0"   # what was captured
scale: 1
truncated: false
images:
  - "2026-10-15-1200-some-page-shot-01.png"
  - "2026-10-15-1200-some-page-shot-02.png"
  - "2026-10-15-1200-some-page-shot-03.png"
---
```

If Firefox renames a file because the name exists (`…-shot(1).png`), the companion lists the real name. Screenshots do not touch the clipboard; **Page + screenshot** copies the Markdown as usual.

## Pick an area to send

Like uBlock Origin's element picker. Start it from the menu, the toolbar button's right-click menu or **Ctrl+Alt+P**:

- Move the mouse: the element under the cursor is outlined, with a label like `div#msg.message 640×73`.
- **Mouse wheel** or **↑ / ↓**: go to the parent (wheel up, ↑) or child (wheel down, ↓).
- **Click** (or **Enter**) selects. A small bar appears: **Send text**, **Send screenshot**, **Send both**, **Cancel**. Clicking elsewhere picks again; **Enter** runs the highlighted button, which is the one you used last (kept in `storage.local`).
- **Esc** (or the shortcut again) cancels.

**Send text** runs the normal Markdown converter on just that element (front matter `extractor: "picker"`, plus `element:`); nothing inside it is dropped as navigation or sidebar, since you chose it, only hidden parts. **Send screenshot** captures the element's rectangle in page coordinates (scroll offsets included) with `tabs.captureTab`, in tiles if it is taller than 4000 px, with the same caps as full page; the companion has `mode: "picker"`. **Send both** saves the Markdown with the screenshot linked under `screenshots:`.

The overlay is one element added to `<html>` holding a closed shadow root, shown in the browser's top layer (above the page's own dialogs) with the highest z-index as a fallback. It does not change the page's elements, styles or focus; while it is open it swallows clicks, wheel and the keys it uses, so the page (Discord, Gmail, ...) does not react to them, and it is removed completely afterwards. Limits: content inside iframes can only be picked as the whole iframe (and its text is not read); an element clipped by a scrolling panel is captured as it appears on screen, so the clipped part shows the panel's surroundings.

## Expand all, then send

For Reddit threads, this clicks the page's own expand controls first, then captures as usual:

- New Reddit: "N more replies" / "View more comments" loaders in the comment tree, and collapsed comments.
- Old Reddit: "load more comments" links and the `[+]` on collapsed comments. Links that would leave the page ("continue this thread") are never clicked.

It works in rounds: click every loader that is visible, then wait until the page settles, then repeat. Settled means no DOM changes for 0.4 s and no clicked loader still showing "loading…" or a spinner, at most 4 s per round. Clicks are 80–140 ms apart (**Fast**, the default). **Normal** in Settings uses the 1.1 timings: 150–250 ms, 0.8 s, 10 s. Limits: 15 rounds, 60 seconds in total, 25 clicks per round. The extension makes no requests of its own; any loading is done by Reddit's page in response to the clicks.

Reddit's total count includes deep threads behind "continue this thread" links (separate pages, never followed) and deleted or removed comments. When such links exist, the count line says so, e.g. `*380 comments loaded of 2461 (deep threads behind 'continue this thread' are not followed; …)*`, and the front matter has `deep_threads_not_followed:`.

The badge shows **…** and then the round number while it works. Press **Esc** in the page, or click the toolbar button (or the shortcut, or the menu item) again, to stop early: what is loaded so far is sent. The file notes the result, e.g. `*212 comments loaded of 340 · expanded: 6 rounds, 48 clicks*`, plus `expanded:` (and `expand_stopped:` if a limit or cancel ended it) in the front matter.

On Discord it loads older history instead (see [Discord](#discord)). On other sites it just sends the page (no expansion).

## Discord

Use Discord **in Firefox** at <https://discord.com/app> (the desktop app cannot run extensions). Open a channel, thread or DM, then:

- **Ctrl+Shift+L** (or the toolbar button): sends the messages Discord has on the page right now, usually the last 50 or so plus whatever you scrolled through.
- **Ctrl+Shift+U** (Expand all, then send): scrolls the message list **up** so Discord loads older history, until **200** messages are loaded (change it in Settings → **Discord history**, 20 to 2000), the start of the conversation shows, or a limit hits (80 scroll steps, 60 seconds). **Esc**, or the button/shortcut again, stops early and sends what it has. Discord drops messages from the page when they scroll far away, so every message is kept by its id as it goes by and the file is put together in order. Afterwards the list goes back to where you were (to the newest messages if you were at the bottom; Discord's own "Jump to present" is used if needed).

Each message has the author's display name (an `[APP]` tag for bots), the time from the page's `<time datetime>` (ISO, UTC), "edited" with its time, and:

- `↪ replying to @name: snippet` for replies
- the text with Discord markdown kept: **bold**, *italic*, __underline__, ~~strike~~, `inline code`, fenced code blocks with the language, `> quotes`, `||spoilers||` (the hidden text is included), lists; headings become bold lines; links as Markdown links, mentions as `@name`, channel links as `#name`, custom emoji as `:name:`, Unicode emoji as themselves
- `- attachment: [file.png](https://cdn.discordapp.com/attachments/...)` for images, videos and files (the CDN links are signed and expire after a while, as on Discord)
- `- embed: Provider · Author · [Title](url)`, then the description, fields and footer
- `reactions: 👍 2, 😭 2`
- system messages (joins, pins, threads started) as one line: `*— Bob pinned a message to this channel. … (time)*`

Messages by the same author in a row are grouped under one bold header like on Discord ("cozy" mode hides the repeated headers; the reader gives those messages to the right author), each with its own time line. A message the reader cannot make sense of is kept as `[unparsed] <its text>` instead of being dropped.

Front matter: `extractor: "discord"`, `server`, `channel`, `thread` (when it is a thread), `discord_page` (`channel`, `thread` or `dm`), `messages_loaded`, `oldest_message`, `newest_message`, and after Ctrl+Shift+U `history_rounds`, `history_stopped` (`count`, `start`, `cancelled`, `time-limit`, `round-limit`), `history_start_reached` and `scroll_restored`. The summary line reads like `Discord · 42 Pixel Studios · #dev-chat · 200 messages · 2026-10-12 to 2026-10-16`.

Supported pages: server channels (`/channels/<server>/<channel>`), message jump links (`/channels/<server>/<channel>/<message>`), threads and forum posts in full view or in the side panel (`/channels/<server>/<channel>/threads/<thread>`; with the panel open, the panel's thread is sent), voice-channel text chat, DMs and group DMs (`/channels/@me/<id>`, server `Direct Messages`). **Not supported:** the forum channel's post list (the grid of posts): it falls back to the generic extractor; open a post to send it.

It only reads what the page shows and scrolls the list you are looking at. No Discord API calls, no tokens, nothing is typed or sent: self-bots are against Discord's terms, and this is not one. Discord's class names are hashed and change, so the reader keys on ids (`chat-messages-*`, `message-content-*`, `message-username-*`, `message-accessories-*`), roles, `aria-*` attributes and `<time datetime>`. It was written from knowledge of Discord's markup and tested on a hand-made fixture, **not yet on the live site**.

## What it extracts

1. **Selection**: if text is selected, only the selection is sent.
2. **Reddit, new UI** (`www.reddit.com`): the post (title, author, score, subreddit, body or outbound link) and the comments loaded on the page, as a quote tree by depth: `**u/author** (score)`. The file notes "N comments loaded of M"; it only includes what is in the page, so use **Expand all, then send** (or expand threads by hand) to get more.
3. **Reddit, old UI** (`old.reddit.com`, or the old design served on `www.reddit.com`): same output, read from the old markup.
4. **Site readers** (`sites.js`). The selectors are written from knowledge of each site's markup and tested on hand-made fixtures only, **not verified on the live sites**. Each one falls back to the generic extractor when it finds nothing:
   - **YouTube** watch pages: title, channel, views/date, description, the **transcript** with timestamps (it clicks the page's own "Show transcript" button and waits up to 6 s for the segments) and the top comments and replies loaded on the page.
   - **Hacker News** items: story, link, text and the comment tree (by indent).
   - **Lemmy** posts (`/post/N` on any instance): post, body, comment tree.
   - **Steam**: store pages (developer, release, price, review summaries, tags, description), a user review, app hub review lists, community discussion threads.
   - **Discourse** topics (posts loaded on the page, also the no-JS markup) and **phpBB** threads: posts with author, time (and subject).
   - **X/Twitter** and **Bluesky** threads: the posts loaded on the page, with handle, time, images, stats and quotes.
   - **Wikipedia / MediaWiki**: the article without "[edit]" links, citation markers, the table of contents, hatnotes and navboxes.
   - **Discord** (`discord.com/channels/...` in Firefox): the messages in the open channel, thread or DM; see [Discord](#discord).
   - **Amazon** (all storefronts: .com, .co.uk, .de, .co.jp, ...): product pages (price, deal, coupon, Subscribe & Save, stock/pre-order/Renewed state, seller and ships-from, book formats, A+ text and image alt texts, comparison tables, details, rating histogram, reviews), order history, order details (items, address, card type + last 4, order summary table), search results (sponsored ones marked), review pages, cart, wish lists, and the robot-check page (extractor `amazon-captcha`). Links are cleaned to `/dp/ASIN` on the same host.
5. **Any other page**: the best of `<article>`, `<main>`, `[role=main]`, else `<body>`, with navigation, headers, footers, sidebars, forms, scripts and hidden elements removed. Headings, paragraphs, lists, links, quotes, code blocks, images (alt + URL) and simple tables become Markdown. Lists inside table cells are joined with "; ". `utm_*` parameters are removed from link and image URLs.

If a site-specific extractor finds nothing, the generic one is used. Every file starts with front matter:

```yaml
---
source: "https://…"
title: "…"
summary: "generic · 812 words"     # one line; Amazon readers: "Amazon product · $199.00 · 4.6★ (6,569)"
site: "www.example.com"
captured_at: "2026-10-15T12:00:00.000Z"
note: "…"                  # only with Send with note…
extractor: "generic-article"
saved_via: "helper"        # or "downloads"
stc_version: "1.3.2"       # the extension version (also in screenshot companions)
---
```

## Privacy

- Runs only when you click or press a shortcut. Nothing runs in the background, nothing crawls.
- "Expand all" and "Scroll to load" only click or scroll the current tab (on Discord, "Expand all" only scrolls the message list you are looking at); the YouTube reader only clicks the page's own "Show transcript". Any loading is the page's own.
- Reads the DOM of the current tab only (`activeTab`). The other highlighted tabs are read only with the optional all-sites permission you grant in Settings, and only when you press Send.
- Makes no network requests and has no telemetry. Files go to `~/claude-inbox/` (helper) or `Downloads/claude-inbox/`, and Markdown to your clipboard; nowhere else. The one download is a link you chose with **Send linked file**, done by Firefox.
- Image and link URLs are written into files as text; they are not fetched.

## Permissions

| Permission | Why |
|---|---|
| `activeTab` | Read and screenshot the tab you clicked in, only at that moment. |
| `scripting` | Inject the extractor (expander, scroller, picker, note box, snapshot) into that tab. |
| `downloads` | The fallback save into `Downloads/claude-inbox/` (and the names Firefox actually gave files), and **Send linked file**: Firefox downloads the link, then the helper moves it. |
| `clipboardWrite` | Copy the Markdown to the clipboard. |
| `menus` | The right-click items on the page, on links and on the toolbar button. |
| `storage` | Small settings in `storage.local`, never synced: last picker button, last note-box kind, expand speed, Discord history size, single-file size cap. |
| `nativeMessaging` | Talk to the optional helper that writes into `~/claude-inbox/` and does clean-up. Without the helper, saves fall back to downloads. |
| optional `<all_urls>` (host) | Off by default. Only for **Send several tabs**: activeTab covers just the current tab, so reading the other highlighted tabs needs host access. Granted and revoked in Settings, used only when you press Send with several tabs highlighted. `tabs` is not requested: it gives no script access. |

Screenshots need no extra permission: `tabs.captureVisibleTab` and `tabs.captureTab` work with `activeTab`.

## Install (Firefox Developer Edition)

Build the `.xpi` (or use the one in `web-ext-artifacts/`):

```sh
npm install
npm run build      # -> web-ext-artifacts/send_to_claude-1.2.0.xpi
```

**Permanent install (unsigned):**

1. Open `about:config` and set `xpinstall.signatures.required` to `false` (Developer Edition and Nightly allow this; release Firefox does not).
2. Open `about:addons` → gear icon → **Install Add-on From File…** → pick `web-ext-artifacts/send_to_claude-1.2.0.xpi`.
3. Optional: pin the button via the toolbar's extensions menu.

**Temporary install (until Firefox restarts):** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `extension/manifest.json` (or the `.xpi`).

Some pages cannot be read by any extension (`about:` pages, addons.mozilla.org, Reader View, PDFs). The badge shows **!** there.

If your downloads folder is not `~/Downloads`, the files land in `<your downloads folder>/claude-inbox/`. If Firefox is set to "Always ask where to save files", it may still ask; the extension requests `saveAs: false`.

## Development

```
extension/
  manifest.json   MV3, gecko id send-to-claude@42pixelstudios.com
  background.js   one action table for menus and shortcuts; capture flows, saving, clipboard, badge
  native.js       helper calls and the "sink" (helper first, downloads fallback); settings helpers
  capture.js      screenshot math, file names, companions (screenshots, tabs index, linked files); pure
  snapshot.js     single-file HTML snapshot and its companion
  picker.js       element picker overlay (closed shadow root)
  notebox.js      "Send with note…" overlay (closed shadow root)
  scroll.js       scroll-to-load loop
  expand.js       "expand all" loop (Reddit)
  discord.js      Discord reader and the history loader (scrolls the message list up)
  extract.js      selection, Reddit, site readers, generic
  sites.js        site readers (YouTube, HN, Lemmy, Steam, Discourse, phpBB, X, Bluesky, MediaWiki, Amazon)
  md.js           HTML → Markdown, front matter, notes, slug and file names
  options/        settings page
native/
  send_to_claude_host.py   the native helper (Python 3 stdlib)
  send_to_claude.json      native messaging manifest template (install.sh fills in the path)
  install.sh, uninstall.sh
  test_host.py             unittest: protocol, atomic save, traversal, index, GC, pin
test/             node:test + jsdom, fixtures/ hand-written imitations of each site
```

No build step for the extension itself and no bundled dependencies. Dev dependencies (jsdom, web-ext) are for tests and packaging only.

```sh
npm test           # node --test with jsdom fixtures
npm run test:py    # python3 -m unittest (the helper, with a temp HOME)
npm run lint       # web-ext lint
npm run build      # web-ext build -> web-ext-artifacts/
```
