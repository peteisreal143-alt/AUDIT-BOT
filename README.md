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
- is **running low on food, money or a raw material** (coal, oil, uranium, iron, bauxite, lead), or
- **has a city with no power** (with the likely cause: no plant, plants too small, or out of fuel).

Setup (administrator): `/resource_alerts setup enabled:true channel:#alerts` (also `role`, `no_ping`, `warn_days`,
`money_days`, `check_every`, `reminder_hours`, `upkeep_alerts`, `power_alerts`). `/resource_alerts status` shows the
settings and what the last check found; `/resource_alerts check nation:Jinx` shows one nation's numbers.

**How it knows what a nation uses.** The game does not publish a nation's daily consumption, and it changes constantly
(population, military, buildings, seasons, wars...). So nothing is configured or assumed: every check (hourly by default)
the bot writes down each member's real stockpile, and **measures how fast it actually falls**, turn by turn
(median of the last 2 days; turns where the stock rose - a top-up you sent - are ignored, so a deposit can't hide real use
and a purchase can't distort it). A nation needs a few hours of readings before it is judged; until then only a completely
empty store raises an alert. `check` shows the measured rate next to a rough formula for comparison.

**When it alerts.** When the stockpile will run out within the alert level. That level is deliberately *lower than your
upkeep buffer*: `/set_resource_policy` sets the buffer you top nations up to (default 5 days), and alerts fire at 40% of it
(2 days) so a nation you topped up yesterday isn't flagged today. Override with `warn_days`; cash has its own level,
`money_days` (default 1). A problem is announced once, again if a NEW one appears, as a reminder every 24 hours while
unfixed (`reminder_hours:0` = never), and forgotten when fixed. Applicants and Vacation Mode members are skipped.
The audit's "Power & Upkeep" check uses the same measured spending (2 days of real cash by default).

`/resource_alerts schema` asks the game's API which fields it offers for a nation and city, and lists any that look like
revenue / consumption data - use it to check whether the game has started publishing real daily consumption.

## Backups (`/export_settings` and `/import_settings`)

`/export_settings` makes a **complete** backup (a file only you can see). It includes everything, automatically:
all configuration (IA alerts, every alert, tiers, roles, UNSC, defaulters...), the **audit history**, members'
**linked API keys (still encrypted)**, **VM Guard** (settings, VM tracking, review requests and the roles taken from
members in VM so they can be restored), DM reminders, project/city alert memory, and Auto-Clean (channels + queue).
Nothing is picked from a fixed list, so features added later are included without changes.
Options: `include_history:False` (smaller file), `include_api_keys:False`. Very large histories are compressed
(`.json.gz`).

`/import_settings` restores it: run with `confirm:False` first to preview exactly what the file holds, then `confirm:True`.
- A safety copy of the current data is saved first in `data/backups/<serverId>/` (the last 10 are kept).
- Background jobs are paused during the restore so they can't write old data back.
- Audit history is **merged** (anything recorded since the backup is kept). The API keys are restored only if this
  bot has the same `ENCRYPTION_KEY` that encrypted them; otherwise your current keys are kept.
- Auto-Clean and project alerts reload immediately. Old-style backups (settings only) can still be restored.
- `@Bot !export_settings` is refused: a text channel can't keep a backup private.


## Alarms (`/alarm`)

Set a reminder with the reason, and the bot posts it (pinging a role and/or person if you choose) when it's due.

    /alarm set when:tomorrow 18:00 reason:Review IA recommendations ping_role:@Government
    /alarm set when:in 2h reason:Restock the war chest channel:#alerts repeat:weekly
    /alarm list        /alarm edit id:3 when:friday 9am        /alarm cancel id:3        /alarm timezone utc_offset:1

- **Times:** `in 2h`, `45m`, `1w 2d`, `tomorrow 18:00`, `friday 9am`, `2026-12-25 09:00`, `25 dec 6:30pm`. Clock times are read
  in the server timezone (`/alarm timezone`, administrators; UTC by default = the game's clock). Add `UTC` to force UTC for one alarm.
  A date with no time means 09:00. Alarms can be set up to 2 years ahead.
- **Repeat:** daily, weekly or monthly (monthly keeps the same day of the month).
- **Who:** mentors and above can set alarms and change their own; government and above can change anyone's.
- **Reliable:** saved across restarts. An alarm missed while the bot was down fires as soon as it's back, marked "Running late"
  (a repeating one then moves to its next future time). If the channel can't be used, the person who set it gets a DM; if that
  fails too it retries every 5 minutes, 4 times. Up to 200 alarms per server. Included in `/export_settings` backups.
- As a text command, type `@Bot !alarm set` for a form, or `@Bot !alarm set "tomorrow 18:00" "Review audits"` (quotes keep the words together).
