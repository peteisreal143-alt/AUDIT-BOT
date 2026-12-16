const { SlashCommandBuilder, EmbedBuilder, ChannelType, PermissionFlagsBits } = require("discord.js");
const { getSettings } = require("../db");
const { getMemberTier, meetsTier } = require("../permissions");
const engine = require("../alarms/alarmEngine");
const { parseWhen, formatLocal, UserInputError } = require("../alarms/timeParse");

// /alarm — "remind us at <time> because <reason>".
//   set       create an alarm (optionally pinging a role/person, optionally repeating)
//   list      what's coming up
//   edit      change the time, reason, channel, pings or repeat
//   cancel    remove an alarm
//   timezone  the timezone clock times you type are read in (default UTC, the game's clock)
// Anyone with mentor permission can set alarms and manage their own; government can manage anyone's.

const REPEAT_CHOICES = [
  { name: "Every day", value: "daily" },
  { name: "Every week", value: "weekly" },
  { name: "Every month", value: "monthly" }
];
const WHEN_HELP = "When: in 2h, 45m, tomorrow 18:00, friday 9am, 2026-12-25 09:00, 25 dec 18:00";
const LIST_CHUNK = 3500;

const stamp = (ms) => `<t:${Math.floor(ms / 1000)}:F> (<t:${Math.floor(ms / 1000)}:R>)`;

function shorten(text, max) {
  const clean = String(text).replace(/\s+/g, " ");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function describeAlarm(alarm, offset) {
  const lines = [
    `**${alarm.reason}**`,
    `🕒 ${stamp(alarm.at)}`,
    `🌍 ${formatLocal(alarm.at, offset)}`,
    `📍 <#${alarm.channelId}>`
  ];
  const pings = [alarm.pingRoleId ? `<@&${alarm.pingRoleId}>` : "", alarm.pingUserId ? `<@${alarm.pingUserId}>` : ""].filter(Boolean);
  if (pings.length) lines.push(`🔔 ${pings.join(" ")}`);
  if (alarm.repeat) lines.push(`🔁 Repeats ${alarm.repeat}`);
  return lines.join("\n");
}

function canManage(interaction, settings, alarm) {
  if (alarm.createdBy === interaction.user.id) return true;
  return meetsTier(getMemberTier(interaction.member, settings), "government");
}

function checkChannel(interaction, channel) {
  if (!channel || !channel.isTextBased || !channel.isTextBased() || (channel.isThread && channel.isThread())) {
    throw new UserInputError("Pick a normal text channel for the alarm.");
  }
  const me = interaction.guild.members && interaction.guild.members.me;
  const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
  if (perms && (!perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages))) {
    throw new UserInputError(`I can't post in <#${channel.id}>. Give me **View Channel** and **Send Messages** there, or pick another channel.`);
  }
}

function channelOption(opt) {
  return opt.setName("channel").setDescription("Where to post it (default: this channel)").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
}

