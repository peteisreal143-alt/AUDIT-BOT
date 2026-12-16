// autoClean.js
//
// Auto-Clean: deletes messages in chosen channels a set time after they are
// posted. A general channel-management tool - not tied to audits.
//
// HOW IT WORKS
// - Every message has its own countdown: its due time is simply
//   (the time Discord stamped on it) + (the channel's delete-after time).
//   Because every message in a channel waits the same length of time, the
//   messages already sit in due-order, so each channel just keeps a list in
//   the order messages arrived. No per-message timers are needed: one timer
//   for the whole bot wakes up at the next due moment.
// - The list of waiting messages is saved (see autoCleanStore.js). After a
//   restart it is reloaded, and each channel is also scanned for messages
//   posted while the bot was offline: overdue ones are deleted, the rest get
//   their normal countdown.
// - Deleting is gentle: errors are classified (already gone / no permission /
//   temporary), retried with backoff where that makes sense, and never allowed
//   to block other messages. Several overdue messages are removed with one
//   bulk call where Discord allows it. Discord's rate limits are queued by
//   discord.js itself.
//
// WHAT IS NEVER DELETED
// - Pinned messages (if "keep pinned" is on - the default). Checked at the
//   moment of deletion, so a message pinned later is still protected. A
//   message that is pinned when its time comes is dropped from the list for
//   good (if it is unpinned later it stays).
// - Messages by exempt users, or by members with an exempt role. These are
//   decided when the message is posted, so a new exemption applies to
//   messages posted after it is added.
// - Messages posted before Auto-Clean was switched on for the channel.

const store = require("./autoCleanStore");

const DISCORD_EPOCH = 1420070400000n;
const MAX_PENDING_PER_CHANNEL = 50000; // safety valve for huge channels + long times
const MAX_DELETES_PER_CYCLE = 200; // per channel, per pass; the rest follow immediately
const BULK_MIN = 5; // use Discord's bulk delete when at least this many are due together
const MAX_WAKE_MS = 30000; // never sleep longer than this (safety heartbeat)
const MAX_SCAN_PER_CHANNEL = 10000; // most messages looked at per channel during recovery
const ROLE_CACHE_MS = 5 * 60 * 1000;

let client = null;
let started = false;
let timer = null;
let armedFor = Infinity;
let running = false;
let runAgain = false;
const runtime = new Map(); // "guildId:channelId" -> { ids:Set, fails:Map, unsorted, blockedUntil }
const roleCache = new Map(); // "guildId:userId" -> { at, roles:Set }
const stats = { deleted: 0, failed: 0, bulkCalls: 0 };
let lastCapWarning = 0;

// --- message IDs carry their own timestamp ---------------------------------

