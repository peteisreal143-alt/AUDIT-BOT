// alarmEngine.js
//
// Fires alarms ("remind us at <time> because <reason>").
//
// One timer for the whole bot wakes at the next due alarm (never sleeping longer than a
// minute, as a safety net). When an alarm is due it is posted in its channel, pinging the
// chosen role/person. If the channel can't be used, the person who set it gets a DM instead.
// If both fail it is retried a few times, five minutes apart, then given up on (and logged).
//
// After downtime, alarms that were missed fire as soon as the bot is back, marked as late.
// A repeating alarm is then moved on to its next FUTURE time (missed repeats are not replayed).

const { EmbedBuilder } = require("discord.js");
const store = require("./alarmStore");
const { nextOccurrence, formatLocal } = require("./timeParse");
const { UserInputError } = require("../channelTools/duration");

const MAX_ALARMS_PER_GUILD = 200;
const MAX_REASON = 500;
const MAX_WAKE_MS = 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 4;
const LATE_AFTER_MS = 2 * 60 * 1000;

let client = null;
let started = false;
let timer = null;
let running = false;

const dueOf = (alarm) => alarm.retryAt || alarm.at;

// --- managing alarms ------------------------------------------------------------------

function getOffset(guildId) {
  return store.getState(guildId).offsetMinutes;
}

function setOffset(guildId, minutes) {
  store.getState(guildId).offsetMinutes = minutes;
  store.save(guildId);
}

function listAlarms(guildId) {
  return Object.values(store.getState(guildId).alarms).sort((a, b) => dueOf(a) - dueOf(b));
}

function getAlarm(guildId, id) {
  return store.getState(guildId).alarms[String(id)] || null;
}

function addAlarm(guildId, data) {
  const state = store.getState(guildId);
  if (Object.keys(state.alarms).length >= MAX_ALARMS_PER_GUILD) {
    throw new UserInputError(`This server already has ${MAX_ALARMS_PER_GUILD} alarms. Cancel some before adding more.`);
  }
  if (!data.reason || !String(data.reason).trim()) throw new UserInputError("An alarm needs a reason, so everyone knows what it's for.");
  if (String(data.reason).length > MAX_REASON) throw new UserInputError(`Keep the reason under ${MAX_REASON} characters.`);

  const id = state.nextId++;
  const alarm = {
    id,
    at: data.at,
    baseAt: data.at,
    reason: String(data.reason).trim(),
    channelId: data.channelId,
    pingRoleId: data.pingRoleId || null,
    pingUserId: data.pingUserId || null,
    repeat: data.repeat || null,
    createdBy: data.createdBy,
    createdAt: Date.now(),
    retryAt: null,
    attempts: 0,
    lastFiredAt: null
  };
  state.alarms[String(id)] = alarm;
  store.save(guildId);
  arm();
  return alarm;
}

// patch: any of { at, reason, channelId, pingRoleId, pingUserId, repeat }
function updateAlarm(guildId, id, patch) {
  const alarm = getAlarm(guildId, id);
  if (!alarm) return null;
  if (patch.reason !== undefined) {
    if (!String(patch.reason).trim()) throw new UserInputError("The reason can't be empty.");
    if (String(patch.reason).length > MAX_REASON) throw new UserInputError(`Keep the reason under ${MAX_REASON} characters.`);
    alarm.reason = String(patch.reason).trim();
  }
  if (patch.at !== undefined) {
    alarm.at = patch.at;
    alarm.baseAt = patch.at;
    alarm.retryAt = null;
    alarm.attempts = 0;
  }
  for (const key of ["channelId", "pingRoleId", "pingUserId", "repeat"]) if (patch[key] !== undefined) alarm[key] = patch[key];
  store.save(guildId);
  arm();
  return alarm;
}

function removeAlarm(guildId, id) {
  const state = store.getState(guildId);
  if (!state.alarms[String(id)]) return false;
  delete state.alarms[String(id)];
  store.save(guildId);
  arm();
  return true;
}

// --- the message ------------------------------------------------------------------------

function buildEmbed(alarm, { late, offsetMinutes, nextAt, note }) {
  const lines = [`**${alarm.reason}**`, ""];
  if (late) lines.push(`⚠️ Running late: this was due <t:${Math.floor(alarm.at / 1000)}:R> (${formatLocal(alarm.at, offsetMinutes)}).`);
  lines.push(`Set by <@${alarm.createdBy}> · <t:${Math.floor(alarm.createdAt / 1000)}:R>`);
  if (alarm.repeat) lines.push(`🔁 Repeats ${alarm.repeat}. Next: <t:${Math.floor(nextAt / 1000)}:F> (<t:${Math.floor(nextAt / 1000)}:R>)`);
  if (note) lines.push(note);
  return new EmbedBuilder()
    .setTitle("⏰ Reminder")
    .setColor(0xf1c40f)
    .setDescription(lines.join("\n"))
    .setFooter({ text: `Alarm #${alarm.id}` });
}

