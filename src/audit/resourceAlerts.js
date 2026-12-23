// resourceAlerts.js
//
// Two alerts for every alliance member (applicants and members on Vacation Mode are skipped):
//   ⛽ UPKEEP  - a nation's stockpile of food, money or a raw material is running low. How fast
//               each one really falls is MEASURED from the nation's own stockpile (see
//               upkeepRates.js) - nothing about consumption is configured or assumed - and an
//               alert fires when it will run out within the warning time. A top-up you just
//               sent is simply part of the stockpile, so it isn't flagged. "Enough" means it will not run out within the
//               warning time: materials use the upkeep buffer set with /set_resource_policy
//               (or your own number via /resource_alerts setup); money has its own, shorter
//               time (default 1 day) because income isn't visible to the bot.
//   ⚡ POWER   - one or more cities have no power (with the likely cause).
//
// How it avoids spamming: a problem is announced ONCE. It is remembered while it lasts,
// announced again only when a NEW problem appears or after the reminder time (default 24h),
// and forgotten as soon as it is fixed, so the next one is announced fresh.
//
// Settings live in settings.resourceAlerts:
//   { enabled, upkeepEnabled, powerEnabled, channelId, roleId, noPing, warnDays,
//     intervalMinutes, reminderHours, alerted: { "<nationId>": { upkeep, power } }, lastRunAt, lastStats }
// Channel and role fall back to the cooldown alerts' when not set here.

const { EmbedBuilder } = require("discord.js");
const { queryPNW } = require("../pnw");
const { queryWithFieldHealing } = require("./projectPlan");
const { resolveGuildMember } = require("./resolveDiscordUser");
const { analyseNation, formatRunway, fmt, fmtAmount, PROJECT_KEYS } = require("./upkeepModel");
const rates = require("./upkeepRates");

const MAX_ROWS_PER_EMBED = 12;
const EMBED_CHARS = 3600;
const MAX_CITIES_LISTED = 6;

function ensureConfig(settings) {
  const merged = {
    enabled: false,
    upkeepEnabled: true,
    powerEnabled: true,
    channelId: null,
    roleId: null,
    noPing: false,
    warnDays: null, // null = follow /set_resource_policy
    moneyWarnDays: 1,
    intervalMinutes: 60,
    reminderHours: 24,
    alerted: {},
    lastRunAt: null,
    lastStats: null,
    ...(settings.resourceAlerts || {})
  };
  if (!merged.alerted || typeof merged.alerted !== "object") merged.alerted = {};
  settings.resourceAlerts = merged;
  return merged;
}

// Alert when a resource will run out sooner than this. Deliberately LOWER than the target buffer
// you top nations up to (default 40% of it), so a nation you topped up yesterday isn't flagged today.
function warnDaysFor(settings) {
  ensureConfig(settings);
  return rates.lowStockDays(settings);
}

function moneyWarnDaysFor(settings) {
  const value = Number(ensureConfig(settings).moneyWarnDays);
  return Number.isFinite(value) && value >= 0 ? value : 1;
}

function resolveTarget(settings) {
  const config = ensureConfig(settings);
  const cooldown = settings.cooldownAlerts || {};
  let roleId;
  if (config.noPing) roleId = null;
  else if (config.roleId) roleId = config.roleId;
  else if (cooldown.noPing) roleId = null;
  else roleId = cooldown.roleId || null;
  return { channelId: config.channelId || cooldown.channelId || null, roleId };
}

// --- getting the data --------------------------------------------------------------

// "population" is asked for as an OPTIONAL field: if the game doesn't have it, only the food
// check is skipped (see queryWithFieldHealing) and everything else carries on.
const OPTIONAL_FIELDS = [...PROJECT_KEYS, "population"];

const NATION_FIELDS = `
  id nation_name leader_name discord discord_id num_cities alliance_id alliance_position vacation_mode_turns
  date continent soldiers money food coal oil uranium iron bauxite lead
  offensive_wars { id } defensive_wars { id }
  cities {
    id name infrastructure land farm powered
    coal_power oil_power nuclear_power wind_power
    coal_mine oil_well uranium_mine iron_mine bauxite_mine lead_mine
    oil_refinery steel_mill aluminum_refinery munitions_factory
  }`;

