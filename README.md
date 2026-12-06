# Spaces — Workspaces for Chrome

[**Install from the Chrome Web Store**](https://chromewebstore.google.com/detail/jdjcfaiafbecejboconfcfamghlmmpjc)

Shift-style Spaces, natively in Chrome. Each Space is a named context (Work,
Personal, Project X…) with its own set of tabs. Switching Spaces saves and
closes the current window's tabs and opens the new Space's tabs in their
place — one clean window per context.

## Features

- **Swap-in-place switching** — the window's tabs are saved, closed, and
  replaced by the target Space's tabs. Restored tabs load lazily (on click)
  so big Spaces don't hammer your machine.
- **Live auto-save** — the active Space's tab list is continuously tracked
  (open, close, navigate, reorder, pin, group), so its state is always
  current. Chrome tab groups are preserved: their title, color, collapsed
  state, and membership are saved and rebuilt on switch and restore.
- **Side panel switcher** — create, rename, recolor, reorder (drag & drop),
  and delete Spaces; see and jump between the current window's tabs.
- **Per-window Spaces** — each Chrome window has its own active Space. A
  Space can be live in one window at a time; switching to a Space that's
  open elsewhere focuses that window.
- **Per-Space bookmark bars** — each Space has its own bookmarks bar.
  On switch, the bar's contents are stashed into a hidden folder under
  **Other Bookmarks → Spaces** and the incoming Space's bookmarks take
  their place. Bookmarks are only ever moved, never deleted; deleting a
  Space leaves its folder behind as an archive. Note: Chrome has a single
  bar shared by all windows, so the bar tracks the most recently
  switched-to Space — and when the last window showing the bar's Space
  closes, its bookmarks return to their folder, leaving windows outside
  any Space with an empty bar.
- **Bookmarks in the side panel** — a Bookmarks section shows any folder
  under *Other Bookmarks → Spaces*: pick a folder on the fly, drill into
  subfolders, click to open (Ctrl+click for a background tab), and ★ to
  bookmark the current tab into the folder. The bookmarks bar itself is
  viewable in the dropdown, and ↪ on any row moves it between the bar
  and Space folders — handy for sorting strays. ⬆ loads the viewed folder
  onto the real bookmarks bar immediately, and 📌 makes it the Space's
  default — in bar-swap modes, switching to the Space then puts that
  folder on the bar. Browsing in the panel only *reads* bookmarks, so
  panel-only use is the sync-friendly choice for multi-computer profiles.
- **Space-aware start page** — the New Tab page shows a clock, search,
  the current Space, and editable link groups with JSON import/export.
  Each group chooses where it shows — everywhere, any mix of Spaces,
  or the generic page shown outside any Space — plus a width (auto,
  2 columns, full row) and ▲▼ ordering, all set in edit mode, which
  lists every group (off-page ones dimmed) so anything can be managed
  from anywhere. A ☰ button opens the Spaces panel right from the page. A Space with a homepage
  URL sends every new tab straight there (open the page with `#edit` to
  bypass). A window that isn't in a Space gets the generic page with a
  pill for **every Space** — the last-used one leads as "Resume" — so
  you can jump into a Space without opening the panel (a Space already
  open elsewhere is focused instead). The look is yours too: dark, light,
  or match-system theme, over animated glass blobs, a solid color, or a
  photo you choose (kept on-device; see Options). Optional,
  off-by-default extras: weather (open-meteo, your
  coordinates only) and reachability dots for groups you mark internal.
- **Keyboard shortcuts** — `Ctrl+Shift+.` / `Ctrl+Shift+,` cycle Spaces
  (customizable at `chrome://extensions/shortcuts`).
- **Safety nets** — tabs are saved *before* anything closes, and the last 15
  replaced/deleted tab lists are kept as rolling backups. The panel's
  Backups section can reopen any of them in a new window, save one as a
  new Space, or delete it.
- **Restart-safe** — after a browser restart, restored windows are re-matched
  to their Spaces by comparing tab URLs.

No build step, no external services — plain JavaScript, and no data ever
leaves the browser. Spaces are deliberately **per-machine**: your tabs,
Spaces, icons, and backups stay on this computer. Only the options-page
preferences roam between your Chrome installs via Chrome sync.

## Install

The easy way: [Spaces — Workspaces for Chrome on the Chrome Web
Store](https://chromewebstore.google.com/detail/jdjcfaiafbecejboconfcfamghlmmpjc).

To run from source instead (unpacked):

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Click the Spaces toolbar icon to open the side panel.

On install, your current window is adopted into a default **General** Space.

## Project layout

```
manifest.json          MV3 manifest
background/            Service worker
  index.js             Lifecycle, message routing, commands, startup re-association
  state.js             Storage layer (local: Spaces, tab snapshots, icons, backups;
                       sync: settings; session: window→Space map)
  tracker.js           Debounced live tab tracking
  switcher.js          Swap-in-place switch engine + keyboard cycling
  bookmarks.js         Per-Space bookmark bar swapping
sidepanel/             Side panel UI (vanilla JS, light/dark aware)
shared/constants.js    Palette and shared constants
scripts/gen-icons.ps1  Regenerates icons/*.png
```

## Options

The gear icon in the panel (or the extension's Options entry) opens the
options page: bookmarks bar behavior (swap on switch / follow focused
window / only for pinned Spaces / off), lazy-load toggle, current-Space
display style, and how many backups to keep. A welcome page opens once
on first install. The "pinned Spaces" mode is the middle ground: the
bar is untouched except when switching to a Space whose folder you've
📌-pinned.

## Using the same Chrome profile on several computers

Chrome syncs bookmarks themselves, so there is one bookmarks bar shared
by all your signed-in computers: it shows the Space that was switched to
most recently on *any* of them, with the remaining Spaces' bookmarks
under **Other Bookmarks → Spaces**.

Spaces installs coordinate over a small synced ledger that records which
Space's bookmarks are on the bar and which computer put them there. An
explicit switch on any computer takes the bar over cleanly (outgoing
bookmarks are stashed into the folder the ledger names); automatic
tidying (emptying the bar when its Space's last window closes) runs only
on the computer that last set the bar, so installs never undo each
other. Spaces themselves, saved tabs, and start-page link groups remain
per-machine — create your Spaces on each computer (same names, so they
adopt the same synced bookmark folders) and move link groups with the
start page's JSON export/import.

Two practical notes: give Chrome sync a moment to settle before
switching Spaces on a second computer, and don't switch on two computers
at the same instant — a stray caught mid-sync is filed into the ledger's
folder rather than lost, but it's churn you can avoid.

## Integration API

Other extensions (e.g. a custom New Tab page) can ask which Space a window
is in:

```js
const res = await chrome.runtime.sendMessage(SPACES_EXTENSION_ID, {
  type: 'getSpaceContext',
  windowId: (await chrome.windows.getCurrent()).id
});
// res.space -> { id, name, color, emoji, homepageUrl, iconData } or null
```

Read-only, and exposes only the Space's identity and its optional homepage
URL (set per Space in the editor) — never tabs, bookmarks, or history.

## Releasing

1. Run through [TESTING.md](TESTING.md) (~20 min).
2. Bump `version` in `manifest.json`.
3. `scripts/package.ps1` → upload `dist/spaces-v<version>.zip` to the
   Chrome Web Store dashboard (listing copy lives in
   `store-assets/listing.md`).
