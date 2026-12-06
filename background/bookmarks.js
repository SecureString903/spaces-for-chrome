// Per-Space bookmark bars.
//
// Chrome has a single bookmarks bar shared by every window, so the bar
// reflects the most recently *switched-to* Space. Each Space owns a folder
// under "Other Bookmarks / Spaces"; on switch we move the bar's contents
// into the outgoing owner's folder and move the incoming Space's folder
// contents onto the bar. Bookmarks are only ever moved — never deleted —
// so no operation here can lose data.
//
// Invariant: while a Space owns the bar, its folder is empty (its contents
// ARE the bar). Stashing appends, so even if the invariant breaks (crash
// mid-swap, manual edits) the result is a harmless merge.

import { getSpaces, getSettings } from './state.js';

const K_FOLDERS = 'bookmarkFolders'; // spaceId -> folderId
const K_BAR_OWNER = 'barSpaceId'; // which Space's bookmarks are on the bar
const K_BAR_FOLDER = 'barFolderId'; // which folder the bar's contents came from
const ROOT_FOLDER_NAME = 'Spaces';
const ARCHIVE_FOLDER_NAME = 'Saved bar';

// ---- synced bar ledger ----
//
// Chrome syncs the bookmark tree itself, so when two computers share one
// profile they share ONE bookmarks bar — but each install used to track
// "who owns the bar" only locally, so the second machine would stash the
// bar's contents into the wrong Space's folder. The ledger is the shared
// record, in chrome.storage.sync: which Space's bookmarks are on the bar
// and which machine put them there. Names, not ids — Space ids and
// bookmark node ids are different on every machine; folder titles under
// the Spaces root are the cross-machine identity (the same rule the
// folder re-adoption logic already uses).
//
// Stewardship: the machine that last changed the bar (`by`) is its
// steward. Automatic reconciles (stash when the owner Space has no window)
// run only on the steward — the other machine's bar activity is none of
// ours. An explicit user action (switch, load-to-bar) may always take
// over; it stashes to the LEDGER's folder, not the local record, so a
// takeover never mis-files the other machine's bookmarks.

const K_LEDGER = 'barLedger'; // chrome.storage.sync
const K_MACHINE = 'machineId'; // chrome.storage.local

let machineIdPromise = null;
export function getMachineId() {
  machineIdPromise ??= (async () => {
    const { [K_MACHINE]: existing } = await chrome.storage.local.get(K_MACHINE);
    if (existing) return existing;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ [K_MACHINE]: id });
    return id;
  })();
  return machineIdPromise;
}

async function readLedger() {
  try {
    const { [K_LEDGER]: ledger } = await chrome.storage.sync.get(K_LEDGER);
    return ledger && typeof ledger === 'object' ? ledger : null;
  } catch {
    return null;
  }
}

async function writeLedger(ownerName, folderTitle) {
  try {
    await chrome.storage.sync.set({
      [K_LEDGER]: {
        owner: ownerName ?? null,
        folder: folderTitle ?? null,
        by: await getMachineId(),
        at: Date.now()
      }
    });
  } catch (e) {
    console.warn('Spaces: bar ledger write failed', e);
  }
}

// True when this machine may run AUTOMATIC bar maintenance: it is the
// steward, or no ledger exists yet (single-machine / pre-ledger profile).
export async function isBarSteward() {
  const ledger = await readLedger();
  if (!ledger || !ledger.by) return true;
  return ledger.by === (await getMachineId());
}

// The ledger names the folder the bar's contents came from; resolve that
// to a local node under the Spaces root (titles are the shared identity).
async function ledgerFolderId(ledger, { create = false } = {}) {
  if (!ledger?.folder) return null;
  try {
    const rootId = await getSpacesRootId();
    const children = await chrome.bookmarks.getChildren(rootId);
    const found = children.find((n) => !n.url && n.title === ledger.folder);
    if (found) return found.id;
    if (!create) return null;
    const made = await chrome.bookmarks.create({ parentId: rootId, title: ledger.folder });
    return made.id;
  } catch {
    return null;
  }
}

// Bring the local owner/folder records in line with a ledger written by
// another machine. Never moves a bookmark — Chrome sync transports those.
export async function adoptLedgerLocally(ledger = null) {
  try {
    ledger ??= await readLedger();
    if (!ledger) return;
    if (ledger.by === (await getMachineId())) return; // our own records are authoritative
    const spaces = await getSpaces();
    const ownerId = ledger.owner ? spaces.find((s) => s.name === ledger.owner)?.id ?? null : null;
    const folderId = await ledgerFolderId(ledger);
    if (!ledger.owner && !ledger.folder) {
      await chrome.storage.local.remove([K_BAR_OWNER, K_BAR_FOLDER]);
    } else {
      await chrome.storage.local.set({ [K_BAR_OWNER]: ownerId, [K_BAR_FOLDER]: folderId });
    }
  } catch (e) {
    console.warn('Spaces: ledger adoption failed', e);
  }
}