function snowflakeMs(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

function snowflakeAt(ms) {
  return ((BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH) << 22n).toString();
}

function compareIds(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}

function dueAt(cfg, id) {
  return snowflakeMs(id) + cfg.delaySeconds * 1000;
}

function errorCode(error) {
  const code = Number(error && error.code);
  return Number.isFinite(code) ? code : null;
}

// --- per-channel working data (not saved) -------------------------------------

function getRuntime(guildId, channelId, cfg) {
  const key = `${guildId}:${channelId}`;
  let rt = runtime.get(key);
  if (!rt) {
    cfg.pending = [...new Set(cfg.pending)].sort(compareIds);
    rt = { ids: new Set(cfg.pending), fails: new Map(), unsorted: false, blockedUntil: 0 };
    runtime.set(key, rt);
  }
  return rt;
}

function resetRuntime(guildId, channelId) {
  runtime.delete(`${guildId}:${channelId}`);
}

function ensureSorted(cfg, rt) {
  if (rt.unsorted) {
    cfg.pending.sort(compareIds);
    rt.unsorted = false;
  }
}

function setLastError(cfg, error, note) {
  cfg.lastError = {
    at: Date.now(),
    code: errorCode(error),
    message: `${note ? `${note}: ` : ""}${(error && error.message) || String(error)}`.slice(0, 300)
  };
}

// --- adding messages --------------------------------------------------------

// Returns true if the message was added to the waiting list.
function enqueue(guildId, channelId, cfg, id) {
  if (compareIds(id, cfg.lastSeenId || "0") > 0) cfg.lastSeenId = String(id);
  const rt = getRuntime(guildId, channelId, cfg);
  if (rt.ids.has(String(id))) return false;
  if (cfg.pending.length >= MAX_PENDING_PER_CHANNEL) {
    if (Date.now() - lastCapWarning > 60000) {
      lastCapWarning = Date.now();
      console.warn(`[autoClean] Channel ${channelId} has ${MAX_PENDING_PER_CHANNEL} messages waiting - new ones are not being tracked. Use a shorter delete-after time.`);
    }
    return false;
  }
  const last = cfg.pending[cfg.pending.length - 1];
  if (last !== undefined && compareIds(last, id) > 0) rt.unsorted = true;
  cfg.pending.push(String(id));
  rt.ids.add(String(id));
  return true;
}

async function rolesOf(guild, message) {
  const fromMessage = message.member && message.member.roles && message.member.roles.cache;
  if (fromMessage) return new Set(fromMessage.keys());
  if (!message.author) return new Set();

  const key = `${guild.id}:${message.author.id}`;
  const cached = roleCache.get(key);
  if (cached && Date.now() - cached.at < ROLE_CACHE_MS) return cached.roles;
  let roles = new Set();
  try {
    const member = await guild.members.fetch(message.author.id);
    roles = new Set(member.roles.cache.keys());
  } catch (error) {
    // Not a member (webhook, left the server): no roles.
  }
  if (roleCache.size > 500) roleCache.clear();
  roleCache.set(key, { at: Date.now(), roles });
  return roles;
}

async function isExempt(cfg, guild, message) {
  if (message.author && cfg.exemptUsers.includes(message.author.id)) return true;
  if (cfg.exemptRoles.length === 0) return false;
  const roles = await rolesOf(guild, message);
  return cfg.exemptRoles.some((roleId) => roles.has(roleId));
}

// Called for every message the bot sees.
async function onMessageCreate(message) {
  if (!started || !message.guildId) return;
  const cfg = store.getState(message.guildId).channels[message.channelId];
  if (!cfg || !cfg.enabled) return;

  const guild = message.guild || (client && client.guilds.cache.get(message.guildId));
  if (!guild) return;

  if (await isExempt(cfg, guild, message)) {
    if (compareIds(message.id, cfg.lastSeenId || "0") > 0) {
      cfg.lastSeenId = String(message.id);
      store.saveSoon(message.guildId);
    }
    return;
  }

  if (enqueue(message.guildId, message.channelId, cfg, message.id)) {
    store.saveSoon(message.guildId);
    armIfEarlier(dueAt(cfg, message.id));
  }
}

// --- the timer ---------------------------------------------------------------

function nextWake() {
  let earliest = Infinity;
  for (const [guildId, state] of store.allStates()) {
    for (const [channelId, cfg] of Object.entries(state.channels)) {
      if (!cfg.enabled || cfg.pending.length === 0) continue;
      const rt = getRuntime(guildId, channelId, cfg);
      ensureSorted(cfg, rt);
      for (const id of cfg.pending) {
        const failure = rt.fails.get(id);
        const wake = Math.max(dueAt(cfg, id), rt.blockedUntil, failure ? failure.notBefore : 0);
        if (wake < earliest) earliest = wake;
        if (!failure) break; // later messages can't be due sooner than the first healthy one
      }
    }
  }
  return earliest;
}

function arm() {
  if (!started) return;
  if (timer) clearTimeout(timer);
  const wake = nextWake();
  const delay = Math.min(MAX_WAKE_MS, Math.max(0, wake - Date.now()));
  armedFor = Date.now() + delay;
  timer = setTimeout(() => {
    runCycle().catch((error) => console.error("[autoClean] Unexpected error:", error));
  }, delay);
}

function armIfEarlier(wakeMs) {
  if (wakeMs < armedFor) arm();
}

// --- deleting ---------------------------------------------------------------

function collectDue(cfg, rt) {
  ensureSorted(cfg, rt);
  const now = Date.now();
  const due = [];
  for (const id of cfg.pending) {
    if (due.length >= MAX_DELETES_PER_CYCLE) break;
    if (dueAt(cfg, id) > now) break; // in order, so nothing after this is due either
    const failure = rt.fails.get(id);
    if (failure && failure.notBefore > now) continue;
    due.push(id);
  }
  return due;
}

async function fetchPinnedIds(channel) {
  const messages = channel.messages;
  if (typeof messages.fetchPinned === "function") {
    const pins = await messages.fetchPinned(false);
    return new Set(pins.keys());
  }
  if (typeof messages.fetchPins === "function") {
    const result = await messages.fetchPins();
    return new Set((result.items || []).map((item) => (item.message || item).id));
  }
  throw new Error("this version of discord.js can't list pinned messages");
}

function classifyError(error, prior) {
  const code = errorCode(error);
  const status = error && error.status;
  const attempts = ((prior && prior.n) || 0) + 1;

  if (code === 10008) return { kind: "done" }; // already deleted by someone else
  if (code === 10003) return { kind: "channelGone" };
  if (code === 50021) return { kind: "drop", reason: "it is a system message Discord won't let me delete" };
  if (code === 50013 || code === 50001 || code === 50083 || status === 403) {
    return attempts >= 3
      ? { kind: "drop", reason: "I'm missing permission to delete it" }
      : { kind: "retry", n: attempts, waitMs: 10 * 60 * 1000 };
  }
  if (status === 429 || status >= 500 || !code) {
    return attempts >= 8
      ? { kind: "drop", reason: "Discord kept failing" }
      : { kind: "retry", n: attempts, waitMs: Math.min(30000 * 2 ** (attempts - 1), 10 * 60 * 1000) };
  }
  return attempts >= 3 ? { kind: "drop", reason: "an unexpected error kept happening" } : { kind: "retry", n: attempts, waitMs: 60000 };
}

function removeFromQueue(cfg, rt, goneIds) {
  if (goneIds.size === 0) return;
  cfg.pending = cfg.pending.filter((id) => !goneIds.has(id));
  for (const id of goneIds) {
    rt.ids.delete(id);
    rt.fails.delete(id);
  }
}

function dropChannelData(guildId, channelId, reason) {
  const state = store.getState(guildId);
  if (!state.channels[channelId]) return;
  delete state.channels[channelId];
  resetRuntime(guildId, channelId);
  store.saveSoon(guildId);
  console.log(`[autoClean] Removed Auto-Clean for channel ${channelId} in ${guildId}: ${reason}.`);
}

async function processChannel(guildId, channelId, cfg, rt, due) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    rt.blockedUntil = Date.now() + 5 * 60 * 1000; // bot isn't in that server right now
    return;
  }

  let channel = guild.channels.cache.get(channelId);
  if (!channel) {
    try {
      channel = await guild.channels.fetch(channelId);
    } catch (error) {
      if (errorCode(error) === 10003) return dropChannelData(guildId, channelId, "the channel no longer exists");
      rt.blockedUntil = Date.now() + 60000;
      setLastError(cfg, error, "Couldn't reach the channel");
      return;
    }
    if (!channel) return dropChannelData(guildId, channelId, "the channel no longer exists");
  }

  // If we can't tell what is pinned, we don't delete anything this round:
  // wrongly deleting a pinned message is worse than being a little late.
  let pinned = null;
  if (cfg.ignorePinned) {
    try {
      pinned = await fetchPinnedIds(channel);
    } catch (error) {
      rt.blockedUntil = Date.now() + 30000;
      setLastError(cfg, error, "Couldn't check pinned messages");
      console.error(`[autoClean] Couldn't check pins in ${channelId}:`, error.message);
      return;
    }
  }

  const finished = new Set(); // removed from the waiting list (deleted, gone, pinned, or given up on)
  const targets = [];
  for (const id of due) {
    if (pinned && pinned.has(id)) finished.add(id);
    else targets.push(id);
  }

  let deletedHere = 0;
  let failuresHere = 0;
  const bulkDone = new Set();

  // Several at once: one bulk request instead of many.
  if (targets.length >= BULK_MIN && typeof channel.bulkDelete === "function") {
    for (let i = 0; i < targets.length; i += 100) {
      const chunk = targets.slice(i, i + 100);
      try {
        const result = await channel.bulkDelete(chunk, true);
        stats.bulkCalls += 1;
        for (const id of result.keys()) bulkDone.add(String(id));
      } catch (error) {
        if (errorCode(error) === 10003) return dropChannelData(guildId, channelId, "the channel no longer exists");
        // Fall through: the individual path below handles each message.
      }
    }
  }
  for (const id of bulkDone) {
    finished.add(id);
    deletedHere += 1;
    stats.deleted += 1;
  }

  for (const id of targets) {
    if (finished.has(id)) continue;
    try {
      await channel.messages.delete(id);
      finished.add(id);
      deletedHere += 1;
      stats.deleted += 1;
    } catch (error) {
      const verdict = classifyError(error, rt.fails.get(id));
      if (verdict.kind === "done") {
        finished.add(id);
      } else if (verdict.kind === "channelGone") {
        return dropChannelData(guildId, channelId, "the channel no longer exists");
      } else if (verdict.kind === "drop") {
        finished.add(id);
        failuresHere += 1;
        stats.failed += 1;
        setLastError(cfg, error, `Gave up on a message (${verdict.reason})`);
        console.warn(`[autoClean] Gave up on message ${id} in ${channelId}: ${verdict.reason}.`);
      } else {
        failuresHere += 1;
        rt.fails.set(id, { n: verdict.n, notBefore: Date.now() + verdict.waitMs });
        setLastError(cfg, error, "Couldn't delete a message (will retry)");
      }
    }
  }

  removeFromQueue(cfg, rt, finished);
  if (deletedHere > 0 && failuresHere === 0) cfg.lastError = null;
  if (finished.size > 0) store.saveSoon(guildId);
}

