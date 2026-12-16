// projectBuyWatcher.js
//
// Runs the live "member built a project" alerts in the background.
//
//   LIVE PATH   the game pushes every nation change; if a tracked member now
//               has a project or city they didn't before, we post within ~1-2 seconds.
//   SAFETY NET  a full snapshot of the alliance every 15 minutes (every 3 if
//               the live connection is down) catches anything that was missed
//               and keeps our "before" picture accurate.
//
// A purchase is only ever announced once: our remembered picture is updated
// BEFORE the message is sent, so the live path and the safety net can't both
// announce the same project.

const { getSettings } = require("../db");
const { openNationUpdateStream } = require("../realtime/pnwSubscriptions");
const { loadProjectBuyState, saveProjectBuyState } = require("./projectBuyStore");
const {
  FRESH_TURNS,
  ensureConfig,
  resolveTarget,
  rememberedEntry,
  fetchAllianceProjectState,
  fetchOneNation,
  detectChanges,
  postProjectBuyAlert,
  postCityBuyAlert
} = require("./projectBuyAlerts");

const MAINTAIN_EVERY_MS = 60 * 1000;
const SYNC_CONNECTED_MS = 15 * 60 * 1000;
const SYNC_DISCONNECTED_MS = 3 * 60 * 1000;
const RESTART_STREAM_AFTER_MS = 2 * 60 * 1000;

const guilds = new Map(); // guildId -> tracking info (see trackGuild)
const status = { stream: null, state: "off", downSince: null, lastEventAt: null, events: 0, alerts: 0, lastError: null };
let clientRef = null;
let maintaining = false;
let streamStarting = false;

function trackGuild(guildId, allianceId) {
  let ctx = guilds.get(guildId);
  if (ctx && String(ctx.allianceId) !== String(allianceId)) {
    guilds.delete(guildId); // alliance changed: start over with a fresh picture
    ctx = null;
  }
  if (!ctx) {
    ctx = {
      guildId,
      allianceId,
      state: loadProjectBuyState(guildId),
      lastSyncMs: 0,
      liveTouched: new Map(), // nationId -> when a live event last changed it
      refetching: new Set(),
      saveTimer: null
    };
    guilds.set(guildId, ctx);
  }
  return ctx;
}

function scheduleSave(ctx) {
  if (ctx.dead || ctx.saveTimer) return;
  ctx.saveTimer = setTimeout(() => {
    ctx.saveTimer = null;
    if (ctx.dead) return; // forgotten (e.g. a backup was restored): never write stale data
    try { saveProjectBuyState(ctx.guildId, ctx.state); }
    catch (error) { console.error("[projectBuy] Couldn't save state:", error.message); }
  }, 3000);
}

// Announce, with the remembered picture already updated. If a message can't
// be sent, put that part of the picture back so the safety net tries again.
// Projects and cities are separate messages; either can be switched off, in
// which case the change is just remembered quietly.
async function announce(ctx, nation, changes, live) {
  const id = String(nation.id);
  const settings = getSettings(ctx.guildId);
  const config = ensureConfig(settings);
  const previous = ctx.state.nations[id];
  const keys = new Set(previous.keys);
  (changes.projects || []).forEach((key) => keys.add(key));
  ctx.state.nations[id] = rememberedEntry(nation, keys, previous);
  scheduleSave(ctx);

  let projectOk = true;
  let cityOk = true;
  if (changes.projects?.length > 0 && config.projectEnabled) {
    projectOk = await postProjectBuyAlert(clientRef, ctx.guildId, settings, nation, changes.projects, { live });
    if (projectOk) status.alerts += 1;
  }
  if (changes.city && config.cityEnabled) {
    cityOk = await postCityBuyAlert(clientRef, ctx.guildId, settings, nation, changes.city, { live });
    if (cityOk) status.alerts += 1;
  }

  const current = ctx.state.nations[id];
  if (current) {
    if (!projectOk) current.keys = previous.keys;
    if (!cityOk) current.cities = previous.cities;
  }
  if (!projectOk || !cityOk) scheduleSave(ctx);
  return projectOk && cityOk;
}

// ---------------------------------------------------------------------------
// LIVE PATH
// ---------------------------------------------------------------------------