async function folderTitle(folderId) {
  const nodes = await chrome.bookmarks.get(folderId).catch(() => null);
  return nodes?.[0]?.title ?? null;
}

// All bar mutations are serialized through this queue so rapid switches
// can't interleave moves.
let queue = Promise.resolve();
function enqueue(fn) {
  queue = queue.then(fn, fn);
  return queue;
}

async function rootChildren() {
  const tree = await chrome.bookmarks.getTree();
  return tree[0].children ?? [];
}

// folderType is Chrome 134+; fall back to the well-known ids.
async function getBarNode() {
  const kids = await rootChildren();
  return kids.find((n) => n.folderType === 'bookmarks-bar') ?? kids.find((n) => n.id === '1') ?? kids[0];
}

async function getOtherNode() {
  const kids = await rootChildren();
  return kids.find((n) => n.folderType === 'other') ?? kids.find((n) => n.id === '2') ?? kids[kids.length - 1];
}

async function findOrCreateFolder(parentId, title) {
  const children = await chrome.bookmarks.getChildren(parentId);
  const existing = children.find((n) => !n.url && n.title === title);
  if (existing) return existing.id;
  const created = await chrome.bookmarks.create({ parentId, title });
  return created.id;
}

export async function getSpacesRootId() {
  const other = await getOtherNode();
  return findOrCreateFolder(other.id, ROOT_FOLDER_NAME);
}

export async function getSpaceFolderMap() {
  const { [K_FOLDERS]: map = {} } = await chrome.storage.local.get(K_FOLDERS);
  return map;
}

export function ensureSpaceFolder(spaceId, opts) {
  return folderForSpace(spaceId, opts);
}

// Explicitly adopt an existing folder as a Space's own (used when creating
// a Space whose name matches an orphaned folder — user-confirmed, so the
// implicit title-matching hazard doesn't apply).
export async function linkSpaceFolder(spaceId, folderId) {
  const { [K_FOLDERS]: map = {} } = await chrome.storage.local.get(K_FOLDERS);
  map[spaceId] = folderId;
  await chrome.storage.local.set({ [K_FOLDERS]: map });
}

async function folderForSpace(spaceId, { allowAdopt = true } = {}) {
  const { [K_FOLDERS]: map = {} } = await chrome.storage.local.get(K_FOLDERS);
  if (map[spaceId]) {
    const nodes = await chrome.bookmarks.get(map[spaceId]).catch(() => null);
    if (nodes?.[0] && !nodes[0].url) return map[spaceId];
  }
  const spaces = await getSpaces();
  const name = spaces.find((s) => s.id === spaceId)?.name || 'Space';
  const rootId = await getSpacesRootId();
  let folderId = null;
  if (allowAdopt) {
    // The mapping is lost or stale — Chrome sync merges can recreate
    // folders under new node ids. Re-adopt a same-named folder that no
    // other Space owns before creating an empty duplicate. (This never
    // fuses two Spaces: an owned folder is never adopted.)
    const owned = new Set(Object.values(map));
    const children = await chrome.bookmarks.getChildren(rootId).catch(() => []);
    folderId = children.find((n) => !n.url && !owned.has(n.id) && n.title === name)?.id ?? null;
  }
  if (!folderId) {
    const folder = await chrome.bookmarks.create({ parentId: rootId, title: name });
    folderId = folder.id;
  }
  map[spaceId] = folderId;
  await chrome.storage.local.set({ [K_FOLDERS]: map });
  return folderId;
}

async function moveChildren(fromId, toId) {
  const children = await chrome.bookmarks.getChildren(fromId);
  let index = (await chrome.bookmarks.getChildren(toId)).length;
  for (const child of children) {
    await chrome.bookmarks.move(child.id, { parentId: toId, index: index++ }).catch((e) => {
      console.warn('Spaces: could not move bookmark', child.title, e);
    });
  }
}

export function setBarOwner(spaceId) {
  return chrome.storage.local.set({ [K_BAR_OWNER]: spaceId });
}

export async function getBarNodeId() {
  const bar = await getBarNode();
  return bar?.id ?? null;
}

export async function getBarOwnerId() {
  const { [K_BAR_OWNER]: id } = await chrome.storage.local.get(K_BAR_OWNER);
  return id ?? null;
}