async function runCycle() {
  if (!started) return;
  if (running) {
    runAgain = true; // something changed mid-run: go round once more afterwards
    return;
  }
  running = true;
  try {
    const jobs = [];
    const now = Date.now();
    for (const [guildId, state] of store.allStates()) {
      for (const [channelId, cfg] of Object.entries(state.channels)) {
        if (!cfg.enabled || cfg.pending.length === 0) continue;
        const rt = getRuntime(guildId, channelId, cfg);
        if (rt.blockedUntil > now) continue;
        const due = collectDue(cfg, rt);
        if (due.length > 0) {
          jobs.push(
            processChannel(guildId, channelId, cfg, rt, due).catch((error) => {
              console.error(`[autoClean] Error cleaning ${channelId}:`, error);
              setLastError(cfg, error);
            })
          );
        }
      }
    }
    await Promise.all(jobs);
  } finally {
    running = false;
    if (runAgain) {
      runAgain = false;
      timer = setTimeout(() => runCycle().catch(() => {}), 0);
      armedFor = Date.now();
    } else {
      arm();
    }
  }
}

// --- start-up recovery --------------------------------------------------------

// Looks for messages posted since we last saw the channel (e.g. while the bot
// was offline) and adds them to the waiting list. Overdue ones are then
// deleted by the normal cycle.
async function recoverChannel(guildId, channelId, cfg, summary) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;

  let channel = guild.channels.cache.get(channelId);
  if (!channel) {
    try {
      channel = await guild.channels.fetch(channelId);
    } catch (error) {
      if (errorCode(error) === 10003) return dropChannelData(guildId, channelId, "the channel no longer exists");
      setLastError(cfg, error, "Couldn't reach the channel during start-up");
      return;
    }
    if (!channel) return dropChannelData(guildId, channelId, "the channel no longer exists");
  }

  const rt = getRuntime(guildId, channelId, cfg);
  summary.restored += cfg.pending.length;

  let cursor = cfg.lastSeenId || snowflakeAt(cfg.activeSinceMs || Date.now());
  let scanned = 0;
  try {
    while (scanned < MAX_SCAN_PER_CHANNEL) {
      const batch = await channel.messages.fetch({ limit: 100, after: cursor, cache: false });
      if (batch.size === 0) break;
      const ordered = [...batch.values()].sort((a, b) => compareIds(a.id, b.id));
      for (const message of ordered) {
        scanned += 1;
        if (compareIds(message.id, cursor) > 0) cursor = message.id;
        if (rt.ids.has(String(message.id))) continue;
        if (await isExempt(cfg, guild, message)) continue;
        if (enqueue(guildId, channelId, cfg, message.id)) {
          summary.found += 1;
          if (dueAt(cfg, message.id) <= Date.now()) summary.overdue += 1;
        }
      }
      if (batch.size < 100) break;
    }
    if (compareIds(cursor, cfg.lastSeenId || "0") > 0) cfg.lastSeenId = String(cursor);
    if (scanned >= MAX_SCAN_PER_CHANNEL) {
      console.warn(`[autoClean] Start-up scan of ${channelId} stopped after ${MAX_SCAN_PER_CHANNEL} messages.`);
    }
  } catch (error) {
    setLastError(cfg, error, "Couldn't scan for missed messages");
    console.error(`[autoClean] Start-up scan of ${channelId} failed:`, error.message);
  }
  summary.scanned += scanned;
  store.saveSoon(guildId);
}

