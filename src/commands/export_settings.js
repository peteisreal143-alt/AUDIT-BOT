const { SlashCommandBuilder, AttachmentBuilder, MessageFlags } = require("discord.js");
const backup = require("../backup");

// /export_settings — a COMPLETE backup of this server's bot data.
//
// Everything is included automatically (no list of fields to keep up to date):
// all configuration, the audit history, VM Guard (including the roles taken from
// members in VM), DM reminders, project/city alert memory, Auto-Clean, and the
// linked API keys (still encrypted). Restore it with /import_settings.

module.exports = {
  minTier: "administrator",
  data: new SlashCommandBuilder()
    .setName("export_settings")
    .setDescription("Download a COMPLETE backup: all settings, audit history, VM Guard memory, alerts, and more.")
    .addBooleanOption((opt) =>
      opt.setName("include_history").setDescription("Include the audit history (default: yes; turn off if the file is too big for Discord)")
    )
    .addBooleanOption((opt) =>
      opt.setName("include_api_keys").setDescription("Include members' linked API keys, still encrypted (default: yes)")
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const includeHistory = interaction.options.getBoolean("include_history") !== false;
    const includeKeys = interaction.options.getBoolean("include_api_keys") !== false;

    let file;
    let data;
    try {
      data = backup.buildBackup(interaction.guildId, { includeHistory, includeKeys, exportedBy: interaction.user.username });
      file = backup.serialize(data, interaction.guildId);
    } catch (error) {
      await interaction.editReply(`❌ Couldn't create the backup: ${error.message}`);
      return;
    }

    const summary = backup.describe(interaction.guildId, { kind: "full", backup: data }, { compare: false });
    const attachment = new AttachmentBuilder(file.buffer, { name: file.filename });
    await interaction.editReply({
      content:
        `✅ **Complete backup ready** (${(file.bytes / 1024).toFixed(file.bytes > 1048576 ? 0 : 1)} KB${file.compressed ? ", compressed" : ""}). Keep this file safe.\n\n` +
        `${summary.lines.join("\n")}\n\n` +
        "⚠️ It holds role/channel IDs and members' **encrypted** API keys. Don't share it, and keep your `ENCRYPTION_KEY` safe: the keys can only be restored with the same one.\n" +
        "Restore it any time with `/import_settings`.",
      files: [attachment]
    });
  }
};
