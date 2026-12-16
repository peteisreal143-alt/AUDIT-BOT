// backup.js
//
// Full backup and restore of EVERYTHING the bot keeps for one server.
//
// What a backup contains
//   settings   the whole main settings file: every configuration (including IA alerts,
//              cooldown/project/resource alerts, tiers, roles, UNSC, defaulters ...),
//              the audit history, and the members' linked API keys (still encrypted).
//   stores     the four separate state files:
//                vmguard      VM Guard settings, VM tracking, review requests, and the roles
//                             that were removed from members in VM (so they can be restored)
//                checkdms     DM reminder settings + who was already messaged
//                projectbuys  what projects/cities each member had (for the buy alerts)
//                autoclean    Auto-Clean channels, their rules and the queue of messages
//                alarms       the reminders set with /alarm, and the server's alarm timezone
//
// Nothing is picked from a list of field names, so settings added in the future are
// included automatically - that was the bug in the old backup (a fixed list of 20 fields).
//
// Restoring
//   - pauses the background scheduler first, so a running job can't write old data
//     back over the restore (see maintenance.js);
//   - saves a safety copy of the current data to data/backups/<server>/<time>/ first;
//   - audit history is MERGED (nothing recorded since the backup is lost);
//   - API keys are only restored if this bot can decrypt them (same ENCRYPTION_KEY);
//   - everything else is restored exactly as it was, and the parts that live in memory
//     (Auto-Clean, project alerts) are reloaded straight away.
//   Older-style backups (settings only, "version 1.0") can still be restored.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { getSettings, saveSettings } = require("./db");
const { decrypt } = require("./crypto");
const maintenance = require("./maintenance");
const autoCleanStore = require("./channelTools/autoCleanStore");
const autoClean = require("./channelTools/autoClean");
const alarmStore = require("./alarms/alarmStore");
const alarmEngine = require("./alarms/alarmEngine");
const { flushProjectBuy, forgetGuild } = require("./audit/projectBuyWatcher");

const DATA_DIR = path.join(__dirname, "..", "data");
const FORMAT = "tun-audit-full-backup";
const VERSION = "2.0";
const PRETTY_LIMIT = 8 * 1024 * 1024; // readable (indented) up to this size, compressed beyond it
const ATTACHMENT_LIMIT = 24 * 1024 * 1024; // Discord's upload limit is 25 MB
const KEEP_SAFETY_COPIES = 10;

const STORES = [
  { key: "vmguard", label: "VM Guard (settings, VM tracking, removed roles)" },
  { key: "checkdms", label: "DM check reminders" },
  { key: "projectbuys", label: "Project & city alert memory" },
  { key: "autoclean", label: "Auto-Clean channels and queue" },
  { key: "alarms", label: "Alarms (reminders)" }
];

// Fields an old-style (v1.0) backup could hold. Only used to read those older files.
const LEGACY_FIELDS = [
  "alliance", "mmr", "scores", "gradeThresholds", "warchestPolicy", "resourcePolicy", "memberWarchestOverrides",
  "infraCapTiers", "activityLimitHours", "raidPolicy", "roleMap", "tierRoles", "tierRoleSync", "autoNotify",
  "scheduledReports", "unscRotation", "auditChannelId", "lastNotified", "inactivityDemotion", "demotionLog"
];

class BackupTooBigError extends Error {}
class BackupFormatError extends Error {}

const storeFile = (guildId, key) => path.join(DATA_DIR, `${guildId}.${key}.json`);
const settingsFile = (guildId) => path.join(DATA_DIR, `${guildId}.json`);
const clone = (value) => JSON.parse(JSON.stringify(value));

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

function readStore(guildId, key) {
  const file = storeFile(guildId, key);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(raw);
  } catch (error) {
    // Keep the damaged text so nothing is lost, but mark it so a restore skips it.
    return { _unreadable: true, raw };
  }
}

// --- making a backup ---------------------------------------------------------------------

function buildBackup(guildId, { includeHistory = true, includeKeys = true, exportedBy = "unknown" } = {}) {
  // Write anything still waiting in memory to disk first, so the backup is current.
  autoClean.flush();
  flushProjectBuy();

  const settings = clone(getSettings(guildId));
  if (!includeHistory) settings.auditHistory = [];
  if (!includeKeys) settings.linkedApiKeys = {};

  const stores = {};
  for (const { key } of STORES) stores[key] = readStore(guildId, key);

  return {
    _format: FORMAT,
    _version: VERSION,
    _exportedAt: new Date().toISOString(),
    _exportedBy: exportedBy,
    _guildId: guildId,
    _includes: { auditHistory: !!includeHistory, apiKeys: !!includeKeys },
    settings,
    stores
  };
}