async function recoverAll() {
  const summary = { channels: 0, restored: 0, found: 0, overdue: 0, scanned: 0 };
  for (const guild of client.guilds.cache.values()) {
    const state = store.getState(guild.id);
    for (const [channelId, cfg] of Object.entries(state.channels)) {
      if (!cfg.enabled) continue;
      summary.channels += 1;
      try {
        await recoverChannel(guild.id, channelId, cfg, summary);
      } catch (error) {
        console.error(`[autoClean] Recovery failed for ${channelId}:`, error.message);
      }
      arm(); // start deleting overdue messages as soon as each channel is ready
    }
  }
  if (summary.channels > 0) {
    console.log(
      `[autoClean] Recovery done: ${summary.channels} channel(s), ${summary.restored} saved message(s) restored, ` +
        `${summary.found} missed message(s) found (${summary.overdue} overdue), ${summary.scanned} scanned.`
    );
  }
}

// Call once when the bot is ready. Returns when recovery has finished (the
// timer is already running by then, so deletion doesn't wait for it).
async function init(discordClient) {
  client = discordClient;
  started = true;
  let channels = 0;
  for (const guild of client.guilds.cache.values()) {
    channels += Object.values(store.getState(guild.id).channels).filter((c) => c.enabled).length;
  }
  console.log(`✅ Auto-Clean started (${channels} channel${channels === 1 ? "" : "s"} active).`);
  arm();
  await recoverAll();
  arm();
}

