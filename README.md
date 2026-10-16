# Send to Claude

A small Firefox extension. You read a page in your own logged-in browser, click the toolbar button (or right-click → **Send to Claude**), and the readable content of that page is saved as clean Markdown so Claude Code can read the file.

- Saved to `~/Downloads/claude-inbox/<YYYY-MM-DD-HHMM>-<slug>.md` (your Firefox downloads folder, subfolder `claude-inbox`).
- Also copied to the clipboard.
- The toolbar badge shows **✓** for about 2 seconds, or **!** on failure (hover the button to see the reason).

## Triggers and shortcuts

| Action | Toolbar / menu | Default shortcut |
|---|---|---|
| Send to Claude | toolbar button; right-click → **Send to Claude** (page or selection) | **Ctrl+Shift+L** |
| Expand all, then send | right-click → **Expand all, then send to Claude** | **Ctrl+Shift+U** |

Both shortcuts can be changed in `about:addons` → gear icon → **Manage Extension Shortcuts**.

Why not Ctrl+Shift+Y: on Linux, Firefox already uses Ctrl+Shift+Y to open the Downloads library. Ctrl+Shift+U is free in Firefox, but if you ever enable IBus as an input method it uses Ctrl+Shift+U for Unicode entry; remap it then.

## Expand all, then send

For Reddit threads, this clicks the page's own expand controls first, then captures as usual:

- New Reddit: "N more replies" / "View more comments" loaders in the comment tree, and collapsed comments.
- Old Reddit: "load more comments" links and the `[+]` on collapsed comments. Links that would leave the page ("continue this thread") are never clicked.

It works in rounds: click what is visible, wait until the page stops changing (no DOM changes for 0.8 s), repeat. Limits: 15 rounds, 60 seconds in total, 25 clicks per round, 150–250 ms between clicks, so it behaves like a person clicking. The extension makes no requests of its own; any loading is done by Reddit's page in response to the clicks.

The badge shows **…** and then the round number while it works. Press **Esc** in the page, or click the toolbar button (or the shortcut, or the menu item) again, to stop early: what is loaded so far is sent. The file notes the result, e.g. `*212 comments loaded of 340 · expanded: 6 rounds, 48 clicks*`, plus `expanded:` (and `expand_stopped:` if a limit or cancel ended it) in the front matter.

On other sites it just sends the page (no expansion).

## What it extracts

1. **Selection** – if text is selected, only the selection is sent.
2. **Reddit, new UI** (`www.reddit.com`): the post (title, author, score, subreddit, body or outbound link) and the comments loaded on the page, as a quote tree by depth: `**u/author** (score)`. The file notes "N comments loaded of M"; it only includes what is in the page, so use **Expand all, then send** (or expand threads by hand) to get more.
3. **Reddit, old UI** (`old.reddit.com`, or the old design served on `www.reddit.com`): same output, read from the old markup.
4. **Any other page**: the best of `<article>`, `<main>`, `[role=main]`, else `<body>`, with navigation, headers, footers, sidebars, forms, scripts and hidden elements removed. Headings, paragraphs, lists, links, quotes, code blocks, images (alt + URL) and simple tables become Markdown.

If a site-specific extractor finds nothing, the generic one is used. Every file starts with front matter:

```yaml
---
source: "https://…"
title: "…"
site: "www.example.com"
captured_at: "2026-10-15T12:00:00.000Z"
extractor: "generic-article"
---
```

## Privacy

- Runs only when you click or press a shortcut. Nothing runs in the background, nothing crawls.
- "Expand all" only clicks the current tab's own buttons; it never opens other pages or makes requests.
- Reads the DOM of the current tab only (`activeTab`; no host permissions, no `<all_urls>`).
- Makes no network requests and has no telemetry. The Markdown goes to a local file and your clipboard, nowhere else.
- Image and link URLs are written into the file as text; they are not fetched.

## Install (Firefox Developer Edition)

Build the `.xpi` (or use the one in `web-ext-artifacts/`):

```sh
npm install
npm run build      # -> web-ext-artifacts/send_to_claude-1.0.0.xpi
```

**Permanent install (unsigned):**

1. Open `about:config` and set `xpinstall.signatures.required` to `false` (Developer Edition and Nightly allow this; release Firefox does not).
2. Open `about:addons` → gear icon → **Install Add-on From File…** → pick `web-ext-artifacts/send_to_claude-1.0.0.xpi`.
3. Optional: pin the button via the toolbar's extensions menu.

**Temporary install (until Firefox restarts):** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `extension/manifest.json` (or the `.xpi`).

Some pages cannot be read by any extension (`about:` pages, addons.mozilla.org, Reader View, PDFs). The badge shows **!** there.

If your downloads folder is not `~/Downloads`, the files land in `<your downloads folder>/claude-inbox/`. If Firefox is set to "Always ask where to save files", it may still ask; the extension requests `saveAs: false`.

## Development

```
extension/
  manifest.json   MV3, gecko id send-to-claude@42pixelstudios.com
  background.js   click/menu handlers, download, clipboard, badge
  extract.js      extractors (selection, shreddit, old reddit, generic); pure functions on a Document
  expand.js       "expand all" loop: click page controls, wait for the DOM to settle, with caps
  md.js           HTML → Markdown converter, front matter, slug and filename helpers
  icons/          original icon (speech bubble + arrow), SVG source + PNGs
test/
  extract.test.js node:test + jsdom
  expand.test.js  fake "more" buttons that append comments: caps, cancel, settle detection
  fixtures/       hand-written HTML imitating shreddit, old reddit and a generic article
```

No build step for the extension itself and no bundled dependencies. Dev dependencies (jsdom, web-ext) are for tests and packaging only.

```sh
npm test           # node --test with jsdom fixtures
npm run lint       # web-ext lint
npm run build      # web-ext build -> web-ext-artifacts/
```