async function handleLiveNation(ctx, payload) {
  const id = String(payload.id);
  const before = ctx.state.nations[id];
  if (!before) return; // not one of our members
  if (payload.alliance_id != null && String(payload.alliance_id) !== String(ctx.allianceId)) return;

  let nation = payload;
  let detection = detectChanges(ctx.state, nation);

  // Did a purchase timer just reset (it counts turns since the last buy)?
  const dropped = (now, was) => {
    const value = Number(now);
    return now != null && Number.isFinite(value) && was != null && value < was;
  };
  const projectTimerReset = dropped(nation.turns_since_last_project, before.turns);
  const cityTimerReset = dropped(nation.turns_since_last_city, before.turnsCity);

  // The event didn't say what the nation has now, but a timer reset shows it
  // bought something: ask the game for the details.
  const missingProjectInfo = !detection.keys && projectTimerReset;
  const missingCityInfo = detection.cities == null && cityTimerReset;
  if (missingProjectInfo || missingCityInfo) {
    if (ctx.refetching.has(id)) return;
    ctx.refetching.add(id);
    try {
      const fetched = await fetchOneNation(id);
      if (!fetched) return;
      nation = { ...payload, ...fetched };
      detection = detectChanges(ctx.state, nation);
    } finally {
      ctx.refetching.delete(id);
    }
  }

  if (detection.status === "unknown") {
    // Nothing useful, but keep the timers current for the next comparison.
    if (nation.turns_since_last_project != null || nation.turns_since_last_city != null) {
      ctx.state.nations[id] = rememberedEntry(nation, null, ctx.state.nations[id]);
      scheduleSave(ctx);
    }
    return;
  }

  ctx.liveTouched.set(id, Date.now());
  if (detection.status === "new") {
    await announce(ctx, nation, detection, true);
  } else {
    ctx.state.nations[id] = rememberedEntry(nation, detection.keys, ctx.state.nations[id]);
    scheduleSave(ctx);
  }
}

function onLiveObjects(objects) {
  status.lastEventAt = Date.now();
  status.events += objects.length;
  for (const payload of objects) {
    if (payload?.id == null) continue;
    for (const ctx of guilds.values()) {
      if (!ctx.state.nations[String(payload.id)]) continue;
      handleLiveNation(ctx, payload).catch((error) => {
        status.lastError = error.message;
        console.error("[projectBuy] Error handling a live event:", error.message);
      });
    }
  }
}

// ---------------------------------------------------------------------------
// SAFETY NET: full snapshot of the alliance
// ---------------------------------------------------------------------------

async function syncGuild(ctx) {
  const startedAt = Date.now();
  const snapshot = await fetchAllianceProjectState(ctx.allianceId);
  const silent = Object.keys(ctx.state.nations).length === 0; // very first look: just remember
  const seen = new Set();
  let late = 0;

  for (const nation of snapshot) {
    const id = String(nation.id);
    seen.add(id);
    if ((ctx.liveTouched.get(id) || 0) > startedAt) continue; // a live event is newer than this snapshot

    const detection = detectChanges(ctx.state, nation);
    if (detection.status === "unknown") continue;
    if (detection.status === "new" && !silent) {
      // Only announce purchases that are recent; older ones are just remembered.
      const recent = (value) => value != null && Number(value) <= FRESH_TURNS;
      const fresh = {
        ...detection,
        projects: recent(nation.turns_since_last_project) ? detection.projects : [],
        city: recent(nation.turns_since_last_city) ? detection.city : null
      };
      if (fresh.projects.length > 0 || fresh.city) {
        await announce(ctx, nation, fresh, false);
        late += (fresh.projects.length > 0 ? 1 : 0) + (fresh.city ? 1 : 0);
        // Anything we chose not to announce still needs remembering.
        if (fresh.projects.length !== detection.projects.length || (detection.city && !fresh.city)) {
          const cur = ctx.state.nations[id];
          const keys = new Set([...(cur?.keys || []), ...detection.projects]);
          ctx.state.nations[id] = rememberedEntry(nation, keys, cur);
          if (detection.city && !fresh.city) ctx.state.nations[id].cities = detection.cities;
        }
        continue;
      }
    }
    ctx.state.nations[id] = rememberedEntry(nation, detection.keys, ctx.state.nations[id]);
  }
  for (const id of Object.keys(ctx.state.nations)) {
    if (!seen.has(id)) delete ctx.state.nations[id]; // left the alliance
  }

  ctx.state.syncedAt = new Date().toISOString();
  ctx.lastSyncMs = Date.now();
  scheduleSave(ctx);
  return { members: snapshot.length, late };
}

