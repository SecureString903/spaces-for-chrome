// Service worker entry point: lifecycle, message routing, commands.

import { PALETTE, DEFAULT_SPACE_NAME, SCHEMA_VERSION } from '../shared/constants.js';
import * as state from './state.js';
import { initTracker } from './tracker.js';
import { switchSpace, cycleSpace, openTabsInNewWindow } from './switcher.js';
import {
  setBarOwner,
  renameSpaceFolder,
  onSpaceDeleted,
  swapBars,
  getSpacesRootId,
  getSpaceFolderMap,
  ensureSpaceFolder,
  loadFolderToBar,
  getBarFolderId,
  getBarNodeId,
  getBarOwnerId,
  linkSpaceFolder,
  stashBarIfOwnedBy,
  isBarSteward,
  adoptLedgerLocally,
  getMachineId
} from './bookmarks.js';

// If the Space that owns the bookmarks bar is not live in any window, its
// bookmarks go back to its folder — windows outside any Space get an empty
// bar. Safe to call often: it no-ops while the owner is on screen, and a
// queued swap to a live Space supersedes the stash.
async function reconcileBarOwner() {
  try {
    const ownerId = await getBarOwnerId();
    if (!ownerId) return;
    const live = new Set(Object.values(await state.getWinMap()));
    if (!live.has(ownerId)) stashBarIfOwnedBy(ownerId);
  } catch (e) {
    console.warn('Spaces: bar reconcile failed', e);
  }
}

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
initTracker();

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/welcome.html') }).catch(() => {});
  }
  // Stamp the storage format so future versions can migrate instead of
  // duck-typing shapes.
  chrome.storage.sync.set({ schemaVersion: SCHEMA_VERSION }).catch(() => {});
  chrome.storage.local.set({ schemaVersion: SCHEMA_VERSION }).catch(() => {});
  const spaces = await state.getSpaces();
  if (spaces.length) return;
  // First install: adopt the focused window into a default Space so the
  // extension is immediately live-tracking something.
  const id = state.newId();
  await state.setSpaces([
    { id, name: DEFAULT_SPACE_NAME, color: PALETTE[0].hex, emoji: '', order: 0 }
  ]);
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (win) {
    await state.updateWinMap((m) => {
      m[win.id] = id;
      return m;
    });
    await state.setSpaceTabs(id, await state.captureWindow(win.id));
  }
  // Whatever is on the bookmarks bar right now belongs to the first Space.
  await setBarOwner(id);
});

// After a browser restart (or an extension reload/update, which clears
// session storage) the window→Space map is empty. Re-associate windows to
// Spaces by comparing their tab URLs to each Space's saved snapshot
// (greedy best-match, one window per Space).
const NTP_PREFIXES = ['chrome://newtab', chrome.runtime.getURL('newtab/newtab.html')];
const isNtpUrl = (u) => NTP_PREFIXES.some((p) => u.startsWith(p));