const buildAllianceQuery = (fields) => `
  query ResourceCheck($alliance: [Int], $page: Int) {
    nations(alliance_id: $alliance, first: 50, page: $page) {
      paginatorInfo { hasMorePages }
      data { ${NATION_FIELDS} ${fields.join(" ")} }
    }
  }`;

const buildIdQuery = (fields) => `
  query ResourceCheckOne($id: [Int]) {
    nations(id: $id, first: 1) { data { ${NATION_FIELDS} ${fields.join(" ")} } }
  }`;

// The game's name for each project (normally the same as its key; corrected automatically if not).
const projectField = Object.fromEntries(OPTIONAL_FIELDS.map((key) => [key, key]));

function attachFlags(nation) {
  nation.flags = Object.fromEntries(PROJECT_KEYS.map((key) => [key, nation[projectField[key]] === true]));
  return nation;
}

async function fetchAllianceMembers(allianceId) {
  const variables = { alliance: [Number(allianceId)], page: 1 };
  const first = await queryWithFieldHealing(buildAllianceQuery, OPTIONAL_FIELDS, variables);
  for (const key of OPTIONAL_FIELDS) if (first.fieldFor[key]) projectField[key] = first.fieldFor[key];
  const known = Object.values(first.fieldFor);

  const all = [];
  let result = first.data && first.data.nations;
  let page = 1;
  while (result) {
    all.push(...result.data);
    if (!(result.paginatorInfo && result.paginatorInfo.hasMorePages)) break;
    page += 1;
    const data = await queryPNW(buildAllianceQuery(known), { alliance: [Number(allianceId)], page });
    result = data && data.nations;
  }
  return all.filter((n) => (n.alliance_position || "").toUpperCase() !== "APPLICANT").map(attachFlags);
}

async function fetchOneNation(nationId) {
  const { data, fieldFor } = await queryWithFieldHealing(buildIdQuery, OPTIONAL_FIELDS, { id: [Number(nationId)] });
  for (const key of OPTIONAL_FIELDS) if (fieldFor[key]) projectField[key] = fieldFor[key];
  const nation = data && data.nations && data.nations.data && data.nations.data[0];
  if (!nation) throw new Error(`No nation found with ID ${nationId}.`);
  return attachFlags(nation);
}

// --- asking the game's API what data it offers ---------------------------------------------

// Words that would mark a field as revenue / consumption / income data.
const REVENUE_WORDS = /revenue|income|upkeep|consum|expens|expenditure|production|produce|gdp|gni|profit|earn|tax/i;

// Asks the game's API (GraphQL "introspection") which fields exist on a Nation and a City, and picks
// out any that look like revenue/consumption data. Returns { nationFields, cityFields, nationMatches,
// cityMatches } or throws (e.g. if the game switched introspection off).
async function probeSchema() {
  const data = await queryPNW(`{
    nationType: __type(name: "Nation") { fields { name } }
    cityType: __type(name: "City") { fields { name } }
  }`);
  const names = (type) => ((type && type.fields) || []).map((f) => f.name).sort();
  const nationFields = names(data.nationType);
  const cityFields = names(data.cityType);
  if (nationFields.length === 0) throw new Error("The API returned no field list for Nation (introspection may be switched off).");
  return {
    nationFields,
    cityFields,
    nationMatches: nationFields.filter((n) => REVENUE_WORDS.test(n)),
    cityMatches: cityFields.filter((n) => REVENUE_WORDS.test(n))
  };
}

// --- deciding what to announce ---------------------------------------------------------

// Returns true if this problem should be announced now. `entry` is what we remembered last time.
function shouldAnnounce(entry, items, now, reminderMs) {
  if (items.length === 0) return false;
  if (!entry) return true;
  const known = new Set(entry.items || []);
  if (items.some((item) => !known.has(item))) return true; // something new went wrong
  return reminderMs > 0 && now - (entry.at || 0) >= reminderMs;
}

// --- the messages ---------------------------------------------------------------------

function nationLink(nation) {
  return `[**${String(nation.nation_name).replace(/[\\*_`~|\[\]()<>]/g, (c) => `\\${c}`)}**](https://politicsandwar.com/nation/id=${nation.id})`;
}

