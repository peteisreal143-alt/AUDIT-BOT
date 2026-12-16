// textCommands.js
//
// "@Bot !command" - the text version of every slash command.
//
//   @auditbot !help                      same as /help
//   @auditbot !grand_audit Jinx          same as /grand_audit nation:Jinx
//   @auditbot !help grand_audit          how to write a command
//
// Why the @mention: other bots in the server already use "!", so a bare "!help"
// would collide with them. Only messages that START by mentioning THIS bot,
// followed by "!", are treated as commands.
//
// A bonus: Discord always gives a bot the text of messages that mention it, so
// this works even without the privileged "Message Content Intent".
//
// The commands themselves are NOT duplicated: the real slash-command code runs
// against a stand-in interaction (textInteraction.js), with options read from
// the slash command's own definition (textOptions.js). Same permission tiers,
// same behaviour.

const { EmbedBuilder } = require("discord.js");
const { getSettings } = require("./db");
const { getMemberTier, meetsTier } = require("./permissions");
const { tokenize, parseOptions, getJson, normalizeName, usageLine, optionLines, UsageError, TYPE } = require("./textOptions");
const { TextInteraction, TextModeUnsupported } = require("./textInteraction");
const { startForm } = require("./textForms");

const ALIASES = { commands: "help", h: "help", "?": "help" };

// Commands that can't run as text. The first is also a SECURITY rule: an API key
// must never be typed into a channel.
const BLOCKED = {
  link_api_key:
    "🔒 **`!link_api_key` isn't available as a text command.** It asks for your API key in a private pop-up form, and a key must never be typed in a channel. Please use the slash command **`/link_api_key`** instead.",
  export_settings:
    "🔒 **`!export_settings` isn't available as a text command.** A text channel can't keep the backup private (it contains role IDs and members' encrypted API keys). Please use the slash command **`/export_settings`**, whose reply only you can see.",
  set_project_order:
    "📝 **`!set_project_order` isn't available as a text command.** It opens an editing form. Please use the slash command **`/set_project_order`** instead."
};
// If someone pastes a secret after a blocked command, remove their message.
const DELETE_IF_EXTRA_TEXT = new Set(["link_api_key"]);

const TIER_EMOJI = { member: "🟢", mentor: "🟡", government: "🔵", administrator: "🔴" };

// --- small helpers ------------------------------------------------------------------

async function say(message, payload) {
  const body = typeof payload === "string" ? { content: payload } : { ...payload };
  body.allowedMentions = { repliedUser: false, parse: [], ...(body.allowedMentions || {}) };
  try {
    await message.reply({ ...body, failIfNotExists: false });
  } catch (error) {
    try {
      await message.channel.send(body);
    } catch (sendError) {
      console.error(`[textCommands] Couldn't reply in ${message.channelId}:`, sendError.message);
    }
  }
}

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

function suggestions(name, commands) {
  return [...commands.keys()]
    .map((candidate) => ({ candidate, score: candidate.includes(name) || name.includes(candidate) ? 1 : levenshtein(name, candidate) }))
    .filter((x) => x.score <= Math.max(2, Math.floor(name.length / 4)))
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map((x) => `\`!${x.candidate}\``);
}

function botName(message) {
  return (message.client.user && message.client.user.username) || "bot";
}

// How to write one command (or one of its sub-commands).
function commandHelpEmbed(command, name, message) {
  const json = getJson(command);
  const bot = botName(message);
  const tier = command.minTier || "member";
  const lines = [`${json.description || ""}`, `${TIER_EMOJI[tier] || "⚪"} Needs **${tier}** permission or higher.`];

  const subs = (json.options || []).filter((o) => o.type === TYPE.SUB || o.type === TYPE.GROUP);
  if (subs.length === 0) {
    lines.push("", "**How to write it**", `\`${usageLine(json, json, [], bot)}\``, ...optionLines(json));
  } else {
    for (const node of subs) {
      const leaves = node.type === TYPE.GROUP ? (node.options || []).map((s) => ({ sub: s, path: [node.name, s.name] })) : [{ sub: node, path: [node.name] }];
      for (const { sub, path } of leaves) {
        lines.push("", `**${path.join(" ")}** — ${sub.description || ""}`, `\`${usageLine(json, sub, path, bot)}\``, ...optionLines(sub));
      }
    }
  }
  lines.push("", `💡 Type just \`@${bot} !${name}\` and a form pops up to fill in. Or give options in order, or by name like \`nation:Jinx\`; use "quotes" around words that go together.`);

  let description = lines.join("\n");
  if (description.length > 3900) description = `${description.slice(0, 3850)}\n…`;
  return new EmbedBuilder().setTitle(`📖 !${name}`).setColor(0x3498db).setDescription(description);
}

function usageProblemEmbed(error, json, message) {
  const bot = botName(message);
  const lines = [`❌ ${error.message}`];
  if (error.leaf) {
    lines.push("", "**How to write it**", `\`${usageLine(json, error.leaf, error.path, bot)}\``, ...optionLines(error.leaf));
  }
  let description = lines.join("\n");
  if (description.length > 3900) description = `${description.slice(0, 3850)}\n…`;
  return new EmbedBuilder().setTitle(`That didn't work: !${json.name}`).setColor(0xe74c3c).setDescription(description);
}

