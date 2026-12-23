const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");
const { getSettings, saveSettings } = require("../db");
const { lowStockDays } = require("../audit/upkeepRates");

module.exports = {
  minTier: "administrator",
  data: new SlashCommandBuilder()
    .setName("set_resource_policy")
    .setDescription("Set the upkeep buffer: how many days of upkeep you top each nation up to.")
    .addIntegerOption((opt) =>
      opt.setName("upkeep_buffer_days").setDescription("Days of upkeep to top nations up to, e.g. 5 (alerts fire lower, at 40% of this)").setMinValue(0).setRequired(true)
    ),

  async execute(interaction) {
    const days = interaction.options.getInteger("upkeep_buffer_days");

    const settings = getSettings(interaction.guildId);
    settings.resourcePolicy.upkeepBufferDays = days;
    saveSettings(interaction.guildId, settings);

    const embed = new EmbedBuilder()
      .setTitle("Resource Policy Updated")
      .setColor(0x2ecc71)
      .setDescription(
        `Upkeep buffer set to **${days} days** - the amount you aim to top each nation up to.\n` +
          `Alerts and the audit fire lower than that, when a nation will run out within **${lowStockDays(settings)} day(s)** (40% of the buffer), ` +
          "so a nation you topped up yesterday isn't flagged today. Override the alert level with `/resource_alerts setup warn_days`."
      );

    await interaction.reply({ embeds: [embed] });
  }
};