// ---------------------------------------------------------------------------
// Keeping everything running
// ---------------------------------------------------------------------------

function enabledGuildContexts() {
  const found = [];
  for (const guild of clientRef.guilds.cache.values()) {
    let settings;
    try { settings = getSettings(guild.id); } catch (error) { continue; }
    const config = ensureConfig(settings);
    if (!config.enabled || !settings.alliance?.id || !resolveTarget(settings).channelId) {
      guilds.delete(guild.id);
      continue;
    }
    found.push(trackGuild(guild.id, settings.alliance.id));
  }
  return found;
}

async function ensureStream(wanted) {
  if (!wanted) {
    if (status.stream) { status.stream.close(); status.stream = null; status.state = "off"; }
    return;
  }
  if (status.stream) {
    const down = !status.stream.isConnected();
    if (!down) { status.downSince = null; return; }
    status.downSince = status.downSince || Date.now();
    if (Date.now() - status.downSince < RESTART_STREAM_AFTER_MS) return;
    status.stream.close(); // down too long: rebuild it from scratch
    status.stream = null;
  }
  if (streamStarting) return;
  streamStarting = true;
  try {
    status.stream = await openNationUpdateStream({
      onObjects: onLiveObjects,
      onStateChange: (state) => {
        status.state = state;
        if (state === "connected") { status.downSince = null; status.lastError = null; console.log("[projectBuy] ✅ Live feed connected."); }
      }
    });
    status.downSince = null;
  } catch (error) {
    status.lastError = error.message;
    console.error("[projectBuy] Couldn't open the live feed (will retry; the periodic check still runs):", error.message);
  } finally {
    streamStarting = false;
  }
}

async function maintain() {
  if (maintaining || !clientRef) return;
  maintaining = true;
  try {
    const contexts = enabledGuildContexts();
    await ensureStream(contexts.length > 0);

    const interval = status.stream?.isConnected() ? SYNC_CONNECTED_MS : SYNC_DISCONNECTED_MS;
    for (const ctx of contexts) {
      if (Date.now() - ctx.lastSyncMs < interval) continue;
      try {
        const result = await syncGuild(ctx);
        if (result.late > 0) console.log(`[projectBuy] Periodic check announced ${result.late} missed purchase(s) in ${ctx.guildId}.`);
      } catch (error) {
        status.lastError = error.message;
        ctx.lastSyncMs = Date.now(); // don't hammer the API if it's failing
        console.error(`[projectBuy] Periodic check failed for ${ctx.guildId}:`, error.message);
      }
    }
  } catch (error) {
    console.error("[projectBuy] Unexpected error:", error.message);
  } finally {
    maintaining = false;
  }
}

function startProjectBuyWatcher(client) {
  clientRef = client;
  setInterval(maintain, MAINTAIN_EVERY_MS);
  maintain(); // first run right away so alerts work soon after startup
  console.log("✅ Project-buy watcher started (live feed + 15-minute safety net).");
}

// Called by /project_buy_alerts after a settings change so it takes effect now.
function refreshProjectBuyWatcher() {
  return maintain();
}

// Writes every server's remembered projects/cities to disk right now (used before a backup).
function flushProjectBuy() {
  for (const ctx of guilds.values()) {
    if (ctx.saveTimer) {
      clearTimeout(ctx.saveTimer);
      ctx.saveTimer = null;
    }
    try { saveProjectBuyState(ctx.guildId, ctx.state); }
    catch (error) { console.error("[projectBuy] Couldn't save state:", error.message); }
  }
}

// Drops a server's in-memory picture so it is re-read from disk (used after a backup restore).
function forgetGuild(guildId) {
  const ctx = guilds.get(guildId);
  if (!ctx) return;
  ctx.dead = true;
  if (ctx.saveTimer) clearTimeout(ctx.saveTimer);
  ctx.saveTimer = null;
  guilds.delete(guildId);
}

function getProjectBuyStatus(guildId) {
  const ctx = guilds.get(guildId);
  return {
    live: status.stream?.isConnected() ?? false,
    state: status.state,
    lastEventAt: status.lastEventAt,
    eventsSeen: status.events,
    alertsSent: status.alerts,
    lastError: status.lastError,
    tracking: ctx ? Object.keys(ctx.state.nations).length : 0,
    syncedAt: ctx?.state.syncedAt || null
  };
}

module.exports = { startProjectBuyWatcher, refreshProjectBuyWatcher, getProjectBuyStatus, flushProjectBuy, forgetGuild };