// Turns a backup into a file: readable JSON normally, compressed if it is very large.
function serialize(backup, guildId) {
  const date = new Date().toISOString().split("T")[0];
  const base = `tun-audit-full-backup-${guildId}-${date}`;
  const pretty = JSON.stringify(backup, null, 2);
  let buffer;
  let filename;
  if (Buffer.byteLength(pretty) <= PRETTY_LIMIT) {
    buffer = Buffer.from(pretty, "utf8");
    filename = `${base}.json`;
  } else {
    buffer = zlib.gzipSync(Buffer.from(JSON.stringify(backup), "utf8"));
    filename = `${base}.json.gz`;
  }
  if (buffer.length > ATTACHMENT_LIMIT) {
    throw new BackupTooBigError(
      `The backup is ${(buffer.length / 1048576).toFixed(1)} MB, over Discord's upload limit. Try again with include_history:False (audit history is the largest part).`
    );
  }
  return { buffer, filename, compressed: filename.endsWith(".gz"), bytes: buffer.length };
}

// --- reading a backup file ------------------------------------------------------------------

function parseBackup(buffer) {
  let data = buffer;
  if (data.length > 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      data = zlib.gunzipSync(data, { maxOutputLength: 300 * 1024 * 1024 });
    } catch (error) {
      throw new BackupFormatError(`That compressed file couldn't be opened: ${error.message}`);
    }
  }
  let obj;
  try {
    obj = JSON.parse(data.toString("utf8"));
  } catch (error) {
    throw new BackupFormatError(`That file isn't valid JSON: ${error.message}`);
  }
  if (obj && obj._format === FORMAT) {
    if (!obj.settings || typeof obj.settings !== "object") throw new BackupFormatError("This backup has no settings section, so it can't be restored.");
    return { kind: "full", backup: obj };
  }
  if (obj && obj._exportedAt && obj._version) return { kind: "legacy", backup: obj };
  throw new BackupFormatError("This doesn't look like a TUN Audit Bot backup file. Use a file made with /export_settings.");
}

// --- describing what a backup holds (for the preview and the confirmation) -------------------

const recordKey = (r) => `${r.nationId}|${r.date}|${r.command}|${r.score}|${r.grade}`;

function keysUsable(linkedKeys) {
  const entries = Object.values(linkedKeys || {});
  if (entries.length === 0) return { count: 0, usable: true };
  try {
    decrypt(entries[0].encrypted);
    return { count: entries.length, usable: true };
  } catch (error) {
    return { count: entries.length, usable: false };
  }
}

