// index.js
//
// This is the file that actually starts the bot. Run it with:
//     npm start
//
// Install any missing packages before anything else is loaded.
require("./ensureDependencies").ensureDependencies();

require("dotenv").config();
const { Client, GatewayIntentBits, Options, MessageFlags } = require("discord.js");
const { loadCommands } = require("./loadCommands");
const { getSettings } = require("./db");
const { getMemberTier, meetsTier } = require("./permissions");
const { startScheduler } = require("./scheduler");
const { autoRegisterCommands } = require("./autoRegister");
const { startProjectBuyWatcher } = require("./audit/projectBuyWatcher");
const autoClean = require("./channelTools/autoClean");
const alarmEngine = require("./alarms/alarmEngine");
const { handlePrefixMessage } = require("./prefixCommands");
const { handleTextCommand } = require("./textCommands");
const { textMessageOwner } = require("./textInteraction");

const { DISCORD_TOKEN } = process.env;

if (!DISCORD_TOKEN) {
  console.error("❌ Missing DISCORD_TOKEN in your .env file.");
  process.exit(1);
}

// Safety net: if something goes wrong that isn't caught anywhere else,
// log it instead of crashing the whole bot. Without this, a single failed
// Discord API call (e.g. a expired/duplicate interaction) can take the
// entire bot offline instead of just failing that one command.
process.on("unhandledRejection", (error) => {
  console.error("⚠️ Unhandled promise rejection (bot is still running):", error);
});
process.on("uncaughtException", (error) => {
  console.error("⚠️ Uncaught exception (bot is still running):", error);
});

// "?" text commands need Discord's privileged "Message Content Intent". If it
// isn't switched on in the Developer Portal, Discord refuses the login - so
// we try with it first and fall back to slash-commands-only (see start()).
// Set ENABLE_PREFIX_COMMANDS=false in your variables to skip the attempt.
const WANT_PREFIX_COMMANDS = String(process.env.ENABLE_PREFIX_COMMANDS ?? "true").toLowerCase() !== "false";

function createClient(withMessageContent) {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages]; // GuildMessages lets Auto-Clean see new messages
  if (withMessageContent) intents.push(GatewayIntentBits.MessageContent);
  return new Client({
    intents,
    // The bot never needs old messages kept in memory, so don't keep any.
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 })
  });
}

const commands = loadCommands();

// Some commands open a private modal form — map each modal's custom ID
// back to the command that handles its submission.
const modalHandlers = new Map();
for (const command of commands.values()) {
  if (command.modalCustomId && command.handleModalSubmit) {
    modalHandlers.set(command.modalCustomId, command);
  }
}

// Some commands use persistent button interactions (e.g. /help's category
// buttons). Map each button prefix back to the command that handles clicks.
const buttonHandlers = new Map();
for (const command of commands.values()) {
  if (command.buttonPrefix && command.handleButton) {
    buttonHandlers.set(command.buttonPrefix, command);
  }
}

// Tries to tell the person something went wrong, but never lets that
// attempt itself crash the bot if Discord rejects it too.
async function safeErrorReply(interaction, content) {
  try {
    const message = { content, flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(message);
    } else {
      await interaction.reply(message);
    }
  } catch (error) {
    console.error("⚠️ Couldn't even send the error message back to Discord:", error.message);
  }
}

