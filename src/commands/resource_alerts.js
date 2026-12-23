const { SlashCommandBuilder, EmbedBuilder, ChannelType } = require("discord.js");
const { getMemberTier, meetsTier } = require("../permissions");
const { getSettings, saveSettings } = require("../db");
const { resolveNationInput } = require("../audit/resolveNationInput");
const { ensureConfig, warnDaysFor, moneyWarnDaysFor, resolveTarget, fetchOneNation, probeSchema } = require("../audit/resourceAlerts");
const { analyseNation, formatRunway, fmt, fmtAmount } = require("../audit/upkeepModel");
const rates = require("../audit/upkeepRates");

// /resource_alerts — alerts when a member can't keep its power plants and factories running,
// or has cities with no power.
//   setup   (administrator)  switch on/off, choose where, how often, how early to warn
//   status                    settings + what the last check found
//   check                     show one nation's numbers (handy to sanity-check the estimate)

function onOff(value) {
  return value ? "🟢 ON" : "🔴 OFF";
}

function describeSettings(settings) {
  const config = ensureConfig(settings);
  const target = resolveTarget(settings);
  const fromPolicy = config.warnDays === null || config.warnDays === undefined;
  const fallback = (own, effective) => (own || !effective ? "" : " *(from cooldown alerts)*");
  return [
    `**Alerts (master switch):** ${onOff(config.enabled)}`,
    `**Not enough upkeep resources:** ${onOff(config.upkeepEnabled)}`,
    `**Cities without power:** ${onOff(config.powerEnabled)}`,
    `**Alert channel:** ${target.channelId ? `<#${target.channelId}>` : "Not set"}${fallback(config.channelId, target.channelId)}`,
    `**Role to ping:** ${target.roleId ? `<@&${target.roleId}>` : config.noPing ? "🔕 None (no ping)" : "None"}${fallback(config.roleId, target.roleId)}`,
    `**Alert when something will run out within:** ${fmt(warnDaysFor(settings))} day(s)${fromPolicy ? ` *(40% of your ${rates.bufferDays(settings)}-day upkeep buffer from /set_resource_policy, so a nation you've just topped up isn't flagged)*` : ""}`,
    `**Warn when cash won't cover the upkeep for:** ${fmt(moneyWarnDaysFor(settings))} day(s)`,
    `**Checked every:** ${config.intervalMinutes} minutes`,
    `**Reminder if still unfixed:** ${config.reminderHours > 0 ? `every ${config.reminderHours} hour(s)` : "never"}`
  ];
}

function problems(settings) {
  const config = ensureConfig(settings);
  const list = [];
  if (!config.enabled) list.push("the alerts are OFF");
  if (!settings.alliance || !settings.alliance.id) list.push("no alliance is set (use `/set_alliance`)");
  if (!resolveTarget(settings).channelId) list.push("no channel is set");
  if (!config.upkeepEnabled && !config.powerEnabled) list.push("both alert types are OFF");
  return list.length > 0 ? `⚠️ Alerts won't be sent yet: ${list.join(", ")}.` : "";
}

function nationEmbed(nation, analysis, warnDays, moneyDays, readings) {
  const lines = [`[**${nation.nation_name}**](https://politicsandwar.com/nation/id=${nation.id}) · ${nation.num_cities} cities`];
  if (analysis.vacation) lines.push("🏖️ On Vacation Mode: nothing is made or used, so nothing is checked.");

  lines.push("", "**⚡ Power**");
  if (analysis.unpowered.length === 0) lines.push("✅ All cities are powered.");
  else {
    for (const c of analysis.unpowered.slice(0, 10)) lines.push(`❌ **${c.name}**: ${c.cause}`);
    if (analysis.unpowered.length > 10) lines.push(`…and ${analysis.unpowered.length - 10} more`);
  }

  lines.push("", `**⛽ Stockpile** (alert below ${fmt(warnDays)} day${warnDays === 1 ? "" : "s"}; cash below ${fmt(moneyDays)})`);
  const rows = analysis.materials.filter((m) => m.usesSomething || m.usePerDay > 0 || m.supplyPerDay > 0 || m.source === "measured");
  if (rows.length === 0) lines.push("This nation uses none of these.");
  for (const m of rows) {
    const name = m.key === "money" ? "💵 Money" : m.key === "food" ? "🍞 Food" : m.label;
    const stock = m.stock === null ? "?" : fmtAmount(m, m.stock);
    let verdict;
    if (m.stock === null) verdict = "❔ can't see the stockpile";
    else if (m.source === "measured") {
      verdict = m.burnPerDay === 0
        ? "✅ measured: not draining"
        : `${m.short ? "❌" : "✅"} measured: falling ${fmtAmount(m, m.burnPerDay)}/day over ~${Math.max(2, Math.round(m.measuredHours || 0))}h → ${formatRunway(m.runwayDays)}`;
    } else verdict = `⏳ still measuring (${readings} reading${readings === 1 ? "" : "s"} so far; needs a few hours)`;
    let model = "";
    if (m.key === "food" && !(m.usePerDay > 0)) model = "";
    else if (m.usePerDay > 0 || m.supplyPerDay > 0) model = `\n   ↳ rough formula: uses ${fmtAmount(m, m.usePerDay)} · makes ${fmtAmount(m, m.supplyPerDay)} per day *(for comparison only)*`;
    lines.push(`**${name}**: ${stock} · ${verdict}${model}`);
  }
  lines.push(
    "",
    "*The alert uses the **measured** figure: the bot records this nation's real stockpile every check and works out how fast it actually falls (ignoring top-ups). The rough formula is only a comparison and a last-resort check for an empty stockpile.*"
  );
  return new EmbedBuilder()
    .setTitle("🔎 Resource & power check")
    .setColor(analysis.shortages.length || analysis.unpowered.length ? 0xe67e22 : 0x2ecc71)
    .setDescription(lines.join("\n"));
}

