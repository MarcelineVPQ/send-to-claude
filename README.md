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
| Send screenshot (visible) | right-click → **Send screenshot (visible)** | **Ctrl+Alt+S** |
| Send screenshot (full page) | right-click → **Send screenshot (full page)** | **Ctrl+Alt+F** |
| Send page + screenshot | right-click → **Send page + screenshot** | none (set one if you like) |
| Pick an area to send | right-click → **Pick an area to send** | **Ctrl+Alt+P** |

Right-clicking the toolbar button lists the same actions (everything except the plain send, which is the left click).

All shortcuts can be changed in `about:addons` → gear icon → **Manage Extension Shortcuts**.

Why not Ctrl+Shift+Y: on Linux, Firefox already uses Ctrl+Shift+Y to open the Downloads library. Ctrl+Shift+U is free in Firefox, but if you ever enable IBus as an input method it uses Ctrl+Shift+U for Unicode entry; remap it then.

Why Ctrl+Alt for screenshots: nearly every Ctrl+Shift letter is taken by Firefox or its DevTools (Ctrl+Shift+S is Firefox's own screenshot tool). Firefox's Ctrl+Alt shortcuts are R, X, U and Z, so S, F and P are free there, and KDE has no Ctrl+Alt+S/F/P by default (its Sleep is Meta+Ctrl+Alt+S). On Windows Ctrl+Alt acts as AltGr, so on layouts that type a character with AltGr+S or AltGr+F, remap these.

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
- Reads the DOM of the current tab only (`activeTab`; no host permissions, no `<all_urls>`). Screenshots also rely on `activeTab`: Firefox allows `captureVisibleTab` / `captureTab` for the tab you just clicked in, nothing else.
- Makes no network requests and has no telemetry. The Markdown goes to a local file and your clipboard, nowhere else.
- Image and link URLs are written into the file as text; they are not fetched.

## Permissions

| Permission | Why |
|---|---|
| `activeTab` | Read and screenshot the tab you clicked in, only at that moment. No host permissions. |
| `scripting` | Inject the extractor (and the expander) into that tab. |
| `downloads` | Save files to `claude-inbox/`, and look up the name Firefox actually gave a file. |
| `clipboardWrite` | Copy the Markdown to the clipboard. |
| `menus` | The right-click items on the page and on the toolbar button. |
| `storage` | Remember which picker button you used last (`storage.local`, one value, never synced). |

Screenshots need no extra permission: `tabs.captureVisibleTab` and `tabs.captureTab` work with `activeTab`.

## Install (Firefox Developer Edition)

Build the `.xpi` (or use the one in `web-ext-artifacts/`):

```sh
npm install
npm run build      # -> web-ext-artifacts/send_to_claude-1.1.0.xpi
```

**Permanent install (unsigned):**

1. Open `about:config` and set `xpinstall.signatures.required` to `false` (Developer Edition and Nightly allow this; release Firefox does not).
2. Open `about:addons` → gear icon → **Install Add-on From File…** → pick `web-ext-artifacts/send_to_claude-1.1.0.xpi`.
3. Optional: pin the button via the toolbar's extensions menu.

**Temporary install (until Firefox restarts):** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `extension/manifest.json` (or the `.xpi`).

Some pages cannot be read by any extension (`about:` pages, addons.mozilla.org, Reader View, PDFs). The badge shows **!** there.

If your downloads folder is not `~/Downloads`, the files land in `<your downloads folder>/claude-inbox/`. If Firefox is set to "Always ask where to save files", it may still ask; the extension requests `saveAs: false`.

## Development

```
extension/
  manifest.json   MV3, gecko id send-to-claude@42pixelstudios.com
  background.js   click/menu/shortcut handlers, download, clipboard, badge, screenshots
  capture.js      screenshot math (tiles, caps, scale, page rects), file names, companion .md; pure functions
  picker.js       element picker overlay (closed shadow root); pure walking/placement helpers + start()
  extract.js      extractors (selection, shreddit, old reddit, generic); pure functions on a Document
  expand.js       "expand all" loop: click page controls, wait for the DOM to settle, with caps
  md.js           HTML → Markdown converter, front matter, slug and filename helpers
  icons/          original icon (speech bubble + arrow), SVG source + PNGs
test/
  extract.test.js node:test + jsdom
  expand.test.js  fake "more" buttons that append comments: caps, cancel, settle detection
  capture.test.js tiling and caps, scroll-offset rect math, file names, companion front matter
  picker.test.js  parent/child walking (incl. shadow roots), overlay lifecycle, wheel/bar math, captureElement
  fixtures/       hand-written HTML imitating shreddit, old reddit and a generic article
```

No build step for the extension itself and no bundled dependencies. Dev dependencies (jsdom, web-ext) are for tests and packaging only.

```sh
npm test           # node --test with jsdom fixtures
npm run lint       # web-ext lint
npm run build      # web-ext build -> web-ext-artifacts/
```