// Attaches all the bot's event handlers to a client.
function wireClient(client, prefixEnabled) {
  client.once("ready", async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    console.log(`   Loaded ${commands.size} commands: ${[...commands.keys()].join(", ")}`);
    // Auto-register slash commands with Discord if anything has changed.
    // No-ops if commands are already up to date — no unnecessary API calls.
    await autoRegisterCommands(commands);
    startScheduler(client);
    startProjectBuyWatcher(client);
    autoClean.init(client).catch((error) => console.error("[autoClean] Start-up failed:", error));
  alarmEngine.init(client).catch((error) => console.error("[alarms] Start-up failed:", error));
    if (!prefixEnabled) {
      console.log("ℹ️ '?' prefix commands are OFF (slash commands work normally).");
    }
  });

  client.on("interactionCreate", async (interaction) => {
    try {
      // Type-ahead suggestions for options that have them (e.g. /project_check).
      if (interaction.isAutocomplete && interaction.isAutocomplete()) {
        const command = commands.get(interaction.commandName);
        if (command && command.autocomplete) {
          try {
            await command.autocomplete(interaction);
          } catch (error) {
            console.error(`Error in autocomplete for ${interaction.commandName}:`, error.message);
          }
        }
        return;
      }

      if (interaction.isModalSubmit()) {
        const handler = modalHandlers.get(interaction.customId);
        if (!handler) return;
        try {
          await handler.handleModalSubmit(interaction);
        } catch (error) {
          console.error(`Error handling modal submit for ${interaction.customId}:`, error);
          await safeErrorReply(interaction, "⚠️ Something went wrong processing that. Please try again.");
        }
        return;
      }

      if (interaction.isButton()) {
        // Buttons on a reply to an "@Bot !command" belong to the person who asked.
        const owner = interaction.message ? textMessageOwner(interaction.message.id) : null;
        if (owner && owner !== interaction.user.id) {
          await safeErrorReply(interaction, "🔒 Only the person who ran that command can use its buttons. Type `@Bot !help` to get your own.");
          return;
        }
        // Find a handler whose prefix matches this button's custom ID
        for (const [prefix, handler] of buttonHandlers.entries()) {
          if (interaction.customId.startsWith(prefix)) {
            try {
              await handler.handleButton(interaction, commands);
            } catch (error) {
              console.error(`Error handling button ${interaction.customId}:`, error);
              await safeErrorReply(interaction, "⚠️ Something went wrong. Please try again.");
            }
            return;
          }
        }
        return;
      }

      if (!interaction.isChatInputCommand()) return;

      const command = commands.get(interaction.commandName);
      if (!command) return;

      // This bot only works inside a server (not in DMs), since settings are per-server.
      if (!interaction.guild || !interaction.member) {
        await safeErrorReply(interaction, "This bot only works inside a Discord server.");
        return;
      }

      const settings = getSettings(interaction.guildId);
      const tier = getMemberTier(interaction.member, settings);

      if (!meetsTier(tier, command.minTier)) {
        await safeErrorReply(interaction, `🚫 You need **${command.minTier}** permission or higher to use \`/${command.data.name}\`.`);
        return;
      }

      try {
        await command.execute(interaction, settings, commands);
      } catch (error) {
        console.error(`Error running /${command.data.name}:`, error);
        await safeErrorReply(interaction, "⚠️ Something went wrong running that command. Please try again.");
      }
    } catch (outerError) {
      // Catch-all: nothing above should ever crash the whole bot.
      console.error("⚠️ Unexpected error handling an interaction:", outerError);
    }
  });

  // Auto-Clean watches every new message (cheap: ignores channels that aren't set up),
  // and "?" commands are read from the same event.
  client.on("messageCreate", (message) => {
    autoClean.onMessageCreate(message).catch((error) => console.error("[autoClean] Error handling a message:", error.message));
    // "@Bot !command" - every slash command as text. Needs no privileged intent
    // (Discord always includes the text of messages that mention the bot).
    handleTextCommand(message, commands).catch((error) => console.error("[textCommands] Error handling a command:", error));
    if (prefixEnabled) {
      handlePrefixMessage(message).catch((error) => console.error("[prefix] Error handling a command:", error));
    }
  });

  // A deleted channel can't be cleaned any more: forget its settings.
  client.on("channelDelete", (channel) => {
    try {
      autoClean.onChannelDelete(channel);
    } catch (error) {
      console.error("[autoClean] Error handling a deleted channel:", error.message);
    }
  });

  return client;
}

function isDisallowedIntents(error) {
  return (error && error.code === "DisallowedIntents") || /disallowed intents|privileged intent/i.test((error && error.message) || "");
}

async function start() {
  let client = wireClient(createClient(WANT_PREFIX_COMMANDS), WANT_PREFIX_COMMANDS);
  try {
    await client.login(DISCORD_TOKEN);
  } catch (error) {
    if (WANT_PREFIX_COMMANDS && isDisallowedIntents(error)) {
      console.error(
        "⚠️ Discord says the 'Message Content Intent' isn't enabled, so '?' commands are OFF.\n" +
          "   To turn them on: Discord Developer Portal -> your application -> Bot -> Privileged Gateway Intents -> enable MESSAGE CONTENT INTENT, then restart.\n" +
          "   Starting without them (slash commands and Auto-Clean still work)..."
      );
      try { client.destroy(); } catch (destroyError) { /* never connected */ }
      client = wireClient(createClient(false), false);
      await client.login(DISCORD_TOKEN);
    } else {
      throw error;
    }
  }
}

// Save Auto-Clean's pending list before a restart/redeploy so nothing is lost.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    try {
      autoClean.flush();
    } finally {
      process.exit(0);
    }
  });
}

start().catch((error) => {
  console.error("❌ Couldn't log in to Discord:", error.message);
  process.exit(1);
});