module.exports = {
  minTier: "government",
  data: new SlashCommandBuilder()
    .setName("resource_alerts")
    .setDescription("Alerts for members low on upkeep resources or with unpowered cities.")
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Turn the alerts on or off and choose where they go.")
        .addBooleanOption((opt) => opt.setName("enabled").setDescription("Master switch: turn these alerts on or off"))
        .addBooleanOption((opt) => opt.setName("upkeep_alerts").setDescription("Alert when a nation will run out of materials"))
        .addBooleanOption((opt) => opt.setName("power_alerts").setDescription("Alert when a city has no power"))
        .addChannelOption((opt) =>
          opt.setName("channel").setDescription("Where to post (default: the cooldown alerts channel)").addChannelTypes(ChannelType.GuildText)
        )
        .addRoleOption((opt) => opt.setName("role").setDescription("Role to ping (default: the cooldown alerts role)"))
        .addBooleanOption((opt) => opt.setName("no_ping").setDescription("Post without pinging any role"))
        .addIntegerOption((opt) =>
          opt.setName("warn_days").setDescription("Alert when a resource will run out within this many days (default: 40% of your upkeep buffer)").setMinValue(0).setMaxValue(30)
        )
        .addIntegerOption((opt) =>
          opt.setName("money_days").setDescription("Warn when cash on hand won't cover the factories' money upkeep for this many days (default 1)").setMinValue(0).setMaxValue(30)
        )
        .addIntegerOption((opt) =>
          opt
            .setName("check_every")
            .setDescription("How often to check")
            .addChoices(
              { name: "30 minutes", value: 30 },
              { name: "1 hour", value: 60 },
              { name: "2 hours", value: 120 },
              { name: "4 hours", value: 240 }
            )
        )
        .addIntegerOption((opt) =>
          opt.setName("reminder_hours").setDescription("Repeat an unfixed alert after this many hours (0 = never)").setMinValue(0).setMaxValue(168)
        )
    )
    .addSubcommand((sub) => sub.setName("status").setDescription("Show the settings and what the last check found."))
    .addSubcommand((sub) =>
      sub.setName("schema").setDescription("Ask the game's API whether it offers any revenue / consumption data for a nation.")
    )
    .addSubcommand((sub) =>
      sub
        .setName("check")
        .setDescription("Show one nation's power and materials right now.")
        .addStringOption((opt) => opt.setName("nation").setDescription("Nation name, ID, link, or @mention").setRequired(true))
    ),

  async execute(interaction) {
    await interaction.deferReply();
    const sub = interaction.options.getSubcommand();
    const settings = getSettings(interaction.guildId);

    if (sub === "setup") {
      if (!meetsTier(getMemberTier(interaction.member, settings), "administrator")) {
        await interaction.editReply("🚫 Only administrators can change the alert settings.");
        return;
      }
      const config = ensureConfig(settings);
      const pick = (name) => interaction.options.getBoolean(name);
      const channel = interaction.options.getChannel("channel");
      const role = interaction.options.getRole("role");
      const noPing = pick("no_ping");
      const warn = interaction.options.getInteger("warn_days");
      const moneyDays = interaction.options.getInteger("money_days");
      const every = interaction.options.getInteger("check_every");
      const reminder = interaction.options.getInteger("reminder_hours");

      if (pick("enabled") !== null) config.enabled = pick("enabled");
      if (pick("upkeep_alerts") !== null) config.upkeepEnabled = pick("upkeep_alerts");
      if (pick("power_alerts") !== null) config.powerEnabled = pick("power_alerts");
      if (channel) config.channelId = channel.id;
      if (role) {
        config.roleId = role.id;
        config.noPing = false;
      }
      if (noPing === true) {
        config.roleId = null;
        config.noPing = true;
      } else if (noPing === false && !role) {
        config.noPing = false;
      }
      if (warn !== null) config.warnDays = warn;
      if (moneyDays !== null) config.moneyWarnDays = moneyDays;
      if (every !== null) config.intervalMinutes = every;
      if (reminder !== null) config.reminderHours = reminder;
      config.lastRunAt = null; // so a change is checked at the next tick
      saveSettings(interaction.guildId, settings);

      const warning = problems(settings);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle("Resource & Power Alerts Updated")
            .setColor(config.enabled ? 0x2ecc71 : 0xe74c3c)
            .setDescription(`${describeSettings(settings).join("\n")}${warning ? `\n\n${warning}` : "\n\nThe first check runs within about 15 minutes."}`)
        ]
      });
      return;
    }

    if (sub === "status") {
      const config = ensureConfig(settings);
      const lines = describeSettings(settings);
      const stats = config.lastStats;
      lines.push("");
      if (stats && stats.at) {
        lines.push(`**Last check:** <t:${Math.floor(stats.at / 1000)}:R>${stats.error ? ` — ❌ failed: ${stats.error}` : ""}`);
        if (!stats.error) {
          lines.push(`**Nations checked:** ${stats.checked}`);
          lines.push(`**Currently short of materials:** ${stats.flaggedUpkeep ?? 0}  ·  **With unpowered cities:** ${stats.flaggedPower ?? 0}`);
          lines.push(`**Alerts posted last check:** ${stats.alertsSent}`);
          if (stats.checked > 0) lines.push(`**Nations with measured rates:** ${stats.measured ?? 0} of ${stats.checked}${stats.learning > 0 ? ` (${stats.learning} still being learned; the bot needs a few hours of readings per nation)` : ""}`);
          if (stats.unreadable > 0) lines.push(`**Couldn't see the stockpile of:** ${stats.unreadable} nation(s)`);
        }
      } else {
        lines.push("**Last check:** not yet");
      }
      const warning = problems(settings);
      if (warning) lines.push("", warning);
      await interaction.editReply({ embeds: [new EmbedBuilder().setTitle("⛽ Resource & Power Alerts").setColor(0x3498db).setDescription(lines.join("\n"))] });
      return;
    }

    if (sub === "schema") {
      let found;
      try {
        found = await probeSchema();
      } catch (error) {
        await interaction.editReply(`❌ Couldn't ask the API: ${error.message}`);
        return;
      }
      const list = (names) => (names.length ? names.map((n) => `\`${n}\``).join(", ") : "*none*");
      const lines = [
        `I asked the game's API what it offers for a nation (**${found.nationFields.length}** fields) and for a city (**${found.cityFields.length}** fields).`,
        "",
        `**Nation fields that look like revenue / consumption / income:** ${list(found.nationMatches)}`,
        `**City fields that look like revenue / consumption / income:** ${list(found.cityMatches)}`,
        "",
        "Known to be cosmetic, not real consumption: `gross_domestic_product`, `gross_national_income` (the game refreshes them only when the nation opens its Revenue page).",
        "If you see anything else listed above that looks like real daily revenue or consumption, tell the developer its exact name and the bot can be switched to read it directly."
      ];
      await interaction.editReply({ embeds: [new EmbedBuilder().setTitle("🔬 What the game's API offers").setColor(0x3498db).setDescription(lines.join("\n").slice(0, 4000))] });
      return;
    }

    // check
    let nationId;
    try {
      nationId = await resolveNationInput(interaction.client, settings, interaction.options.getString("nation", true));
    } catch (error) {
      await interaction.editReply(`❌ ${error.message}`);
      return;
    }
    let nation;
    try {
      nation = await fetchOneNation(nationId);
    } catch (error) {
      await interaction.editReply(`❌ ${error.message}`);
      return;
    }
    const warnDays = warnDaysFor(settings);
    const moneyDays = moneyWarnDaysFor(settings);
    const guildId = interaction.guildId;
    const analysis = analyseNation(nation, nation.flags, warnDays, moneyDays, (key) => rates.measure(guildId, nation.id, key));
    await interaction.editReply({ embeds: [nationEmbed(nation, analysis, warnDays, moneyDays, rates.readingCount(guildId, nation.id))] });
  }
};