// Finds out whether a message is "@Bot !something" and returns what follows the "!".
// Returns null if it isn't a command; "" if it is only the mention.
function readTrigger(message) {
  const content = message.content;
  const me = message.client.user;
  if (!content || !me) return null;
  const roleId = message.guild && message.guild.members && message.guild.members.me && message.guild.members.me.roles && message.guild.members.me.roles.botRole
    ? message.guild.members.me.roles.botRole.id
    : null;
  const mention = roleId ? `(?:<@!?${me.id}>|<@&${roleId}>)` : `<@!?${me.id}>`;
  const match = new RegExp(`^\\s*${mention}\\s*([\\s\\S]*)$`).exec(content);
  if (!match) return null;
  const rest = match[1].trim();
  if (rest === "") return { mentionOnly: true, body: "" };
  if (!rest.startsWith("!")) return null; // someone just talking to the bot: not a command
  return { mentionOnly: false, body: rest.slice(1).trim() };
}

// --- the handler --------------------------------------------------------------------

// commands: the same Map of slash commands the bot already loaded.
async function handleTextCommand(message, commands) {
  if (!message.guild || !message.member || !message.author || message.author.bot) return;
  const trigger = readTrigger(message);
  if (!trigger) return;
  const bot = botName(message);

  if (trigger.mentionOnly || trigger.body === "") {
    await say(message, `👋 Hi! Type **@${bot} !help** to see what I can do, or use my slash commands (type \`/\`).`);
    return;
  }

  const nameMatch = /^(\S+)([\s\S]*)$/.exec(trigger.body);
  let name = normalizeName(nameMatch[1]);
  name = ALIASES[name] || name;
  const remainder = nameMatch[2];

  const command = commands.get(name);
  if (!command) {
    const maybe = suggestions(name, commands);
    await say(message, `❌ I don't know \`!${nameMatch[1]}\`.${maybe.length ? ` Did you mean ${maybe.join(" or ")}?` : ""}\nType **@${bot} !help** to see everything I can do.`);
    return;
  }

  if (BLOCKED[name]) {
    if (DELETE_IF_EXTRA_TEXT.has(name) && remainder.trim() !== "") {
      await message.delete().catch(() => {});
      await say(message, `${BLOCKED[name]}\n\nI removed your message in case it contained a secret.`);
    } else {
      await say(message, BLOCKED[name]);
    }
    return;
  }

  const settings = getSettings(message.guild.id);
  const tier = getMemberTier(message.member, settings);
  if (!meetsTier(tier, command.minTier)) {
    await say(message, `🚫 You need **${command.minTier}** permission or higher to use \`!${name}\`.`);
    return;
  }

  const tokens = tokenize(remainder);

  // "@Bot !help grand_audit" explains one command instead of opening the help menu.
  if (name === "help" && tokens.length > 0) {
    const wanted = normalizeName(tokens[0].replace(/^[!/]/, ""));
    const target = commands.get(ALIASES[wanted] || wanted);
    if (!target) {
      const maybe = suggestions(wanted, commands);
      await say(message, `❌ I don't know a command called \`${tokens[0]}\`.${maybe.length ? ` Did you mean ${maybe.join(" or ")}?` : ""}`);
      return;
    }
    await say(message, { embeds: [commandHelpEmbed(target, ALIASES[wanted] || wanted, message)] });
    return;
  }

  const json = getJson(command);

  // Reads the typed words and runs the command. Returns { ok: true } (it ran, or we
  // already told the person why not) or { ok: false, error } for a mistake in what was typed.
  async function parseAndRun(words) {
    let parsed;
    try {
      parsed = await parseOptions(json, words, { guild: message.guild, client: message.client, message });
    } catch (error) {
      if (error instanceof UsageError) return { ok: false, error };
      throw error;
    }

    const interaction = new TextInteraction(message, name, parsed);
    try {
      await command.execute(interaction, getSettings(message.guild.id), commands);
    } catch (error) {
      if (error instanceof TextModeUnsupported) {
        await say(message, `📝 **\`!${name}\`** needs ${error.message.replace(/ aren't available.*/, "")}, which only works as a slash command. Please use **\`/${name}\`** instead.`);
        return { ok: true };
      }
      console.error(`Error running !${name}:`, error);
      await say(message, "⚠️ Something went wrong running that command. Please try again.");
    }
    return { ok: true };
  }

  const outcome = await parseAndRun(tokens);
  if (outcome.ok) return;

  // Missing required values, or a sub-command not chosen yet -> offer a form.
  const problem = outcome.error;
  if (problem.code === "missing" || problem.code === "needs_sub") {
    await startForm({
      message,
      name,
      error: problem,
      run: parseAndRun,
      describeError: (error) => usageProblemEmbed(error, json, message)
    });
    return;
  }
  await say(message, { embeds: [usageProblemEmbed(problem, json, message)] });
}

module.exports = { handleTextCommand, readTrigger, levenshtein };