// --- configuration (used by the slash and prefix commands) ------------------

function getChannelConfig(guildId, channelId) {
  return store.getState(guildId).channels[channelId] || null;
}

function listChannelConfigs(guildId) {
  return Object.entries(store.getState(guildId).channels);
}

// Creates or updates a channel's settings. patch: { enabled, delaySeconds, ignorePinned }
function setChannel(guildId, channelId, patch, actorId) {
  const state = store.getState(guildId);
  const created = !state.channels[channelId];
  const cfg = state.channels[channelId] || {
    enabled: false,
    delaySeconds: patch.delaySeconds,
    ignorePinned: true,
    exemptUsers: [],
    exemptRoles: [],
    activeSinceMs: Date.now(),
    lastSeenId: null,
    pending: [],
    lastError: null,
    createdBy: actorId || null,
    createdAt: Date.now()
  };
  state.channels[channelId] = cfg;

  if (patch.delaySeconds != null) cfg.delaySeconds = patch.delaySeconds;
  if (patch.ignorePinned != null) cfg.ignorePinned = !!patch.ignorePinned;

  // Switching ON starts a fresh count from now: only messages posted from
  // this moment on are ever deleted.
  if (patch.enabled === true && !cfg.enabled) {
    cfg.enabled = true;
    cfg.activeSinceMs = Date.now();
    cfg.lastSeenId = snowflakeAt(Date.now());
    cfg.pending = [];
    cfg.lastError = null;
    resetRuntime(guildId, channelId);
  }
  cfg.updatedBy = actorId || null;
  cfg.updatedAt = Date.now();

  const now = Date.now();
  const overdueNow = cfg.enabled ? cfg.pending.filter((id) => dueAt(cfg, id) <= now).length : 0;
  store.saveSoon(guildId);
  arm();
  return { cfg, created, overdueNow };
}

