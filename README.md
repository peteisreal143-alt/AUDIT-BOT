# TUN Audit Bot — Setup Guide (Stage 1)

This is Stage 1 of your bot: it connects to Discord and lets Administrators
configure alliance settings (alliance info, MMR, scoring, passing %, roles).
The actual nation-auditing commands come in Stage 2.

## What you need installed on your computer (one-time)

1. **Node.js** — download and install the "LTS" version from https://nodejs.org
   - To check it worked, open a terminal (Command Prompt on Windows, Terminal on
     Mac) and type: `node -v` — you should see a version number like `v20.x.x`.

## Setup steps

1. Unzip this project folder somewhere on your computer (e.g. your Desktop).
2. Open a terminal **inside this folder**.
   - Windows: open the folder in File Explorer, click the address bar, type `cmd`, press Enter.
   - Mac: right-click the folder → "New Terminal at Folder" (or open Terminal and `cd` into it).
3. Install the bot's dependencies (the libraries it needs):
   ```
   npm install
   ```
4. Make a copy of `.env.example` and rename the copy to `.env`.
5. Open `.env` in any text editor and fill in:
   - `DISCORD_TOKEN` — your bot's token from the Discord Developer Portal.
   - `DISCORD_CLIENT_ID` — your bot's Application/Client ID (same page).
   - `DISCORD_GUILD_ID` — your test server's ID. (Recommended while testing —
     commands appear instantly instead of taking up to an hour.)
     To get a server ID: in Discord, turn on Developer Mode (User Settings →
     Advanced), then right-click your server icon → "Copy Server ID".
   - `PNW_API_KEY` — your Politics & War API key.
6. Tell Discord what commands your bot has (run this once, and again any time
   commands change):
   ```
   npm run deploy
   ```
7. Start the bot:
   ```
   npm start
   ```
   You should see `✅ Logged in as YourBotName#1234` in the terminal.
8. In Discord, type `/` in a channel your bot can see — you should see the
   commands appear (e.g. `/set_alliance`, `/view_scores`).

If your bot isn't in your server yet: go to the Discord Developer Portal →
your application → OAuth2 → URL Generator → check `bot` and
`applications.commands` scopes, check the `Administrator` permission (or pick
specific permissions if you prefer), copy the generated link, open it in your
browser, and invite the bot to your server.

## Deploying to Railway

1. **Put this project on GitHub**, with `package.json` at the **root** of the repo (not nested inside another folder) — this matters for the volume path step below.
   - If you're not already using git: in VS Code, click the Source Control icon on the left sidebar → "Publish to GitHub" → follow the prompts. This creates the repo and pushes your code in one go.
2. In Railway: **New Project → Deploy from GitHub repo** → pick this repo. It'll attempt a first deploy and fail — that's expected, since it has no secrets yet.
3. Go to your service → **Variables** tab → add the same 4 values from your `.env` file: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`, `PNW_API_KEY`.
4. **Set up persistent storage** (important — without this, your alliance settings and audit history get wiped every time you redeploy):
   - Go to your service → **Settings → Volumes → New Volume**.
   - Set the mount path to `/app/data`.
   - Railway will redeploy automatically after this.
5. Check the **Deployments → Logs** tab. You should see `✅ Logged in as YourBotName#1234` once it's live.
6. **Stop running the bot on your own computer** (`Ctrl+C` in VS Code) once Railway is confirmed live — having two copies of the bot logged in with the same token at once can cause duplicate/conflicting replies to commands.

**Slash commands don't need to be redeployed when you move hosts.** `/npm run deploy` registers commands with Discord directly (not with Railway), so the commands you already registered while testing locally will keep working on Railway automatically. You only need to run `npm run deploy` again (from anywhere, including your own computer) if you add or change a command in the future.

## Folder map (what each thing does)

```
src/
  index.js            <- starts the bot, handles permission checks
  deploy-commands.js  <- registers slash commands with Discord
  loadCommands.js      <- auto-loads every file in src/commands
  db.js               <- simple JSON-file storage (settings + history)
  permissions.js      <- figures out Member/Mentor/Government/Administrator
  commands/           <- one file per slash command
data/                  <- where each server's settings get saved (auto-created)
```

## Commands available in this stage

- `/set_alliance` (Administrator)
- `/set_passing_score` (Administrator)
- `/set_audit_score` (Administrator)
- `/set_mmr` (Administrator)
- `/set_role` (Administrator) — promote a Discord role to Mentor/Government/Administrator
- `/view_scores` (Member)
- `/view_mmr` (Member)
- `/audit_history` (Member) — will be empty until Stage 2 adds real audits.


## Auto-Clean (automatic message deletion)

Deletes messages in chosen channels a set time after they are posted - every
message has its own countdown. It is a general channel tool (recruitment,
bot commands, temporary reports, activity feeds...), not tied to audits.
**Administrators only.**

Slash commands: `/autoclean enable | modify | disable | remove | view | list | exempt_user | exempt_role`
Prefix commands: the same, e.g. `?autoclean enable #bot-commands 5m`, `?autoclean list`, `?autoclean help`

