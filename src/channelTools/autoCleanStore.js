// autoCleanStore.js
//
// Saves Auto-Clean's settings AND its list of messages waiting to be deleted
// in ONE file per server: data/<serverId>.autoclean.json  (same data folder
// and same approach as the VM guard and DM-check features).
//
// Why not the main settings file? Other background jobs load the settings at
// the start of a run and save the whole file when they finish. If Auto-Clean
// lived there, a long job could overwrite a change an admin made while it was
// running - or a stack of messages waiting to be deleted. A separate file
// can't be clobbered that way.
//
// Writes are batched (at most one every few seconds per server) and atomic
// (written to a temp file, then renamed), so a crash can't leave half a file.
//
// Shape:
//   { version: 1, channels: { "<channelId>": {
//       enabled, delaySeconds, ignorePinned, exemptUsers[], exemptRoles[],
//       activeSinceMs, lastSeenId, pending[], lastError,
//       createdBy, createdAt, updatedBy, updatedAt } } }

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "..", "data");
const SAVE_DELAY_MS = 3000;

const states = new Map(); // guildId -> { state, fileExisted, timer, dirty }

function fileFor(guildId) {
  return path.join(DATA_DIR, `${guildId}.autoclean.json`);
}

function emptyState() {
  return { version: 1, channels: {} };
}

function readFromDisk(guildId) {
  const file = fileFor(guildId);
  if (!fs.existsSync(file)) return { state: emptyState(), fileExisted: false };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const state = { version: 1, channels: saved.channels || {} };
    for (const cfg of Object.values(state.channels)) {
      cfg.exemptUsers = cfg.exemptUsers || [];
      cfg.exemptRoles = cfg.exemptRoles || [];
      cfg.pending = Array.isArray(cfg.pending) ? cfg.pending : [];
    }
    return { state, fileExisted: true };
  } catch (error) {
    // Never treat a damaged file as empty - the next save would erase it.
    // Keep it aside for inspection and start clean, loudly.
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch (renameError) { /* nothing more we can do */ }
    console.error(`[autoClean] ⚠️ ${file} was unreadable (${error.message}). Saved a copy as ${aside} and started fresh.`);
    return { state: emptyState(), fileExisted: false };
  }
}

// The live, shared state for a server (loaded from disk the first time).
function getState(guildId) {
  let entry = states.get(guildId);
  if (!entry) {
    const { state, fileExisted } = readFromDisk(guildId);
    entry = { state, fileExisted, timer: null, dirty: false };
    states.set(guildId, entry);
  }
  return entry.state;
}

function writeNow(guildId) {
  const entry = states.get(guildId);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (!entry.dirty) return;
  // Don't create a file for a server that has never used Auto-Clean.
  if (Object.keys(entry.state.channels).length === 0 && !entry.fileExisted) {
    entry.dirty = false;
    return;
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = fileFor(guildId);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(entry.state));
    fs.renameSync(temp, file);
    entry.fileExisted = true;
    entry.dirty = false;
  } catch (error) {
    console.error(`[autoClean] Couldn't save data for ${guildId}:`, error.message);
    entry.timer = setTimeout(() => writeNow(guildId), 10000); // try again shortly
  }
}

// Mark a server's data as changed; it is written a few seconds from now.
function saveSoon(guildId) {
  const entry = states.get(guildId);
  if (!entry) return;
  entry.dirty = true;
  if (!entry.timer) entry.timer = setTimeout(() => writeNow(guildId), SAVE_DELAY_MS);
}

// Writes everything immediately (used when the bot is shutting down).
function flushAll() {
  for (const guildId of states.keys()) writeNow(guildId);
}

// Swaps in a server's whole Auto-Clean state (used when restoring a backup) and saves it now.
function replaceState(guildId, incoming) {
  const channels = (incoming && incoming.channels) || {};
  for (const cfg of Object.values(channels)) {
    cfg.exemptUsers = cfg.exemptUsers || [];
    cfg.exemptRoles = cfg.exemptRoles || [];
    cfg.pending = Array.isArray(cfg.pending) ? cfg.pending : [];
  }
  const state = { version: 1, channels };
  let entry = states.get(guildId);
  if (!entry) {
    entry = { state, fileExisted: true, timer: null, dirty: true };
    states.set(guildId, entry);
  } else {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.state = state;
    entry.fileExisted = true;
    entry.dirty = true;
  }
  writeNow(guildId);
}

function allStates() {
  return [...states.entries()].map(([guildId, entry]) => [guildId, entry.state]);
}

module.exports = { getState, saveSoon, flushAll, allStates, replaceState, fileFor };