module.exports = {
  minTier: "mentor",
  data: new SlashCommandBuilder()
    .setName("alarm")
    .setDescription("Set reminders for tasks and planned work. The bot posts them (with the reason) when they're due.")
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Set an alarm.")
        .addStringOption((opt) => opt.setName("when").setDescription(WHEN_HELP).setRequired(true))
        .addStringOption((opt) => opt.setName("reason").setDescription("What to remind us about").setRequired(true).setMaxLength(500))
        .addChannelOption(channelOption)
        .addRoleOption((opt) => opt.setName("ping_role").setDescription("A role to ping when it goes off"))
        .addUserOption((opt) => opt.setName("ping_user").setDescription("A person to ping when it goes off"))
        .addStringOption((opt) => opt.setName("repeat").setDescription("Repeat it").addChoices(...REPEAT_CHOICES))
    )
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("Show the upcoming alarms.")
        .addBooleanOption((opt) => opt.setName("mine").setDescription("Only the alarms I set"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("edit")
        .setDescription("Change an alarm.")
        .addIntegerOption((opt) => opt.setName("id").setDescription("The alarm number (see /alarm list)").setRequired(true).setMinValue(1))
        .addStringOption((opt) => opt.setName("when").setDescription(WHEN_HELP))
        .addStringOption((opt) => opt.setName("reason").setDescription("The new reason").setMaxLength(500))
        .addChannelOption(channelOption)
        .addRoleOption((opt) => opt.setName("ping_role").setDescription("A role to ping"))
        .addUserOption((opt) => opt.setName("ping_user").setDescription("A person to ping"))
        .addBooleanOption((opt) => opt.setName("clear_pings").setDescription("Remove the role/person ping"))
        .addStringOption((opt) =>
          opt.setName("repeat").setDescription("Repeat it").addChoices(...REPEAT_CHOICES, { name: "Don't repeat", value: "none" })
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("cancel")
        .setDescription("Remove an alarm.")
        .addIntegerOption((opt) => opt.setName("id").setDescription("The alarm number (see /alarm list)").setRequired(true).setMinValue(1))
    )
    .addSubcommand((sub) =>
      sub
        .setName("timezone")
        .setDescription("Show or set the timezone clock times are read in (default UTC).")
        .addNumberOption((opt) =>
          opt.setName("utc_offset").setDescription("Hours from UTC, e.g. 1 for UTC+1, -5, 5.5 (administrators only)").setMinValue(-12).setMaxValue(14)
        )
    ),

  async execute(interaction) {
    await interaction.deferReply();
    const sub = interaction.options.getSubcommand();
    const settings = getSettings(interaction.guildId);
    const guildId = interaction.guildId;
    const offset = engine.getOffset(guildId);

    try {
      if (sub === "set") {
        const parsed = parseWhen(interaction.options.getString("when", true), { offsetMinutes: offset });
        const channel = interaction.options.getChannel("channel") || interaction.channel;
        checkChannel(interaction, channel);
        const role = interaction.options.getRole("ping_role");
        const user = interaction.options.getUser("ping_user");
        const alarm = engine.addAlarm(guildId, {
          at: parsed.at,
          reason: interaction.options.getString("reason", true),
          channelId: channel.id,
          pingRoleId: role ? role.id : null,
          pingUserId: user ? user.id : null,
          repeat: interaction.options.getString("repeat") || null,
          createdBy: interaction.user.id
        });
        const note = parsed.assumedTime ? `\n\nℹ️ You didn't give a time, so I used 09:00 (${formatLocal(alarm.at, offset).split("(")[1].replace(")", "")}).` : "";
        await interaction.editReply({
          embeds: [new EmbedBuilder().setTitle(`⏰ Alarm #${alarm.id} set`).setColor(0x2ecc71).setDescription(`${describeAlarm(alarm, offset)}${note}`)],
          allowedMentions: { parse: [] }
        });
        return;
      }

      if (sub === "list") {
        let alarms = engine.listAlarms(guildId);
        if (interaction.options.getBoolean("mine")) alarms = alarms.filter((a) => a.createdBy === interaction.user.id);
        if (alarms.length === 0) {
          await interaction.editReply("No alarms are set. Create one with `/alarm set`.");
          return;
        }
        const rows = alarms.map((a) => {
          const pings = [a.pingRoleId ? `<@&${a.pingRoleId}>` : "", a.pingUserId ? `<@${a.pingUserId}>` : ""].filter(Boolean).join(" ");
          return `**#${a.id}** <t:${Math.floor(a.at / 1000)}:R> · <t:${Math.floor(a.at / 1000)}:f>\n${shorten(a.reason, 140)}\n<#${a.channelId}>${a.repeat ? ` · 🔁 ${a.repeat}` : ""}${pings ? ` · 🔔 ${pings}` : ""} · by <@${a.createdBy}>`;
        });
        const pages = [];
        let current = "";
        for (const row of rows) {
          if (current && current.length + row.length + 2 > LIST_CHUNK) {
            pages.push(current);
            current = "";
          }
          current += `${current ? "\n\n" : ""}${row}`;
        }
        pages.push(current);
        const embeds = pages.slice(0, 5).map((text, i) =>
          new EmbedBuilder()
            .setTitle(i === 0 ? `⏰ Upcoming alarms (${alarms.length})` : "⏰ Upcoming alarms (continued)")
            .setColor(0xf1c40f)
            .setDescription(text)
            .setFooter(i === pages.length - 1 || i === 4 ? { text: `Times are shown in your own timezone. Clock times you type are read as ${formatLocal(Date.now(), offset).split("(")[1].replace(")", "")}.` } : { text: " " })
        );
        await interaction.editReply({ embeds, allowedMentions: { parse: [] } });
        return;
      }

      if (sub === "cancel" || sub === "edit") {
        const id = interaction.options.getInteger("id", true);
        const alarm = engine.getAlarm(guildId, id);
        if (!alarm) throw new UserInputError(`There's no alarm #${id}. See \`/alarm list\`.`);
        if (!canManage(interaction, settings, alarm)) {
          throw new UserInputError(`Alarm #${id} was set by <@${alarm.createdBy}>. Only they, or government and above, can change it.`);
        }

        if (sub === "cancel") {
          engine.removeAlarm(guildId, id);
          await interaction.editReply({
            embeds: [new EmbedBuilder().setTitle(`🗑️ Alarm #${id} cancelled`).setColor(0xe67e22).setDescription(`**${alarm.reason}**\nIt was due ${stamp(alarm.at)}.`)],
            allowedMentions: { parse: [] }
          });
          return;
        }

        const patch = {};
        const when = interaction.options.getString("when");
        if (when) patch.at = parseWhen(when, { offsetMinutes: offset }).at;
        const reason = interaction.options.getString("reason");
        if (reason) patch.reason = reason;
        const channel = interaction.options.getChannel("channel");
        if (channel) {
          checkChannel(interaction, channel);
          patch.channelId = channel.id;
        }
        const role = interaction.options.getRole("ping_role");
        const user = interaction.options.getUser("ping_user");
        if (interaction.options.getBoolean("clear_pings")) {
          patch.pingRoleId = null;
          patch.pingUserId = null;
        }
        if (role) patch.pingRoleId = role.id;
        if (user) patch.pingUserId = user.id;
        const repeat = interaction.options.getString("repeat");
        if (repeat) patch.repeat = repeat === "none" ? null : repeat;
        if (Object.keys(patch).length === 0) throw new UserInputError("Tell me what to change: the time, reason, channel, pings or repeat.");

        const updated = engine.updateAlarm(guildId, id, patch);
        await interaction.editReply({
          embeds: [new EmbedBuilder().setTitle(`⏰ Alarm #${id} updated`).setColor(0x2ecc71).setDescription(describeAlarm(updated, offset))],
          allowedMentions: { parse: [] }
        });
        return;
      }

      // timezone
      const wanted = interaction.options.getNumber("utc_offset");
      if (wanted === null) {
        await interaction.editReply(
          `🌍 Clock times you type (like \`tomorrow 18:00\`) are read in **${formatLocal(Date.now(), offset).split("(")[1].replace(")", "")}**. ` +
            "Add `UTC` to a time (e.g. `18:00 UTC`) to force UTC for that alarm. Alarms already set never move when this changes."
        );
        return;
      }
      if (!meetsTier(getMemberTier(interaction.member, settings), "administrator")) throw new UserInputError("Only administrators can change the timezone.");
      const minutes = Math.round(wanted * 4) * 15; // quarter-hour steps
      engine.setOffset(guildId, minutes);
      await interaction.editReply(`✅ Clock times are now read in **${formatLocal(Date.now(), minutes).split("(")[1].replace(")", "")}**. Alarms already set keep their exact time.`);
    } catch (error) {
      if (error instanceof UserInputError) {
        await interaction.editReply(`❌ ${error.message}`);
        return;
      }
      throw error;
    }
  }
};