async function reassociateWindows() {
  try {
    const existing = await state.getWinMap();
    if (Object.keys(existing).length) return; // already associated
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
    const spaces = await state.getSpaces();
    const candidates = [];
    for (const win of windows) {
      // New-tab pages carry no identity: a fresh blank window must never
      // "match" a Space whose snapshot is just a new tab — it stays
      // unmapped and the start page offers the Spaces instead.
      const urls = new Set(
        win.tabs.map((t) => t.url || t.pendingUrl).filter((u) => u && !isNtpUrl(u))
      );
      if (!urls.size) continue;
      for (const space of spaces) {
        const saved = await state.getSpaceTabs(space.id);
        const savedUrls = saved.tabs.map((t) => t.url).filter((u) => u && !isNtpUrl(u));
        if (!savedUrls.length) continue;
        const overlap = savedUrls.filter((u) => urls.has(u)).length;
        const score = overlap / Math.max(urls.size, savedUrls.length);
        // A restart-restored window matches its Space at ~1.0; a lower bar
        // adopts unrelated windows whose tabs then overwrite the Space.
        if (score >= 0.8) candidates.push({ score, windowId: win.id, spaceId: space.id });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const map = {};
    const chosen = [];
    const usedWindows = new Set();
    const usedSpaces = new Set();
    for (const c of candidates) {
      if (usedWindows.has(c.windowId) || usedSpaces.has(c.spaceId)) continue;
      map[c.windowId] = c.spaceId;
      chosen.push(c);
      usedWindows.add(c.windowId);
      usedSpaces.add(c.spaceId);
    }
    // An imperfect adoption is about to be live-tracked over the Space's
    // saved tabs — keep a backup first so a mismatch is recoverable.
    for (const c of chosen) {
      if (c.score >= 0.999) continue;
      const saved = await state.getSpaceTabs(c.spaceId);
      if (saved.tabs.length) {
        const name = spaces.find((s) => s.id === c.spaceId)?.name ?? 'Space';
        await state.pushBackup(`Before re-attaching “${name}” after restart`, saved);
      }
    }
    await state.updateWinMap((current) =>
      Object.keys(current).length ? current : map
    );
    // The bar may have been stashed when the last Space window closed
    // before shutdown — bring the focused window's Space back onto it.
    if (Object.keys(map).length) {
      const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      if (win && map[win.id]) swapBars(null, map[win.id]);
    }
  } catch (e) {
    console.warn('Spaces: window re-association failed', e);
  }
}

chrome.runtime.onStartup.addListener(() =>
  reassociateWindows().then(adoptLedgerLocally).then(reconcileBarOwner)
);
// Also run on every service-worker cold start: covers extension
// reload/update, where onStartup never fires but the session map is gone.
// The empty-map guard makes routine worker wake-ups a no-op. The ledger
// adoption brings local bar records in line with what another computer
// may have done to the synced bar while this one was off; the bar
// reconcile runs after re-association so a freshly re-attached Space
// counts as live before the bar is judged ownerless.
reassociateWindows().then(adoptLedgerLocally).then(reconcileBarOwner);

// Optional "follow focus" bookmark mode: when the user focuses a window in
// a different Space, bring that Space's bookmarks onto the bar.
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  try {
    const settings = await state.getSettings();
    if (settings.bookmarkMode !== 'follow') return;
    const map = await state.getWinMap();
    const spaceId = map[windowId];
    if (spaceId) swapBars(null, spaceId);
  } catch (e) {
    console.warn('Spaces: focus-follow bookmark swap failed', e);
  }
});

// Re-enabling bookmark management after 'off': the recorded bar owner is
// stale (the user may have switched Spaces and edited the bar while it was
// off). The bar's contents belong to whatever Space the user is looking at
// now.
let lastBookmarkMode = null;
state.getSettings().then((s) => (lastBookmarkMode = s.bookmarkMode));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.settings) {
    state.getSettings().then(async (s) => {
      const prevMode = lastBookmarkMode;
      lastBookmarkMode = s.bookmarkMode;
      if (prevMode === 'off' && s.bookmarkMode !== 'off') {
        // The mode setting syncs, so this transition fires on every
        // machine at once: only the bar's steward re-records an owner;
        // the others take their records from the ledger.
        if (await isBarSteward()) {
          const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
          const map = await state.getWinMap();
          await setBarOwner(win && map[win.id] ? map[win.id] : null);
        } else {
          await adoptLedgerLocally();
        }
      }
    });
  }
  // Another computer changed the synced bookmarks bar: align the local
  // owner/folder records with its ledger entry. The bookmarks themselves
  // travel through Chrome's own bookmark sync.
  if (changes.barLedger?.newValue) {
    getMachineId().then((me) => {
      if (changes.barLedger.newValue.by !== me) {
        adoptLedgerLocally(changes.barLedger.newValue);
      }
    });
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  let closedSpaceId = null;
  await state.updateWinMap((map) => {
    // Closing a window that was in a Space (e.g. by closing its last tab)
    // makes that Space the "last used" one, so the next fresh window's
    // start page can offer to resume it.
    if (map[windowId]) {
      closedSpaceId = map[windowId];
      state.setLastSpaceId(closedSpaceId);
    }
    delete map[windowId];
    return map;
  });
  // Whatever closed (even an unmapped window after an extension reload
  // left stale ownership behind), check whether the bar's owner Space is
  // still on screen — if not, its bookmarks return to its folder.
  reconcileBarOwner();
  // The window's side panel died with it; drop its open-state record.
  chrome.storage.session.remove('panelOpen:' + windowId).catch(() => {});
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'next-space') cycleSpace(1);
  else if (command === 'prev-space') cycleSpace(-1);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // closeSidePanel is answered by the open side panel page itself
  // (closed:true). Answering here too would race that reply — and when
  // this one wins, the start page's stale-state fallback reopens the
  // panel it just closed. Stay silent: no reply at all tells the start
  // page nothing was open.
  if (msg?.type === 'closeSidePanel') return;
  handleMessage(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true; // async response
});

