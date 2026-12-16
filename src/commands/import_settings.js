const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require("discord.js");
const backup = require("../backup");
const { BusyError } = require("../maintenance");

// /import_settings — restore a backup made with /export_settings.
// First run it with confirm:False to see exactly what the file contains, then with confirm:True.
// A safety copy of the current data is saved before anything is changed.

const MAX_FILE_BYTES = 60 * 1024 * 1024;

module.exports = {
  minTier: "administrator",
  data: new SlashCommandBuilder()
    .setName("import_settings")
    .setDescription("Restore a complete backup made with /export_settings.")
    .addAttachmentOption((opt) =>
      opt.setName("backup_file").setDescription("The backup file (.json or .json.gz) from /export_settings").setRequired(true)
    )
    .addBooleanOption((opt) =>
      opt
        .setName("confirm")
        .setDescription("False = preview what's in the file (safe). True = actually restore it.")
        .setRequired(true)
    )
    .addBooleanOption((opt) =>
      opt.setName("restore_api_keys").setDescription("Also restore the linked API keys from the file (default: yes)")
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const confirm = interaction.options.getBoolean("confirm");
    const restoreKeys = interaction.options.getBoolean("restore_api_keys") !== false;
    const attachment = interaction.options.getAttachment("backup_file");

    if (attachment.size > MAX_FILE_BYTES) {
      await interaction.editReply("❌ That file is too large to be one of my backups.");
      return;
    }

    let parsed;
    try {
      const response = await fetch(attachment.url);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      parsed = backup.parseBackup(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      await interaction.editReply(`❌ Couldn't read that file: ${error.message}`);
      return;
    }

    const info = backup.describe(interaction.guildId, parsed);
    const exported = parsed.backup._exportedAt ? `<t:${Math.floor(new Date(parsed.backup._exportedAt).getTime() / 1000)}:F>` : "unknown time";
    const header = `Backup made ${exported} by **${parsed.backup._exportedBy ?? "unknown"}**.\n\n`;
    const warnings = info.warnings.length > 0 ? `\n\n${info.warnings.map((w) => `⚠️ ${w}`).join("\n")}` : "";

    if (!confirm) {
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle("Preview — nothing has been changed yet")
            .setColor(0x3498db)
            .setDescription(
              `${header}**This file would restore:**\n${info.lines.join("\n")}${warnings}\n\n` +
                "A safety copy of your current data is saved first. Run again with `confirm: True` to restore."
            )
        ]
      });
      return;
    }

    let report;
    try {
      report = await backup.restoreBackup(interaction.guildId, parsed, { restoreKeys });
    } catch (error) {
      if (error instanceof BusyError) {
        await interaction.editReply(`⏳ ${error.message}`);
        return;
      }
      console.error("[import_settings] Restore failed:", error);
      await interaction.editReply(`❌ The restore failed: ${error.message}\nYour data was not changed unless a safety copy folder was reported above.`);
      return;
    }

    const lines = [];
    if (parsed.kind === "legacy") {
      lines.push(`⚙️ Restored ${report.legacyFields.length} configuration field(s) from the older-style backup.`);
    } else {
      lines.push("⚙️ All configuration restored.");
      if (report.history) lines.push(report.history.skipped ? "📜 Audit history: left as it was." : `📜 Audit history: merged (${report.history.added.toLocaleString("en-US")} records added, ${report.history.total.toLocaleString("en-US")} total).`);
      if (report.keys) lines.push(`🔑 API keys: ${report.keys.restored} restored, ${report.keys.kept} kept${report.keys.reason ? ` (${report.keys.reason})` : ""}.`);
      const labels = Object.fromEntries(backup.STORES.map((s) => [s.key, s.label]));
      for (const [key, result] of Object.entries(report.stores)) lines.push(`${result === "restored" ? "✅" : "➖"} ${labels[key]}: ${result}`);
    }
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle("✅ Backup restored")
          .setColor(0x2ecc71)
          .setDescription(
            `${header}${lines.join("\n")}${warnings}\n\n` +
              `🗂️ A copy of your previous data was saved on the server first (\`data/backups/${interaction.guildId}/\`).\n` +
              "If any role or channel in the backup no longer exists here, reconfigure those commands."
          )
      ]
    });
  }
};