function disableChannel(guildId, channelId, actorId) {
  const cfg = getChannelConfig(guildId, channelId);
  if (!cfg) return null;
  const dropped = cfg.pending.length;
  cfg.enabled = false;
  cfg.pending = [];
  cfg.lastError = null;
  cfg.updatedBy = actorId || null;
  cfg.updatedAt = Date.now();
  resetRuntime(guildId, channelId);
  store.saveSoon(guildId);
  arm();
  return { cfg, dropped };
}

function removeChannel(guildId, channelId) {
  const cfg = getChannelConfig(guildId, channelId);
  if (!cfg) return null;
  const dropped = cfg.pending.length;
  delete store.getState(guildId).channels[channelId];
  resetRuntime(guildId, channelId);
  store.saveSoon(guildId);
  arm();
  return { dropped };
}

// type: "user" | "role"; returns false if nothing changed
function changeExemption(guildId, channelId, type, id, add, actorId) {
  const cfg = getChannelConfig(guildId, channelId);
  if (!cfg) return null;
  const list = type === "user" ? cfg.exemptUsers : cfg.exemptRoles;
  const has = list.includes(id);
  if (add === has) return { cfg, changed: false };
  if (add) list.push(id);
  else list.splice(list.indexOf(id), 1);
  cfg.updatedBy = actorId || null;
  cfg.updatedAt = Date.now();
  store.saveSoon(guildId);
  return { cfg, changed: true };
}

function getChannelStatus(guildId, channelId) {
  const cfg = getChannelConfig(guildId, channelId);
  if (!cfg) return null;
  const rt = getRuntime(guildId, channelId, cfg);
  ensureSorted(cfg, rt);
  let nextDueMs = null;
  for (const id of cfg.pending) {
    if (!rt.fails.has(id)) {
      nextDueMs = dueAt(cfg, id);
      break;
    }
  }
  return { pending: cfg.pending.length, nextDueMs, retrying: rt.fails.size };
}

function getStats() {
  return { ...stats };
}

function onChannelDelete(channel) {
  if (!channel || !channel.guildId) return;
  dropChannelData(channel.guildId, channel.id, "the channel was deleted");
}

// After a backup restore: forget the in-memory working data for this server and
// pick up from the restored state (including a catch-up scan for missed messages).
async function reloadGuild(guildId) {
  for (const key of [...runtime.keys()]) if (key.startsWith(`${guildId}:`)) runtime.delete(key);
  arm();
  if (!client || !started) return;
  const summary = { channels: 0, restored: 0, found: 0, overdue: 0, scanned: 0 };
  for (const [channelId, cfg] of Object.entries(store.getState(guildId).channels)) {
    if (!cfg.enabled) continue;
    try {
      await recoverChannel(guildId, channelId, cfg, summary);
    } catch (error) {
      console.error(`[autoClean] Reload failed for ${channelId}:`, error.message);
    }
    arm();
  }
}

// For automated tests only.
function _stopForTests() {
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = {
  init,
  onMessageCreate,
  onChannelDelete,
  getChannelConfig,
  listChannelConfigs,
  setChannel,
  disableChannel,
  removeChannel,
  changeExemption,
  getChannelStatus,
  getStats,
  reloadGuild,
  flush: () => store.flushAll(),
  _runCycle: runCycle,
  _stopForTests,
  _snowflakeAt: snowflakeAt,
  _snowflakeMs: snowflakeMs
};