// Read-only integration API for other extensions (e.g. a New Tab page that
// adapts to the current Space). Exposes only the window's Space identity —
// name, color, emoji/icon, homepage — never tabs, bookmarks, or history.
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'getSpaceContext') return;
  (async () => {
    const map = await state.getWinMap();
    const spaceId = msg.windowId != null ? map[msg.windowId] : null;
    if (!spaceId) return { ok: true, space: null };
    const space = (await state.getSpaces()).find((s) => s.id === spaceId);
    if (!space) return { ok: true, space: null };
    const icons = await state.getIcons();
    return {
      ok: true,
      space: {
        id: space.id,
        name: space.name,
        color: space.color,
        emoji: space.emoji ?? '',
        homepageUrl: space.homepageUrl ?? '',
        iconData: icons[space.id] ?? ''
      }
    };
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true;
});

async function handleMessage(msg) {
  switch (msg.type) {
    case 'getState': {
      const spaces = await state.getSpaces();
      const map = await state.getWinMap();
      const counts = {};
      for (const s of spaces) {
        counts[s.id] = (await state.getSpaceTabs(s.id)).tabs.length;
      }
      return {
        ok: true,
        spaces,
        winMap: map,
        counts,
        backups: await state.getBackups(),
        icons: await state.getIcons(),
        settings: await state.getSettings()
      };
    }

    case 'switchSpace':
      return switchSpace(msg.windowId, msg.spaceId);

    case 'createSpace': {
      const spaces = await state.getSpaces();
      const id = state.newId();
      const space = {
        id,
        name: (msg.name || '').trim() || 'Untitled',
        color: msg.color || PALETTE[spaces.length % PALETTE.length].hex,
        emoji: (msg.emoji || '').trim(),
        order: spaces.length
      };
      if (msg.homepageUrl) space.homepageUrl = msg.homepageUrl;
      await state.setSpaces([...spaces, space]);
      if (msg.iconData) await state.setIcon(id, msg.iconData);
      if (msg.linkFolderId) {
        const nodes = await chrome.bookmarks.get(msg.linkFolderId).catch(() => null);
        if (nodes?.[0] && !nodes[0].url) await linkSpaceFolder(id, msg.linkFolderId);
      }
      // Create the Space's folder right away so the panel's Bookmarks
      // section shows it from the first switch. allowAdopt stays off:
      // the create form's link checkbox was the explicit adopt decision.
      await ensureSpaceFolder(id, { allowAdopt: false }).catch(() => {});
      if (msg.fromWindowId != null) {
        // "Save this window as a Space": adopt its live tabs.
        await state.updateWinMap((m) => {
          m[msg.fromWindowId] = id;
          return m;
        });
        await state.setSpaceTabs(id, await state.captureWindow(msg.fromWindowId));
        state.setLastSpaceId(id);
      }
      return { ok: true, id };
    }

    case 'updateSpace': {
      const spaces = await state.getSpaces();
      const space = spaces.find((s) => s.id === msg.id);
      if (!space) return { ok: false, error: 'Space not found.' };
      const oldName = space.name;
      if (typeof msg.patch?.name === 'string') space.name = msg.patch.name.trim() || space.name;
      if (typeof msg.patch?.color === 'string') space.color = msg.patch.color;
      if (typeof msg.patch?.emoji === 'string') space.emoji = msg.patch.emoji.trim();
      if (msg.patch && 'bookmarkFolderId' in msg.patch) {
        if (msg.patch.bookmarkFolderId) space.bookmarkFolderId = msg.patch.bookmarkFolderId;
        else delete space.bookmarkFolderId;
      }
      if (msg.patch && 'homepageUrl' in msg.patch) {
        if (msg.patch.homepageUrl) space.homepageUrl = msg.patch.homepageUrl;
        else delete space.homepageUrl;
      }
      await state.setSpaces(spaces);
      if (msg.patch && 'iconData' in msg.patch) {
        await state.setIcon(space.id, msg.patch.iconData);
      }
      if (space.name !== oldName) renameSpaceFolder(space.id, space.name);
      return { ok: true };
    }

    case 'deleteSpace': {
      const map = await state.getWinMap();
      if (Object.values(map).includes(msg.id)) {
        return { ok: false, error: 'This Space is open in a window. Switch that window to another Space first.' };
      }
      const spaces = await state.getSpaces();
      if (spaces.length <= 1) return { ok: false, error: 'You need at least one Space.' };
      const space = spaces.find((s) => s.id === msg.id);
      if (!space) return { ok: false, error: 'Space not found.' };
      const snapshot = await state.getSpaceTabs(msg.id);
      if (snapshot.tabs.length) {
        await state.pushBackup(`Deleted Space “${space.name}”`, snapshot);
      }
      await state.setSpaces(
        spaces.filter((s) => s.id !== msg.id).map((s, i) => ({ ...s, order: i }))
      );
      await state.removeSpaceTabs(msg.id);
      await state.setIcon(msg.id, null);
      await onSpaceDeleted(msg.id);
      return { ok: true };
    }

    case 'getBookmarkContext': {
      // Everything the panel's Bookmarks section needs: the folders under
      // "Other Bookmarks / Spaces", the current Space, its mapped folder,
      // and its configured default view folder.
      const map = await state.getWinMap();
      const currentSpaceId = map[msg.windowId] ?? null;
      let rootId = null;
      let folders = [];
      try {
        rootId = await getSpacesRootId();
        const folderMap = await getSpaceFolderMap();
        const allSpaces = await state.getSpaces();
        const ownedIds = new Set(allSpaces.map((s) => folderMap[s.id]).filter(Boolean));
        folders = (await chrome.bookmarks.getChildren(rootId))
          .filter((n) => !n.url)
          .map((n) => ({ id: n.id, title: n.title, linked: ownedIds.has(n.id) }));
      } catch {
        return { ok: true, rootId: null, folders: [], currentSpaceId, defaultFolderId: null, barFolderId: null };
      }
      let defaultFolderId = null;
      let pinnedFolderId = null; // explicitly pinned (space.bookmarkFolderId) only
      if (currentSpaceId) {
        const spaceFolderId = (await getSpaceFolderMap())[currentSpaceId] ?? null;
        const spaces = await state.getSpaces();
        pinnedFolderId = spaces.find((s) => s.id === currentSpaceId)?.bookmarkFolderId ?? null;
        if (pinnedFolderId) {
          const node = await chrome.bookmarks.get(pinnedFolderId).catch(() => null);
          if (!node) pinnedFolderId = null;
        }
        defaultFolderId = pinnedFolderId ?? spaceFolderId;
      }
      return {
        ok: true,
        rootId,
        folders,
        currentSpaceId,
        defaultFolderId,
        pinnedFolderId,
        barFolderId: await getBarFolderId(),
        barNodeId: await getBarNodeId()
      };
    }

    case 'loadFolderToBar': {
      const map = await state.getWinMap();
      await loadFolderToBar(msg.folderId, map[msg.windowId] ?? null);
      return { ok: true };
    }

    case 'ensureSpaceFolder': {
      const folderId = await ensureSpaceFolder(msg.spaceId);
      return { ok: true, folderId };
    }

    case 'restoreBackup': {
      const backups = await state.getBackups();
      const backup = backups.find((b) => b.at === msg.at);
      if (!backup) return { ok: false, error: 'Backup not found.' };
      if (msg.mode === 'space') {
        const spaces = await state.getSpaces();
        const id = state.newId();
        const name =
          (msg.name || '').trim() ||
          `Restored ${new Date(backup.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
        await state.setSpaces([
          ...spaces,
          { id, name, color: PALETTE[spaces.length % PALETTE.length].hex, emoji: '', order: spaces.length }
        ]);
        await state.setSpaceTabs(id, {
          tabs: backup.tabs,
          groups: backup.groups ?? {},
          activeIndex: 0,
          updatedAt: Date.now()
        });
        return { ok: true, id, name };
      }
      const windowId = await openTabsInNewWindow(backup.tabs, backup.groups ?? {});
      return windowId != null ? { ok: true } : { ok: false, error: 'Could not open a window.' };
    }

    case 'deleteBackup': {
      await state.removeBackup(msg.at);
      return { ok: true };
    }

    case 'reorderSpaces': {
      const spaces = await state.getSpaces();
      const byId = new Map(spaces.map((s) => [s.id, s]));
      if (msg.order.length !== spaces.length || !msg.order.every((id) => byId.has(id))) {
        return { ok: false, error: 'Stale reorder request.' };
      }
      await state.setSpaces(msg.order.map((id, i) => ({ ...byId.get(id), order: i })));
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown message type: ${msg.type}` };
  }
}
