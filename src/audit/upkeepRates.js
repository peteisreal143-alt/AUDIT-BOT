// upkeepRates.js
//
// MEASURES how fast each nation really uses its stockpile, from live game data.
//
// The game does not tell us a nation's daily consumption (its Revenue page is worked out on
// the game's servers and isn't in the API). What the API does give is exactly what a nation
// HAS right now. So the bot writes down every member's stockpile each check (about hourly)
// and works out the real rate from how it changes turn by turn.
//
// Why this beats a formula: it automatically includes everything that affects a nation -
// population, farms and seasons, military upkeep, buildings, projects, policies, war - without
// anyone configuring or modelling any of it, and it follows changes as they happen.
//
// How the rate is measured (per resource, per nation):
//   * Stocks only change when a turn is processed (every 2 hours), so readings are kept one
//     per game turn and compared turn to turn: the change per turn between neighbouring readings.
//   * Turns where the stock FELL show consumption. Turns where it ROSE could be production OR
//     you sending upkeep, so they are never used as a rate (and a top-up can't hide real use).
//   * The rate is the MEDIAN of the falls over the last 24 turns (2 days), so one odd turn - a
//     purchase, a trade, a partly-cancelled-out deposit - can't distort it.
//   * It needs at least 3 falls to give a number. With none at all over enough readings the
//     nation is "not draining" (it makes as much as it uses). Otherwise it is "still learning".
//
// Readings are kept in data/<serverId>.upkeephistory.json (about 3 days per nation). They are
// derived data: if the file is ever lost the bot simply relearns within a few hours, so it is
// not part of the backups.

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "..", "data");
const TURN_MS = 2 * 3600 * 1000;
const TURNS_PER_DAY = 12;
const KEEP_READINGS = 36; // about 3 days
const WINDOW_TURNS = 24; // measure over the last 2 days
const MIN_FALLS = 3;
const MIN_FLAT_PAIRS = 3;

const RESOURCES = ["money", "food", "coal", "oil", "uranium", "iron", "bauxite", "lead"];

const cache = new Map(); // guildId -> { version, nations: { id: { o: [[turn, ...values]] } } }

const fileFor = (guildId) => path.join(DATA_DIR, `${guildId}.upkeephistory.json`);

function load(guildId) {
  if (cache.has(guildId)) return cache.get(guildId);
  let state = { version: 1, nations: {} };
  const file = fileFor(guildId);
  if (fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved && typeof saved.nations === "object") state = { version: 1, nations: saved.nations };
    } catch (error) {
      console.error(`[upkeepRates] Couldn't read ${file} (${error.message}); relearning from scratch.`);
    }
  }
  cache.set(guildId, state);
  return state;
}

function save(guildId) {
  const state = cache.get(guildId);
  if (!state) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = fileFor(guildId);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state));
    fs.renameSync(temp, file);
  } catch (error) {
    console.error(`[upkeepRates] Couldn't save readings for ${guildId}:`, error.message);
  }
}

const turnOf = (ms) => Math.floor(ms / TURN_MS);

function readable(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Writes down every nation's stockpile for this game turn (one reading per nation per turn:
// a second check in the same turn just replaces the first).
function record(guildId, nations, now = Date.now()) {
  const state = load(guildId);
  const turn = turnOf(now);
  const present = new Set();
  for (const nation of nations) {
    const id = String(nation.id);
    present.add(id);
    const row = [turn, ...RESOURCES.map((r) => (readable(nation[r]) ? nation[r] : null))];
    const entry = state.nations[id] || (state.nations[id] = { o: [] });
    const last = entry.o[entry.o.length - 1];
    if (last && last[0] === turn) entry.o[entry.o.length - 1] = row;
    else entry.o.push(row);
    if (entry.o.length > KEEP_READINGS) entry.o.splice(0, entry.o.length - KEEP_READINGS);
  }
  for (const id of Object.keys(state.nations)) if (!present.has(id)) delete state.nations[id]; // left the alliance
  save(guildId);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Returns null while still learning, or:
//   { flat: true, readings }                          not draining (makes as much as it uses)
//   { flat: false, burnPerDay, falls, hours, readings }  using this much more than it makes, per day
function measure(guildId, nationId, resource, now = Date.now()) {
  const column = RESOURCES.indexOf(resource) + 1;
  if (column === 0) return null;
  const entry = load(guildId).nations[String(nationId)];
  if (!entry) return null;

  const since = turnOf(now) - WINDOW_TURNS;
  const readings = entry.o.filter((r) => r[0] >= since && readable(r[column]));
  if (readings.length < 2) return null;

  const falls = [];
  let pairs = 0;
  for (let i = 1; i < readings.length; i += 1) {
    const turns = readings[i][0] - readings[i - 1][0];
    if (turns <= 0) continue;
    pairs += 1;
    const change = (readings[i][column] - readings[i - 1][column]) / turns; // per turn
    if (change < 0) falls.push(-change);
  }
  const hours = (readings[readings.length - 1][0] - readings[0][0]) * 2;
  if (falls.length >= MIN_FALLS) {
    return { flat: false, burnPerDay: median(falls) * TURNS_PER_DAY, falls: falls.length, hours, readings: readings.length };
  }
  if (falls.length === 0 && pairs >= MIN_FLAT_PAIRS) return { flat: true, readings: readings.length, hours };
  return null;
}

// How many readings we hold for a nation (to say "learning" honestly).
function readingCount(guildId, nationId) {
  const entry = load(guildId).nations[String(nationId)];
  return entry ? entry.o.length : 0;
}

// --- shared rules about "how low is too low" ---------------------------------------------------

// /set_resource_policy sets the TARGET buffer: how many days of upkeep you top a nation up to.
// An alert has to fire LOWER than that, or a nation you topped up yesterday would alert today
// (it naturally falls below its target the moment it starts using it). Default: 40% of the
// target, at least 1 day (a 5-day buffer alerts below 2 days).
function lowStockDays(settings) {
  const config = settings.resourceAlerts || {};
  if (config.warnDays !== null && config.warnDays !== undefined && Number.isFinite(Number(config.warnDays))) return Number(config.warnDays);
  const buffer = Number(settings.resourcePolicy && settings.resourcePolicy.upkeepBufferDays);
  const target = Number.isFinite(buffer) && buffer > 0 ? buffer : 5;
  return Math.max(1, Math.round(target * 0.4));
}

function bufferDays(settings) {
  const buffer = Number(settings.resourcePolicy && settings.resourcePolicy.upkeepBufferDays);
  return Number.isFinite(buffer) && buffer > 0 ? buffer : 5;
}

// For tests.
function _reset() {
  cache.clear();
}

module.exports = {
  RESOURCES,
  TURNS_PER_DAY,
  record,
  measure,
  readingCount,
  lowStockDays,
  bufferDays,
  fileFor,
  _reset
};