// Returns "channel", "dm", or null if it couldn't be delivered.
async function deliver(guildId, alarm, details) {
  const mentions = [alarm.pingRoleId ? `<@&${alarm.pingRoleId}>` : "", alarm.pingUserId ? `<@${alarm.pingUserId}>` : ""].filter(Boolean);
  const guild = client.guilds.cache.get(guildId);
  const channel = guild && guild.channels.cache.get(alarm.channelId);
  if (channel) {
    try {
      await channel.send({
        content: mentions.join(" ") || undefined,
        embeds: [buildEmbed(alarm, details)],
        allowedMentions: { roles: alarm.pingRoleId ? [alarm.pingRoleId] : [], users: alarm.pingUserId ? [alarm.pingUserId] : [] }
      });
      return "channel";
    } catch (error) {
      console.error(`[alarms] Couldn't post alarm #${alarm.id} in ${alarm.channelId}:`, error.message);
    }
  }
  try {
    const user = await client.users.fetch(alarm.createdBy);
    await user.send({
      embeds: [buildEmbed(alarm, { ...details, note: `📭 I couldn't post this in <#${alarm.channelId}>, so it came to you instead.` })]
    });
    return "dm";
  } catch (error) {
    console.error(`[alarms] Couldn't DM the creator of alarm #${alarm.id}:`, error.message);
  }
  return null;
}

// --- the timer ----------------------------------------------------------------------------

async function runDue() {
  if (!started || running) return;
  running = true;
  try {
    const now = Date.now();
    for (const [guildId, state] of store.allStates()) {
      const due = Object.values(state.alarms).filter((a) => dueOf(a) <= now).sort((a, b) => dueOf(a) - dueOf(b));
      if (due.length === 0) continue;
      for (const alarm of due) {
        const offsetMinutes = state.offsetMinutes;
        const late = now - dueOf(alarm) > LATE_AFTER_MS;
        const nextAt = alarm.repeat ? nextOccurrence(alarm.baseAt || alarm.at, alarm.repeat, now, offsetMinutes) : null;
        let result = null;
        try {
          result = await deliver(guildId, alarm, { late: late && !alarm.retryAt, offsetMinutes, nextAt });
        } catch (error) {
          console.error(`[alarms] Error firing alarm #${alarm.id}:`, error);
        }

        if (result) {
          alarm.lastFiredAt = now;
          alarm.attempts = 0;
          alarm.retryAt = null;
          if (alarm.repeat) alarm.at = nextAt;
          else delete state.alarms[String(alarm.id)];
        } else {
          alarm.attempts = (alarm.attempts || 0) + 1;
          if (alarm.attempts >= MAX_ATTEMPTS) {
            console.error(`[alarms] Gave up on alarm #${alarm.id} ("${alarm.reason.slice(0, 60)}") after ${MAX_ATTEMPTS} attempts.`);
            alarm.attempts = 0;
            alarm.retryAt = null;
            if (alarm.repeat) alarm.at = nextAt;
            else delete state.alarms[String(alarm.id)];
          } else {
            alarm.retryAt = now + RETRY_MS;
          }
        }
      }
      store.save(guildId);
    }
  } finally {
    running = false;
    arm();
  }
}

function arm() {
  if (!started) return;
  if (timer) clearTimeout(timer);
  let earliest = Infinity;
  for (const [, state] of store.allStates()) for (const alarm of Object.values(state.alarms)) earliest = Math.min(earliest, dueOf(alarm));
  const delay = Math.min(MAX_WAKE_MS, Math.max(0, earliest - Date.now()));
  timer = setTimeout(() => runDue().catch((error) => console.error("[alarms] Unexpected error:", error)), delay);
}

// Call once when the bot is ready. Overdue alarms fire straight away.
async function init(discordClient) {
  client = discordClient;
  started = true;
  let count = 0;
  for (const guild of client.guilds.cache.values()) count += Object.keys(store.getState(guild.id).alarms).length;
  console.log(`✅ Alarms started (${count} waiting).`);
  await runDue();
}

// After a backup restore: pick up the restored alarms.
function reloadGuild() {
  arm();
}

function _stopForTests() {
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = {
  MAX_ALARMS_PER_GUILD,
  MAX_REASON,
  init,
  getOffset,
  setOffset,
  listAlarms,
  getAlarm,
  addAlarm,
  updateAlarm,
  removeAlarm,
  reloadGuild,
  _runDue: runDue,
  _stopForTests,
  _dueOf: dueOf
};