export async function getBarFolderId() {
  const { [K_BAR_FOLDER]: id } = await chrome.storage.local.get(K_BAR_FOLDER);
  return id ?? null;
}

// Returns the id if it names an existing folder, else null.
async function verifyFolder(id) {
  if (!id) return null;
  const nodes = await chrome.bookmarks.get(id).catch(() => null);
  return nodes?.[0] && !nodes[0].url ? id : null;
}

// Return the bar's current contents to the folder the synced ledger names
// (another machine may have changed the bar since our local record was
// written), then the locally recorded source folder, then the owner
// Space's folder (legacy fallback), then the archive.
async function stashBar(barId, spaces, ownerId, recordedFolderId) {
  const barChildren = await chrome.bookmarks.getChildren(barId);
  if (!barChildren.length) return null;
  let stashId = await ledgerFolderId(await readLedger(), { create: true });
  if (!stashId) stashId = await verifyFolder(recordedFolderId);
  if (!stashId && ownerId && spaces.some((s) => s.id === ownerId)) {
    stashId = await folderForSpace(ownerId);
  }
  if (!stashId) {
    stashId = await findOrCreateFolder(await getSpacesRootId(), ARCHIVE_FOLDER_NAME);
  }
  await moveChildren(barId, stashId);
  return stashId;
}

// Swap the bar from its current owner to targetSpaceId. `fallbackOwnerId`
// is the Space the calling window was showing — used the first time this
// feature runs, when no owner has been recorded yet.
//
// Calls are collapsed latest-wins: rapid focus changes in follow mode can
// queue many swaps, but only the newest target matters, and skipping the
// intermediates is safe because each swap reads the recorded owner fresh.
let swapSeq = 0;
export function swapBars(fallbackOwnerId, targetSpaceId) {
  const mySeq = ++swapSeq;
  return enqueue(async () => {
    try {
      if (mySeq !== swapSeq) return; // superseded by a newer swap
      const mode = (await getSettings()).bookmarkMode;
      if (mode === 'off') return;
      const store = await chrome.storage.local.get([K_BAR_OWNER, K_BAR_FOLDER]);
      const owner = store[K_BAR_OWNER] ?? fallbackOwnerId ?? null;
      const spaces = await getSpaces();
      const target = spaces.find((s) => s.id === targetSpaceId);
      if (!target) return;

      // The Space's bar shows its pinned folder when set, otherwise its
      // own folder. In 'pinned' mode only pinned Spaces touch the bar —
      // switching to an unpinned Space leaves it exactly as it is.
      const pinnedId = await verifyFolder(target.bookmarkFolderId);
      if (mode === 'pinned' && !pinnedId) return;
      const loadId = pinnedId ?? (await folderForSpace(targetSpaceId));
      const loadTitle = await folderTitle(loadId);
      const ledger = await readLedger();
      // Another machine already put this Space's bookmarks on the (synced)
      // bar: adopt the state instead of stashing and reloading what is
      // already there.
      if (ledger && ledger.owner === target.name && ledger.folder === loadTitle) {
        await chrome.storage.local.set({ [K_BAR_OWNER]: targetSpaceId, [K_BAR_FOLDER]: loadId });
        return;
      }
      const currentFolder =
        (await verifyFolder(store[K_BAR_FOLDER])) ??
        (owner && spaces.some((s) => s.id === owner) ? await folderForSpace(owner) : null);
      if (!ledger && owner === targetSpaceId && currentFolder === loadId) {
        await chrome.storage.local.set({ [K_BAR_OWNER]: targetSpaceId, [K_BAR_FOLDER]: loadId });
        return;
      }
      const bar = await getBarNode();
      if (!bar) return;

      await stashBar(bar.id, spaces, owner, currentFolder);
      await moveChildren(loadId, bar.id);
      await chrome.storage.local.set({ [K_BAR_OWNER]: targetSpaceId, [K_BAR_FOLDER]: loadId });
      await writeLedger(target.name, loadTitle);
    } catch (e) {
      console.warn('Spaces: bookmark bar swap failed', e);
    }
  });
}