function describe(guildId, parsed, { compare = true } = {}) {
  if (parsed.kind === "legacy") {
    const found = LEGACY_FIELDS.filter((f) => parsed.backup[f] !== undefined);
    return { kind: "legacy", lines: [`${found.length} configuration field(s): ${found.join(", ")}`], warnings: ["This is an older-style backup. It holds only part of the configuration (no audit history, VM Guard, IA alerts or other newer features)."] };
  }
  const b = parsed.backup;
  const s = b.settings;
  const lines = [];
  const warnings = [];

  const topKeys = Object.keys(s).filter((k) => !["auditHistory", "linkedApiKeys"].includes(k));
  lines.push(`⚙️ **Configuration:** ${topKeys.length} settings sections (IA alerts, alerts, tiers, roles, UNSC, defaulters, scores...)`);

  const current = compare ? getSettings(guildId) : null;
  if (b._includes && b._includes.auditHistory === false) lines.push(compare ? "📜 **Audit history:** not in this backup (yours is kept as it is)" : "📜 **Audit history:** left out (you chose not to include it)");
  else {
    const history = Array.isArray(s.auditHistory) ? s.auditHistory : [];
    if (compare) {
      const have = new Set((current.auditHistory || []).map(recordKey));
      const fresh = history.filter((r) => !have.has(recordKey(r))).length;
      lines.push(`📜 **Audit history:** ${history.length.toLocaleString("en-US")} records in the backup, ${fresh.toLocaleString("en-US")} not already here (they are merged, nothing is lost)`);
    } else {
      lines.push(`📜 **Audit history:** ${history.length.toLocaleString("en-US")} records`);
    }
  }

  if (b._includes && b._includes.apiKeys === false) lines.push(compare ? "🔑 **Linked API keys:** not in this backup (yours are kept)" : "🔑 **Linked API keys:** left out (you chose not to include them)");
  else {
    const keys = keysUsable(s.linkedApiKeys);
    if (keys.count === 0) lines.push("🔑 **Linked API keys:** none linked");
    else if (!compare) lines.push(`🔑 **Linked API keys:** ${keys.count} (still encrypted)`);
    else if (keys.usable) lines.push(`🔑 **Linked API keys:** ${keys.count} (encrypted; can be restored with this bot's ENCRYPTION_KEY)`);
    else {
      lines.push(`🔑 **Linked API keys:** ${keys.count} in the backup, but this bot can't decrypt them`);
      warnings.push("The API keys in the backup were encrypted with a different ENCRYPTION_KEY than this bot has, so they will NOT be restored (your current keys are kept). To keep them, set the original ENCRYPTION_KEY in your .env first.");
    }
  }

  const st = b.stores || {};
  const vm = st.vmguard;
  if (vm && !vm._unreadable) {
    const stripped = Object.keys(vm.stripped || {}).length;
    lines.push(`🛡️ **VM Guard:** ${vm.enabled ? "on" : "off"}, ${stripped} member(s) with removed roles remembered, ${Object.keys(vm.tracking || {}).length} tracked, ${Object.keys(vm.requests || {}).length} review request(s)`);
  } else lines.push(vm ? "🛡️ **VM Guard:** the saved file was damaged and can't be restored" : "🛡️ **VM Guard:** nothing saved (current data is kept)");
  const dm = st.checkdms;
  lines.push(dm && !dm._unreadable ? `📨 **DM reminders:** ${Object.keys(dm.checks || {}).filter((k) => dm.checks[k]).length} rules on, ${Object.keys(dm.lastNotified || {}).length} "already messaged" notes` : "📨 **DM reminders:** nothing saved (current data is kept)");
  const pb = st.projectbuys;
  lines.push(pb && !pb._unreadable ? `🏗️ **Project & city alert memory:** ${Object.keys(pb.nations || {}).length} members` : "🏗️ **Project & city alert memory:** nothing saved (current data is kept)");
  const ac = st.autoclean;
  if (ac && !ac._unreadable) {
    const channels = Object.values(ac.channels || {});
    lines.push(`🧹 **Auto-Clean:** ${channels.length} channel(s), ${channels.reduce((n, c) => n + (c.pending || []).length, 0)} message(s) waiting`);
  } else lines.push("🧹 **Auto-Clean:** nothing saved (current data is kept)");
  const al = st.alarms;
  lines.push(al && !al._unreadable ? `⏰ **Alarms:** ${Object.keys(al.alarms || {}).length} waiting` : "⏰ **Alarms:** nothing saved (current data is kept)");

  if (compare && b._guildId && String(b._guildId) !== String(guildId)) {
    warnings.push(`This backup was made on a different server (${b._guildId}). Role and channel IDs inside it won't match this server, so those settings will need re-pointing.`);
  }
  return { kind: "full", lines, warnings };
}

// --- restoring ------------------------------------------------------------------------------

// Copies the current data aside before anything is overwritten. Returns the folder.
function makeSafetyCopy(guildId) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(DATA_DIR, "backups", String(guildId), stamp);
  fs.mkdirSync(dir, { recursive: true });
  const files = [settingsFile(guildId), ...STORES.map(({ key }) => storeFile(guildId, key))];
  for (const file of files) if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, path.basename(file)));

  // keep only the most recent copies
  const parent = path.dirname(dir);
  const all = fs.readdirSync(parent).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_SAFETY_COPIES))) fs.rmSync(path.join(parent, old), { recursive: true, force: true });
  return dir;
}