// One shortage as a line, saying how the figure was reached.
function shortageLine(m) {
  const amount = (value) => fmtAmount(m, value);
  const name = m.key === "money" ? "Money" : m.label;
  const held = m.stock <= 0.5 ? "none left" : `${amount(m.stock)} ${m.key === "money" ? "on hand" : "in stock"}`;
  if (m.stock <= 0.5) return `• **${name}**: none left`;
  if (m.source === "measured") {
    const over = m.measuredHours ? ` (measured over ~${Math.max(2, Math.round(m.measuredHours))}h)` : "";
    return `• **${name}**: ${held}, falling about ${amount(m.burnPerDay)}/day${over} → ${formatRunway(m.runwayDays)}`;
  }
  return `• **${name}**: ${held}, less than one turn left at its usual use *(estimate; still learning this nation)*`;
}

function upkeepRow(nation, analysis, mention) {
  const lines = analysis.shortages.slice(0, 7).map(shortageLine);
  return `${nationLink(nation)} · C${nation.num_cities}${mention ? ` · ${mention}` : ""}\n${lines.join("\n")}`;
}

function powerRow(nation, analysis, mention) {
  const shown = analysis.unpowered.slice(0, MAX_CITIES_LISTED).map((c) => `• **${String(c.name).replace(/[\\*_`~|\[\]()<>]/g, (x) => `\\${x}`)}**: ${c.cause}`);
  const more = analysis.unpowered.length - shown.length;
  if (more > 0) shown.push(`• …and ${more} more`);
  return `${nationLink(nation)} · ${analysis.unpowered.length} of ${nation.num_cities} cit${nation.num_cities === 1 ? "y" : "ies"} without power${mention ? ` · ${mention}` : ""}\n${shown.join("\n")}`;
}

// Splits rows into embeds that fit Discord's limits.
function buildEmbeds(title, color, intro, rows) {
  const embeds = [];
  let current = [];
  let size = 0;
  const flush = () => {
    if (current.length === 0) return;
    embeds.push(
      new EmbedBuilder()
        .setTitle(embeds.length === 0 ? title : `${title} (continued)`)
        .setColor(color)
        .setDescription(`${embeds.length === 0 ? `${intro}\n\n` : ""}${current.join("\n\n")}`)
    );
    current = [];
    size = 0;
  };
  for (const row of rows) {
    if (current.length >= MAX_ROWS_PER_EMBED || (current.length > 0 && size + row.length > EMBED_CHARS)) flush();
    current.push(row.length > 1500 ? `${row.slice(0, 1450)}\n…` : row);
    size += row.length;
  }
  flush();
  return embeds;
}

async function mentionFor(guild, nation, cache) {
  if (cache.has(nation.id)) return cache.get(nation.id);
  let mention = "";
  try {
    const member = await resolveGuildMember(guild, nation);
    if (member) mention = `<@${member.id}>`;
  } catch (error) {
    // no mention
  }
  cache.set(nation.id, mention);
  return mention;
}

async function postEmbeds(channel, embeds, roleId, state) {
  for (const embed of embeds) {
    const first = !state.pinged;
    const payload =
      first && roleId
        ? { content: `<@&${roleId}>`, embeds: [embed], allowedMentions: { roles: [roleId] } }
        : { embeds: [embed], allowedMentions: { parse: [] } };
    await channel.send(payload);
    state.pinged = true;
  }
}

// --- the scheduled run -------------------------------------------------------------------

async function runResourceAlertsForGuild(client, guild, settings) {
  const config = ensureConfig(settings);
  const stats = { checked: 0, upkeepAlerts: 0, powerAlerts: 0, alertsSent: 0, unreadable: 0, learning: 0, measured: 0, errors: 0 };
  const { channelId, roleId } = resolveTarget(settings);
  if (!settings.alliance || !settings.alliance.id || !channelId || (!config.upkeepEnabled && !config.powerEnabled)) return stats;
  const channel = guild.channels.cache.get(channelId);
  if (!channel) {
    stats.errors += 1;
    return stats;
  }

  let members;
  try {
    members = await fetchAllianceMembers(settings.alliance.id);
  } catch (error) {
    stats.errors += 1;
    config.lastStats = { ...stats, at: Date.now(), error: error.message };
    return stats;
  }

  const now = Date.now();
  // Write down every member's real stockpile for this turn; the rates are measured from these.
  try {
    rates.record(guild.id, members, now);
  } catch (error) {
    console.error("[resourceAlerts] Couldn't record stockpiles:", error.message);
  }
  const reminderMs = Math.max(0, Number(config.reminderHours) || 0) * 3600000;
  const warnDays = warnDaysFor(settings);
  const moneyDays = moneyWarnDaysFor(settings);
  const upkeepNew = [];
  const powerNew = [];
  const seen = new Set();
  let flaggedUpkeep = 0;
  let flaggedPower = 0;

  for (const nation of members) {
    const analysis = analyseNation(nation, nation.flags, warnDays, moneyDays, (key) => rates.measure(guild.id, nation.id, key, now));
    if (analysis.vacation) continue; // Vacation Mode: nothing is made or used
    stats.checked += 1;
    if (analysis.learning > 0) stats.learning += 1;
    if (analysis.measuredCount > 0) stats.measured += 1;
    const id = String(nation.id);
    seen.add(id);
    const entry = config.alerted[id] || {};

    const upkeepItems = config.upkeepEnabled ? analysis.shortages.map((m) => m.key) : [];
    const powerItems = config.powerEnabled ? analysis.unpowered.map((c) => String(c.id)) : [];
    if (upkeepItems.length > 0) flaggedUpkeep += 1;
    if (powerItems.length > 0) flaggedPower += 1;
    if (analysis.hidden > 0 && upkeepItems.length === 0) stats.unreadable += 1;

    if (shouldAnnounce(entry.upkeep, upkeepItems, now, reminderMs)) upkeepNew.push({ nation, analysis, items: upkeepItems });
    else if (entry.upkeep && upkeepItems.length > 0) entry.upkeep.items = upkeepItems; // some were fixed: remember only what's still wrong
    if (shouldAnnounce(entry.power, powerItems, now, reminderMs)) powerNew.push({ nation, analysis, items: powerItems });
    else if (entry.power && powerItems.length > 0) entry.power.items = powerItems;

    // Fixed problems are forgotten right away (so a repeat is announced again).
    if (upkeepItems.length === 0) delete entry.upkeep;
    if (powerItems.length === 0) delete entry.power;
    if (entry.upkeep || entry.power) config.alerted[id] = entry;
    else delete config.alerted[id];
  }
  for (const id of Object.keys(config.alerted)) if (!seen.has(id)) delete config.alerted[id]; // left / on VM

  // Announce, then remember only what was actually posted.
  const mentionCache = new Map();
  const state = { pinged: false };
  const remember = (list, kind) => {
    for (const { nation, items } of list) {
      const id = String(nation.id);
      config.alerted[id] = { ...(config.alerted[id] || {}), [kind]: { items, at: now } };
    }
  };

  try {
    if (upkeepNew.length > 0) {
      const rows = [];
      for (const { nation, analysis } of upkeepNew) rows.push(upkeepRow(nation, analysis, await mentionFor(guild, nation, mentionCache)));
      const embeds = buildEmbeds(
        `⛽ Not enough upkeep resources (${upkeepNew.length})`,
        0xe67e22,
        `These nations will run out of something within **${fmt(warnDays)} day${warnDays === 1 ? "" : "s"}** (cash: **${fmt(moneyDays)} day${moneyDays === 1 ? "" : "s"}**). Rates are measured from each nation's own stockpile, so a top-up you've just sent is already counted. Time to restock.`,
        rows
      );
      await postEmbeds(channel, embeds, roleId, state);
      remember(upkeepNew, "upkeep");
      stats.upkeepAlerts = upkeepNew.length;
      stats.alertsSent += upkeepNew.length;
    }
    if (powerNew.length > 0) {
      const rows = [];
      for (const { nation, analysis } of powerNew) rows.push(powerRow(nation, analysis, await mentionFor(guild, nation, mentionCache)));
      const embeds = buildEmbeds(
        `⚡ Cities without power (${powerNew.length})`,
        0xe74c3c,
        "Cities with no power can't run factories and lose output until it's fixed.",
        rows
      );
      await postEmbeds(channel, embeds, roleId, state);
      remember(powerNew, "power");
      stats.powerAlerts = powerNew.length;
      stats.alertsSent += powerNew.length;
    }
  } catch (error) {
    stats.errors += 1;
    console.error("[resourceAlerts] Couldn't post an alert:", error.message);
  }

  config.lastStats = { ...stats, flaggedUpkeep, flaggedPower, at: now };
  return stats;
}

module.exports = {
  ensureConfig,
  warnDaysFor,
  moneyWarnDaysFor,
  resolveTarget,
  fetchAllianceMembers,
  fetchOneNation,
  probeSchema,
  shouldAnnounce,
  runResourceAlertsForGuild
};