// Explicitly put a folder's contents on the bookmarks bar right now
// ("on the fly"). Works in any bookmark mode — it's a direct user action.
export function loadFolderToBar(folderId, ownerSpaceId = null) {
  const mySeq = ++swapSeq; // participates in latest-wins with swapBars
  return enqueue(async () => {
    try {
      if (mySeq !== swapSeq) return;
      const loadId = await verifyFolder(folderId);
      if (!loadId) return;
      const store = await chrome.storage.local.get([K_BAR_OWNER, K_BAR_FOLDER]);
      if (store[K_BAR_FOLDER] === loadId) {
        // The record says this folder is already on the bar — but manual
        // bookmark edits (or cleanups) can leave that record stale. If the
        // folder still holds children, it clearly isn't loaded; proceed.
        const kids = await chrome.bookmarks.getChildren(loadId).catch(() => []);
        if (!kids.length) return; // genuinely already on the bar
      }
      const bar = await getBarNode();
      if (!bar) return;
      const spaces = await getSpaces();
      await stashBar(bar.id, spaces, store[K_BAR_OWNER] ?? ownerSpaceId ?? null, store[K_BAR_FOLDER]);
      await moveChildren(loadId, bar.id);
      const update = { [K_BAR_FOLDER]: loadId };
      if (ownerSpaceId) update[K_BAR_OWNER] = ownerSpaceId;
      await chrome.storage.local.set(update);
      const ownerName = ownerSpaceId ? spaces.find((s) => s.id === ownerSpaceId)?.name ?? null : null;
      await writeLedger(ownerName, await folderTitle(loadId));
    } catch (e) {
      console.warn('Spaces: load folder to bar failed', e);
    }
  });
}

// When the last window showing a Space closes, no on-screen window claims
// the bar any more: return its bookmarks to their folder so windows that
// aren't in a Space get an empty bar. No-op unless that Space owns the bar.
export function stashBarIfOwnedBy(spaceId) {
  const mySeq = ++swapSeq; // a newer swap supersedes the stash (it stashes itself)
  return enqueue(async () => {
    try {
      if (mySeq !== swapSeq) return;
      if ((await getSettings()).bookmarkMode === 'off') return;
      // Automatic maintenance: only the bar's steward machine stashes.
      // Another computer's Space is legitimately on the (synced) bar even
      // though no window here shows it.
      if (!(await isBarSteward())) return;
      const store = await chrome.storage.local.get([K_BAR_OWNER, K_BAR_FOLDER]);
      if (store[K_BAR_OWNER] !== spaceId) return;
      const bar = await getBarNode();
      if (!bar) return;
      const stashId = await stashBar(bar.id, await getSpaces(), spaceId, store[K_BAR_FOLDER]);
      await chrome.storage.local.remove([K_BAR_OWNER, K_BAR_FOLDER]);
      // Owner null = the bar is meant to be empty; the folder still names
      // where its contents went, so a machine that acts before the
      // bookmark moves finish syncing stashes strays to the same place.
      const dest = stashId ? await folderTitle(stashId) : (await readLedger())?.folder ?? null;
      await writeLedger(null, dest);
    } catch (e) {
      console.warn('Spaces: bar stash on window close failed', e);
    }
  });
}

// Keep the hidden folder's name in sync with the Space's name.
export function renameSpaceFolder(spaceId, newName) {
  return enqueue(async () => {
    try {
      const { [K_FOLDERS]: map = {} } = await chrome.storage.local.get(K_FOLDERS);
      if (!map[spaceId]) return;
      await chrome.bookmarks.update(map[spaceId], { title: newName }).catch(() => {});
    } catch (e) {
      console.warn('Spaces: bookmark folder rename failed', e);
    }
  });
}

// When a Space is deleted its bookmarks are never removed: if it owned the
// bar, its bookmarks are stashed into its folder, which remains under
// "Other Bookmarks / Spaces" as an archive.
export function onSpaceDeleted(spaceId) {
  return enqueue(async () => {
    try {
      const store = await chrome.storage.local.get([K_BAR_OWNER, K_BAR_FOLDER]);
      if (store[K_BAR_OWNER] === spaceId && (await isBarSteward())) {
        const bar = await getBarNode();
        if (bar) {
          const stashId = (await verifyFolder(store[K_BAR_FOLDER])) ?? (await folderForSpace(spaceId));
          const barChildren = await chrome.bookmarks.getChildren(bar.id);
          if (barChildren.length) await moveChildren(bar.id, stashId);
          await writeLedger(null, await folderTitle(stashId));
        }
        await chrome.storage.local.remove([K_BAR_OWNER, K_BAR_FOLDER]);
      }
      const { [K_FOLDERS]: map = {} } = await chrome.storage.local.get(K_FOLDERS);
      if (map[spaceId]) {
        delete map[spaceId];
        await chrome.storage.local.set({ [K_FOLDERS]: map });
      }
    } catch (e) {
      console.warn('Spaces: bookmark cleanup on delete failed', e);
    }
  });
}
