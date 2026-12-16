// alarmStore.js
//
// Saves each server's alarms in data/<serverId>.alarms.json (same data folder and
// approach as the other feature stores: its own file so a background job saving the
// main settings can never overwrite it). Writes are immediate and atomic - alarms
// change rarely, and losing one would defeat the point.
//
// Shape: { version: 1, nextId, offsetMinutes, alarms: { "<id>": {
//   id, at, baseAt, reason, channelId, pingRoleId, pingUserId, repeat,
//   createdBy, createdAt, retryAt, attempts, lastFiredAt } } }
//   at      the next time it should go off (UTC milliseconds)
//   baseAt  the original time (repeats are worked out from it, so "monthly on the 31st" stays on the 31st)

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "..", "data");
const states = new Map();

const fileFor = (guildId) => path.join(DATA_DIR, `${guildId}.alarms.json`);

function normalise(raw) {
  const state = { version: 1, nextId: 1, offsetMinutes: 0, alarms: {} };
  if (raw && typeof raw === "object") {
    state.nextId = Number.isFinite(raw.nextId) ? raw.nextId : 1;
    state.offsetMinutes = Number.isFinite(raw.offsetMinutes) ? raw.offsetMinutes : 0;
    state.alarms = raw.alarms && typeof raw.alarms === "object" ? raw.alarms : {};
    for (const id of Object.keys(state.alarms)) state.nextId = Math.max(state.nextId, Number(id) + 1);
  }
  return state;
}

function readFromDisk(guildId) {
  const file = fileFor(guildId);
  if (!fs.existsSync(file)) return normalise(null);
  try {
    return normalise(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    // Never treat a damaged file as empty: the next save would erase it.
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch (renameError) { /* nothing more we can do */ }
    console.error(`[alarms] ⚠️ ${file} was unreadable (${error.message}). Kept a copy as ${aside} and started fresh.`);
    return normalise(null);
  }
}

function getState(guildId) {
  if (!states.has(guildId)) states.set(guildId, readFromDisk(guildId));
  return states.get(guildId);
}

function save(guildId) {
  const state = states.get(guildId);
  if (!state) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = fileFor(guildId);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 1));
    fs.renameSync(temp, file);
  } catch (error) {
    console.error(`[alarms] Couldn't save alarms for ${guildId}:`, error.message);
  }
}

// Swaps in a server's whole alarm state (used when restoring a backup) and saves it.
function replaceState(guildId, incoming) {
  states.set(guildId, normalise(incoming));
  save(guildId);
}

function allStates() {
  return [...states.entries()];
}

module.exports = { getState, save, replaceState, allStates, fileFor };