- Times: `30s`, `5m`, `2h`, `1d`, `1h30m` (5 seconds to 30 days).
- Pinned messages are kept by default (`keep_pinned` / `keep-pins` / `delete-pins`).
- Exempt users and roles are never deleted. Exemptions apply to messages posted after they are added.
- Only messages posted **after** Auto-Clean is enabled are deleted.
- The bot needs **View Channel**, **Read Message History** and **Manage Messages** in the channel
  (without Manage Messages it can only delete its own messages).
- Settings and waiting messages are saved in `data/<serverId>.autoclean.json` (inside your volume).
  After a restart the bot reloads them and also catches up on messages posted while it was offline.

### Turning on the "?" commands
Reading message text needs Discord's privileged **Message Content Intent**:
Developer Portal -> your application -> **Bot** -> *Privileged Gateway Intents* -> enable **MESSAGE CONTENT INTENT**, then restart.
If it isn't enabled the bot still starts normally (slash commands and Auto-Clean work) and logs how to enable it.
Optional variables: `ENABLE_PREFIX_COMMANDS=false` (never try), `COMMAND_PREFIX=!` (use a different prefix than `?`).


## Text commands: `@Bot !command`

Every slash command also works as text, by mentioning the bot and then using `!`:

    @auditbot !help
    @auditbot !grand_audit Jinx
    @auditbot !grand_audit nation:Jinx verbose:yes
    @auditbot !autoclean enable channel:#bot-commands duration:5m
    @auditbot !help grand_audit        <- shows how to write that command

- The @mention is required so the bot never reacts to other bots' `!` commands.
- Same permission tiers as the slash commands. Options go in the order the slash menu lists them, or by name
  (`name:value`). Use "quotes" around words that belong together. Sub-commands are typed first (`!vm_guard status`).
- Replies that are private as slash commands (`/help`, `/unlink_api_key`) are simply posted in the channel; buttons on a text reply only work for the person who asked.
- `!link_api_key` and `!set_project_order` are slash-only (they use private pop-up forms; an API key must never
  be typed in a channel - if someone pastes one after `!link_api_key`, the bot deletes their message).
- Needs no privileged intent: Discord always gives a bot the text of messages that mention it.
- **Forms:** type a command with nothing after it (`@auditbot !grand_audit`) and the bot replies with a
  **📝 Fill in form** button; click it, fill in the pop-up, and the command runs. Commands with sub-commands
  (`@auditbot !autoclean`) first show a menu to choose the action. Wrong values bring the form back pre-filled.
  Only the person who typed the command can use its form. (Discord only allows pop-ups as the answer to a click,
  never directly from a typed message - hence the button.)
- New commands work as text automatically; nothing to register.


## Project check (`/project_check`)

Lists which alliance members have a project and which don't, e.g. `/project_check project:Iron Dome`
(or `@Bot !project_check iron dome`). Type-ahead suggests project names; partial names and aliases work.
Two tabs (✅ Have / ❌ Missing), biggest nations first, with city counts and Discord mentions, paged 15 at a time.
🔄 Refresh re-reads the game data (results are otherwise cached for a minute to save API requests).
Needs mentor permission or higher.


## Resource & power alerts (`/resource_alerts`)

Posts an alert when an alliance member
- **doesn't have enough to keep its production running**: the raw materials its power plants and factories burn
  (coal, oil, uranium, iron, bauxite, lead - counting what the nation's own mines make) **and the money** its
  power plants, mines and factories cost every day, or
- **has a city with no power** (with the likely cause: no plant, plants too small, or out of fuel).

Setup (administrator): `/resource_alerts setup enabled:true channel:#alerts` (also `role`, `no_ping`,
`warn_days`, `check_every`, `reminder_hours`, `upkeep_alerts`, `power_alerts`). `/resource_alerts status` shows the
settings and what the last check found; `/resource_alerts check nation:Jinx` shows one nation's numbers.

- "Not enough" = the materials will run out within the warning time. By default that is your upkeep buffer from
  `/set_resource_policy`; `warn_days` overrides it (0 = only when it has run out).
- Checked every hour by default. A problem is announced once, again if a NEW one appears, as a reminder every
  24 hours while unfixed (`reminder_hours:0` = never), and forgotten when fixed.
- What each building uses: coal/oil plants burn 0.1 per 100 infrastructure powered per turn, nuclear 0.2 uranium per
  1,000; a steel mill uses iron + coal, an aluminum refinery bauxite, an oil refinery oil (to make gasoline), a munitions
  factory lead - all scaled by the 2nd-5th-building bonus and by Ironworks / Bauxiteworks / Emergency Gasoline Reserve.
  Money per day: plants $500-10,500, mines $400-5,000, factories $2,500-4,000 (see `MONEY_UPKEEP_PER_DAY`).
- Money is cash on hand against that daily upkeep; **income isn't counted** (the bot can't see it), so it has its own
  shorter warning time: `money_days` (default 1 day).
- Applicants and members on Vacation Mode are skipped. Channel and role fall back to the cooldown alerts' settings.
- The material figures are **estimates** from the game's published rules (power-plant fuel use, factory inputs and
  their stacking bonuses, Ironworks / Bauxiteworks / Emergency Gasoline Reserve / Uranium Enrichment Program).
  Food is not part of this check. If `check` ever disagrees with a nation's real numbers, the rates are
  all in one place: `src/audit/upkeepModel.js`.