function mergeHistory(current, incoming) {
  const seen = new Set();
  const out = [];
  for (const record of [...(incoming || []), ...(current || [])]) {
    const key = recordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  // oldest first, like the live history (a stable sort keeps same-day records in order)
  return out.map((r, i) => [r, i]).sort((a, b) => String(a[0].date).localeCompare(String(b[0].date)) || a[1] - b[1]).map(([r]) => r);
}

function applyFullBackup(guildId, backup, { restoreKeys = true } = {}) {
  const current = getSettings(guildId);
  const report = { stores: {}, history: null, keys: null, safetyCopy: null };
  report.safetyCopy = makeSafetyCopy(guildId);

  const incoming = clone(backup.settings);

  // audit history: merge, never replace
  if (backup._includes && backup._includes.auditHistory === false) {
    incoming.auditHistory = current.auditHistory || [];
    report.history = { added: 0, total: incoming.auditHistory.length, skipped: true };
  } else {
    const before = (current.auditHistory || []).length;
    incoming.auditHistory = mergeHistory(current.auditHistory, incoming.auditHistory);
    report.history = { added: incoming.auditHistory.length - before, total: incoming.auditHistory.length, skipped: false };
  }

  // API keys: only if this bot can read them
  const hasKeysInBackup = !(backup._includes && backup._includes.apiKeys === false) && incoming.linkedApiKeys && Object.keys(incoming.linkedApiKeys).length > 0;
  if (!hasKeysInBackup || !restoreKeys) {
    incoming.linkedApiKeys = current.linkedApiKeys || {};
    report.keys = { restored: 0, kept: Object.keys(incoming.linkedApiKeys).length, reason: !restoreKeys ? "you chose not to restore them" : "none in the backup" };
  } else if (!keysUsable(incoming.linkedApiKeys).usable) {
    incoming.linkedApiKeys = current.linkedApiKeys || {};
    report.keys = { restored: 0, kept: Object.keys(incoming.linkedApiKeys).length, reason: "this bot can't decrypt them (different ENCRYPTION_KEY)" };
  } else {
    const merged = { ...(current.linkedApiKeys || {}) };
    let restored = 0;
    for (const [nationId, entry] of Object.entries(incoming.linkedApiKeys)) {
      if (!merged[nationId] || String(entry.linkedAt) > String(merged[nationId].linkedAt)) {
        merged[nationId] = entry;
        restored += 1;
      }
    }
    incoming.linkedApiKeys = merged;
    report.keys = { restored, kept: Object.keys(merged).length - restored, reason: null };
  }

  saveSettings(guildId, incoming);
  getSettings(guildId); // reading applies any needed upgrades for newer bot versions

  // the four separate state files
  const stores = backup.stores || {};
  for (const { key } of STORES) {
    const data = stores[key];
    if (!data) {
      report.stores[key] = "not in the backup (current kept)";
    } else if (data._unreadable) {
      report.stores[key] = "damaged in the backup (current kept)";
    } else if (key === "autoclean") {
      autoCleanStore.replaceState(guildId, data);
      report.stores[key] = "restored";
    } else if (key === "alarms") {
      alarmStore.replaceState(guildId, data);
      report.stores[key] = "restored";
    } else {
      writeAtomic(storeFile(guildId, key), JSON.stringify(data, null, 2));
      if (key === "projectbuys") forgetGuild(guildId);
      report.stores[key] = "restored";
    }
  }
  return report;
}

function applyLegacyBackup(guildId, backup) {
  const current = getSettings(guildId);
  const report = { stores: {}, history: null, keys: null, safetyCopy: makeSafetyCopy(guildId), legacyFields: [] };
  const merged = { ...current };
  for (const field of LEGACY_FIELDS) {
    if (backup[field] !== undefined) {
      merged[field] = backup[field];
      report.legacyFields.push(field);
    }
  }
  saveSettings(guildId, merged);
  return report;
}

// Restores a parsed backup. Runs with the scheduler paused; throws BusyError if it is busy.
async function restoreBackup(guildId, parsed, options = {}) {
  const report = await maintenance.runExclusive(async () => {
    return parsed.kind === "full" ? applyFullBackup(guildId, parsed.backup, options) : applyLegacyBackup(guildId, parsed.backup);
  });
  if (parsed.kind === "full" && report.stores.alarms === "restored") alarmEngine.reloadGuild(guildId); // overdue alarms fire right away
  // Pick up the restored Auto-Clean state without waiting for the catch-up scan.
  if (parsed.kind === "full" && report.stores.autoclean === "restored") {
    autoClean.reloadGuild(guildId).catch((error) => console.error("[backup] Auto-Clean reload failed:", error.message));
  }
  return report;
}

module.exports = {
  FORMAT,
  VERSION,
  STORES,
  BackupTooBigError,
  BackupFormatError,
  buildBackup,
  serialize,
  parseBackup,
  describe,
  restoreBackup,
  mergeHistory,
  keysUsable,
  DATA_DIR
};
