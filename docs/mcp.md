# Connect local agents to daybook (MCP)

English | [中文](mcp.zh.md)

The daybook companion can run an MCP server on your computer so that local agents such as Claude Code, Codex, Kimi Code CLI and WorkBuddy can connect. Once connected, you can ask an agent in one sentence to look up your schedule, create tasks and time blocks in batches, change due dates and statuses, move time blocks, log focus that already happened, and save notes. You can also let the agent take material from daybook, run a review or a plan with its own model, and hand the result back to daybook.

Some things agents cannot do: delete anything, change a task description, or change the text of an existing note. Every write first becomes a suggestion, and by default it takes effect only after you confirm it in the companion.

This guide is for two kinds of reader: users who installed the daybook plugin, and maintainers who want to try it from source.

## Before you turn it on

### Version requirements

- daybook 0.1.6 or later. 0.1.6 is the first public release and includes the MCP server.
- daybook 0.1.7 or later to confirm time blocks in the past, create or move routine blocks, and log standalone focus under a project. In 0.1.6 these requests are rejected or cannot be confirmed.
- daybook 0.1.9 or later to check a plan before writing it (`daybook_preview`), change the title or project of a routine block, and allow an overlap the user has agreed to (`allowOverlap`).
- After updating daybook, reconnect the agent or start a new session in it, so that it reads the current tool parameters.
- dsh version: 0.3.0-rc.1 or later (`engines.dsh` in `package.json`). daybook 0.1.6 and 0.1.7 only accept 0.3.x.
- The agent instructions below were checked against these versions: Claude Code 2.1.346, codex-cli 0.177.4, Kimi Code CLI 2.10.0, WorkBuddy 5.12.3. WorkBuddy and Kimi have never actually connected to daybook; only their documentation, installers and local configuration files were checked.

### Before upgrading: export first

If this is your first daybook installation, skip this section.

Version 0.1.9 upgrades the database to schema version 11 the first time it opens it (0.1.6 to 0.1.8 use version 10, source builds from before the public release an older one). The upgrade runs in a transaction; if it fails, it rolls back and the original file is untouched.

After the upgrade, older versions cannot open the database. The interface shows **The data file comes from a newer daybook and cannot be opened by this version**. An older version cannot import an export made by 0.1.9 either (**This export format version is not supported**). Nothing is backed up automatically before the upgrade.

So if you may want to go back to an older version, export once before you update, from **the current companion**:

1. Open the companion's Settings, find **Export all data** in the **Data** group, and click **Export all**.
2. Choose a location in the save dialog. On success you see **Exported to {path}**.

This export uses the old format, so both old and new builds can restore from it. For extra safety, first choose **Quit** from the menu bar menu, then copy the whole `~/.dsh/daybook/data/` directory (it holds `daybook.db` and its `-wal` and `-shm` files). To go back to an older build later, you can only use this export or the directory backup.

### Try it from source (maintainers)

The companion does not run straight from `lib/app` in the repository. When dsh loads the plugin, the Host installs the build output as a copy under `<dsh data directory>/daybook/app/`, and every way of starting the companion (dsh, `Daybook.app`, start at login) picks the newest copy from there. The Host does not restart a running companion for you; it only tells you a new version is ready. So switching builds takes two steps: restart dsh to install the new copy, then restart the companion to switch to it.

```bash
cd <this repository>
git switch main
pnpm install
pnpm build
```

1. Export your data first, as described in the previous section.
2. After the build finishes, restart dsh (the profile that has this repository's plugin, for example `daybook-dev`).
3. Restart the companion. You can do it in three places: **Restart app** on the daybook plugin page in dsh (greyed out when the update changed how the plugin and the companion talk to each other); **Restart daybook** in the companion's menu bar menu; or **Restart companion** under **About** in the companion's Settings. The plugin page shows **A new version is available. Restart the app to update.** and the companion's top bar shows **A new version is ready. Restart the companion to update.**
4. Open the companion's Settings. When you see the **External agents (MCP)** group, the switch is done.

Common pitfalls:

- Restarting dsh alone is not enough: the running companion is still the old build. Clicking **Restart app** alone is not enough either: without restarting dsh, the new copy was never installed.
- You do not need to choose **Quit** from the menu bar first. After Quit, dsh does not start the companion again by itself; you would have to click **Start app** on the daybook plugin page or open `Daybook.app`, which is one extra step.
- When the companion is already running, double-clicking `Daybook.app` only brings the window to the front. It does not switch builds.
- Going back to an older build without MCP: after you check out the older commit, build and restart dsh, the copy with MCP may still be selected if `app/` still holds an older copy installed earlier. Restart dsh once more, or first delete the new build's `<version>-<hash>` directory under `~/.dsh/daybook/app/` by hand. This point is inferred from reading the code and has not been tested.

### Try MCP without dsh

If you only want to try MCP and agent connections, you can skip dsh and run the companion with a temporary data directory:

```bash
pnpm build
node scripts/dev-app.mjs
```

- It runs `lib/app` directly, without an installed copy. The Electron runtime comes from the cache in `.smoke-runtime/`; if it is not there yet, run `pnpm smoke` once first.
- Without `--home`, it creates a temporary directory and prints `daybook home: <path>` in the terminal. Data, preferences (`prefs.json`) and the token file (`mcp-token`) all live in that directory, so your real data is untouched. The directory is not deleted on exit; use `--home <path>` next time to continue with it.
- It can run at the same time as your everyday companion, but the MCP ports collide: if both use 39217, the one that starts later shows that the port is in use. Change the port in the trial instance to something else, for example 39317.
- Do not point `--home` at `~/.dsh/daybook`. When your everyday companion is not running, it would start on your real data and upgrade the database.
- Reviews and plans are generated by the agent's own model, so that path can be tried this way. The generation path that uses dsh's built-in model needs a real dsh.

## Turn it on in the companion

Open the companion's Settings and find the **External agents (MCP)** group (between **Working rules** and **Data**). From top to bottom the controls are:

| Control | Default | Notes |
| --- | --- | --- |
| **Allow local agents to connect over MCP** | Off | Starts listening once on. Agents cannot connect while the companion is not running, so also turn on **Start at login** in **General**. |
| **Status** | **Off** | See the table below. |
| **Port** | 39217 | An integer from 1024 to 65535. It takes effect when you press Enter or click elsewhere. Listening restarts at once, and every configured agent needs the new port. |
| **Agent writes** | **Confirm first** | The other choice is **Apply directly**; see "Using it". Switching to **Apply directly** asks you to confirm. |
| **What agents can see** | **Titles and schedule** | The other choice is **Everything**. Switching to **Everything** asks you to confirm. |
| **Connect an agent** | Claude Code | Pick an agent from the drop-down. The command or configuration to paste is shown below it, with a **Show token** button beside it. |
| **Regenerate token** | | The button reads **Regenerate…**. The old token stops working at once. |

The **Status** line can show:

| Shown | Meaning |
| --- | --- |
| **Off** | The switch is off. |
| **Checking…** | Just turned on; no result yet. |
| **Listening on 127.0.0.1:39217** | Normal; agents can connect. |
| **The port is in use. Pick another port and regenerate the token.** | Another program holds this port. |
| **Could not start listening. Try another port.** | It could not start for some other reason. |

The two visibility levels differ like this:

- **Titles and schedule**: project names, task titles and statuses, due dates, estimates, the start and end of time blocks, and the start, end and name of focus sessions (the task title, or the name you gave a standalone session). Routine blocks show only **Routine** and their project, with no title. It does not include project intent, task descriptions, time block notes or any note text.
- **Everything**: adds project intent, task descriptions, time block notes, routine block titles and note text. The tools for listing notes, search, reviews and plans work only at this level.

How writes are applied and what agents can see are independent. At **Titles and schedule**, agents can still create tasks and write notes.

### The token

- It is generated the first time you turn the switch on and stored in `<dsh data directory>/daybook/mcp-token`, which is `~/.dsh/daybook/mcp-token` by default. The dsh data directory is `~/.dsh` unless the `DSH_HOME` environment variable is set; the daybook page on dsh's plugin page also shows the data directory.
- The file holds 64 hexadecimal characters (32 random bytes) followed by a newline, so it is 65 bytes. Its permissions are 0600, so only your own user can read it.
- The token survives restarts. If you turn the switch off and on again, the token and port stay the same, so agent configuration does not need to change.
- **Clear all data…** in the **Data** group of Settings does not delete it, and uninstalling the plugin does not either.
- While the switch is off, Settings shows no snippets and the **Show token** button is greyed out.

### Snippets

Once the switch is on, snippets appear under **Connect an agent**. Each block has a name (**Command**, **JSON** or **TOML**), a **Copy** button and a one-line usage note. The token in a snippet is shown as `••••••••` by default; click **Show token** to see it in plain text. **Copy** always copies the full token, shown or not.

If the clipboard cannot be written, you see **Could not write to the clipboard. Select the text and copy it by hand.** Click into the code block and select it by hand.

Two notes appear below the snippets: **The snippet contains the token. Don’t commit it to a dotfiles repository; if it leaks, regenerate the token.** and **Consider setting the tools that read note text to “ask every time” in the agent.** See "Security and privacy" for how to do the latter.

## Connect an agent

### Common details

- Address: `http://127.0.0.1:<port>/mcp/<agent>`, http only.
- The last segment `<agent>` must be one of `claude-code`, `codex`, `kimi`, `workbuddy` and `other`; anything else gets a 404. It is only a label, used in the companion to show which agent a suggestion came from, and plays no part in authentication. Use `other` for clients not listed.
- Authentication: the request header `Authorization: Bearer <TOKEN>`. A token in the URL query string is not accepted.
- Transport: the simplest form of Streamable HTTP. It accepts POST only, answers each request with one JSON response, and has no SSE and no session ID. The client must support remote MCP servers of type "Streamable HTTP" / http. Clients that support only local commands (stdio) or the old SSE style cannot connect.
- The server name is always `daybook`, and the permission rules below use that name.

The examples use the default port 39217; replace `<TOKEN>` with your token. The easiest way is to copy the snippet from Settings, which has the same content as below.

### Claude Code

Run this in a terminal (the **Command** block in Settings):

```bash
claude mcp add --scope user --transport http daybook http://127.0.0.1:39217/mcp/claude-code --header "Authorization: Bearer <TOKEN>"
```

- `--scope user` makes daybook available in all projects. Without it, the default is `local`, which works only in the current project.
- `--transport http` is required.

You can also add it with JSON (the **JSON** block in Settings):

```bash
claude mcp add-json daybook '{ "type": "http", "url": "http://127.0.0.1:39217/mcp/claude-code", "headers": { "Authorization": "Bearer <TOKEN>" } }' --scope user
```

To keep the token out of `~/.claude.json` in plain text, use add-json and write the header as `${DAYBOOK_MCP_TOKEN}`. Wrap the JSON in single quotes so it is written to the configuration as is:

```bash
claude mcp add-json daybook '{ "type": "http", "url": "http://127.0.0.1:39217/mcp/claude-code", "headers": { "Authorization": "Bearer ${DAYBOOK_MCP_TOKEN}" } }' --scope user
```

Then export that variable in the shell that starts `claude`. While the variable is unset, `claude mcp list` shows 401, with a warning below it: "Missing environment variables: DAYBOOK_MCP_TOKEN". Do not put `${...}` inside a double-quoted `--header "..."` argument: the shell expands it first and the plain-text token is written into the configuration.

After adding it, start a new Claude Code session and use `/mcp` to confirm daybook is connected. After the token or port changes, in a session that is already open you can choose Reconnect for daybook in `/mcp`; if that does not work, start a new session.

### Codex (CLI, IDE extension, desktop app)

All three share `~/.codex/config.toml`. Append the **TOML** block from Settings:

```toml
[mcp_servers.daybook]
url = "http://127.0.0.1:39217/mcp/codex"
http_headers = { "Authorization" = "Bearer <TOKEN>" }
```

Restart Codex after the change: in the desktop app click Restart in the MCP settings, in the IDE extension click Restart extension, and for the CLI start `codex` again.

To keep the token out of the configuration in plain text, add it with a command that reads the token from an environment variable:

```bash
codex mcp add daybook --url http://127.0.0.1:39217/mcp/codex --bearer-token-env-var DAYBOOK_MCP_TOKEN
```

It writes the line `bearer_token_env_var = "DAYBOOK_MCP_TOKEN"`. The desktop app, when started from the Dock, usually cannot see variables exported in your shell, so for the desktop app the `http_headers` plain-text form above is the safer choice. Putting `DAYBOOK_MCP_TOKEN=<TOKEN>` in `~/.codex/.env` also connected in a test on codex-cli 0.177.4, but the official documentation does not describe it and an upgrade may break it, so do not rely on it.

`codex mcp add` has no option for request headers; to use a fixed header you must edit the TOML by hand.

`codex mcp get daybook --json` prints the token in the headers in plain text (without `--json` it shows `Authorization=*****`). Mask it before pasting into an issue or a chat.

### Kimi Code CLI

Kimi Code CLI has no `kimi mcp` command. Write the **JSON** block from Settings into `~/.kimi-code/mcp.json`, or add it interactively with `/mcp-config` in a session:

```json
{ "mcpServers": { "daybook": { "url": "http://127.0.0.1:39217/mcp/kimi", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
```

- If the file already has other servers, add only the `"daybook": {...}` entry to the existing `mcpServers`.
- Do not write a `transport` field; an entry with `url` is treated as HTTP.
- Editing `mcp.json` affects only sessions created afterwards.
- To read the token from an environment variable, drop `headers` and write `"bearerTokenEnvVar": "DAYBOOK_MCP_TOKEN"` instead. The official documentation does not mention `${VAR}` expansion, and the migration notes bundled with the Kimi 2.10.0 installer say `mcp.json` does not expand it, so do not put the variable in `headers` the way you would for Claude Code.
- The older kimi-cli reads `~/.kimi/mcp.json`, with the same content.
- To keep the configuration somewhere else (for example so a trial does not touch `~/.kimi-code`), set the environment variable `KIMI_CODE_HOME=<directory>` before starting. The variable name comes from the installer and is not in the official documentation; in a test, `kimi doctor config` switched to the `config.toml` in that directory, but whether `mcp.json` is also read from there has not been verified by connecting.

### WorkBuddy

The WorkBuddy instructions come from the WorkBuddy and CodeBuddy documentation, third-party articles and the local 5.12.3 configuration file. **It has never actually connected to daybook.**

1. Open the MCP configuration. The entry point differs by version: the WorkBuddy MCP page found earlier says Plugins in the sidebar, then MCP Servers at the top right, then Configure MCP; a third-party article says Connectors, then Custom connectors, then Configure MCP. Both map to `~/.workbuddy/mcp.json`.
2. Paste the **JSON** block from Settings:

   ```json
   { "mcpServers": { "daybook": { "type": "http", "url": "http://127.0.0.1:39217/mcp/workbuddy", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
   ```

   The snippet includes `"type": "http"`: WorkBuddy is based on CodeBuddy, whose documentation lists `type` as optional and recommends writing it explicitly, and the HTTP entry that the local WorkBuddy wrote into its own `mcp.json` also has it.

3. After saving, check in the MCP server list that the daybook switch is on. The documentation says a green status light means connected and red means a problem with the configuration or address. If the interface asks you to confirm or trust the server, follow the prompt. If you still do not see daybook's tools, turn the switch off and on again, or start a new session or restart WorkBuddy.

### Other clients

For clients that read the `mcpServers` format and decide a server is remote from `url` (Cursor, CodeBuddy and so on), paste the JSON that Settings shows when you pick **Other**:

```json
{ "mcpServers": { "daybook": { "url": "http://127.0.0.1:39217/mcp/other", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
```

This has no `type`. In Claude Code's JSON configuration, an entry with only `url` and no `type` is treated as a local command and skipped with an error, so for Claude Code use the form in its own section. For VS Code, see below.

- Cursor: write it into `~/.cursor/mcp.json`. This has not been tested on Cursor.
- VS Code (Copilot): write it into the workspace's `.vscode/mcp.json`, or run "MCP: Open User Configuration" in the command palette to open the user-level `mcp.json`. The top-level key in both files must be `servers` (`mcpServers` is not recognized), and a remote server must have `"type": "http"`:

  ```json
  { "servers": { "daybook": { "type": "http", "url": "http://127.0.0.1:39217/mcp/other", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
  ```

  `~/.copilot/mcp-config.json` and the `.mcp.json` in the workspace root use a different "portable format" whose top-level key is `mcpServers`. The VS Code entry follows the official configuration reference and has not been tested.

- Clients you fill in by hand in a graphical interface: choose the type Streamable HTTP (or http), set the address to `http://127.0.0.1:39217/mcp/other`, the header name to `Authorization`, and the value to `Bearer <TOKEN>`.

### Check that it is connected

| Agent | How to check |
| --- | --- |
| Claude Code | In a terminal, `claude mcp list` or `claude mcp get daybook` shows `✔ Connected`; in a session, type `/mcp`. |
| Codex | Type `/mcp` in the input box of the CLI or the desktop app. `codex mcp list` and `codex mcp get daybook` show only the configuration and do not actually connect, so they are not a reliable check. |
| Kimi Code CLI | Type `/mcp` in a new session. `kimi doctor` does not check `mcp.json`. |
| WorkBuddy | The status light in the MCP server list; per the documentation, green means connected (not tested). |

To skip the agent and check the server itself, use curl (zsh or bash on macOS):

```bash
TOKEN=$(cat ~/.dsh/daybook/mcp-token)
URL=http://127.0.0.1:39217/mcp/other

# Handshake: should return HTTP 200, with serverInfo name daybook
curl -sS -i "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# List the tool names: should print 17 lines of daybook_...
curl -sS "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | python3 -c 'import sys,json; print("\n".join(t["name"] for t in json.load(sys.stdin)["result"]["tools"]))'

# Call a read-only tool: returns your project list
curl -sS "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"daybook_list_projects","arguments":{}}}'
```

If you set `DSH_HOME`, the token path becomes `$DSH_HOME/daybook/mcp-token`. For a trial instance run with `node scripts/dev-app.mjs`, the token is under the `daybook home: <path>` it printed, that is `<path>/mcp-token`. If you changed the port, change it in `URL` too. Use `127.0.0.1` in the address; the server listens on IPv4 only.

## Using it

### What to say

The agent first looks up project and task IDs by itself, then calls the write tools. All of these requests work with the current tools:

- "Under the 'Paper' project, create four tasks: organize references, write the introduction, draw figure 1, run the ablation experiments. Estimate 60 minutes each, due Wednesday, and schedule 'organize references' for tomorrow 9:00 to 10:00."
- "Change the due date of 'write the introduction' to next Friday 18:00 and the estimate to 120 minutes."
- "Mark 'organize references' as in progress and 'run the ablation experiments' as done."
- "Move my 'write the introduction' time block tomorrow afternoon back by one hour."
- "I was running experiments from 9:00 to 10:30 this morning. Log a focus session for it, linked to 'run the ablation experiments'."
- "I read papers for an hour last night without the timer. Log it as a standalone focus session named 'Read papers'."
- "I read papers from 20:00 to 21:00 yesterday. Log it under the 'Paper' project, without a task."
- "I had lunch from 12:00 to 13:00 and a haircut at 17:00 for half an hour today. Put both in the calendar as routine blocks."
- "Rename today's midday routine block to 'Lunch with colleagues'."
- "Save a note under the 'Paper' project: plan A is more stable than plan B; add two more seeds to check."
- "Review my work on the 'Paper' project from December 8 to 14." (needs **Everything**)
- "Make a plan for next week: I can work 9:00 to 12:00 and 14:00 to 17:00 Monday to Friday; schedule 'write the introduction', 'draw figure 1' and 'run the ablation experiments'." (needs **Everything**)

Things it cannot do: delete tasks, time blocks or notes; change a task description or the text of an existing note; end a focus session you are timing; log focus that has not happened yet.

### How writes show up in the companion

**Confirm first** (the default)

1. Every agent write becomes a suggestion on the **To confirm** page, and nothing has taken effect yet. The reply the agent gets also lets it tell you that you still need to confirm in daybook.
2. When the main window is open and you are not on **To confirm**, an unobtrusive notice appears at the bottom right, **{count} new suggestions to confirm**; click **View** to go to **To confirm**. When you are already on **To confirm**, **{count} new suggestions · Show** appears at the top of the list, and the new suggestions join the list only after you click it. The pending count in the menu bar changes too. No system notification is sent.
3. A card carries a source label such as **Via MCP · Claude Code · 2026-12-15 10:03**, and **Reason: ...** when the agent gave a reason. The new suggestion types are **Add focus time**, **Edit task**, **Change status** and **Adjust time block**.
4. Confirm, edit or reject them one by one or in a batch. To drop a whole batch, click **Reject all suggestions from this conversation**.

**Apply directly**

Agent writes are confirmed in the same call and take effect at once. These cases still stay on **To confirm** for you to decide:

- A new time block overlaps existing plans, or a moved one does (marked **Needs a decision**, with the buttons **Create anyway** or **Update anyway**). If you have already seen the overlap in the agent and agreed to it, the agent sends `allowOverlap` with the write and the item takes effect at once; the same goes for overlapping focus. Under **Confirm first** the parameter does nothing, and you still decide on **To confirm**.
- Logged focus overlaps focus that is already recorded (marked **Needs a decision**, with the button **Create anyway**).
- A time block crosses midnight.
- The task, project or time block it points to has been deleted or archived (marked **Target changed**). One exception: a routine block that is already on the calendar can still be moved after its project is archived, the same as dragging it yourself.
- A task that still has a running or paused focus session is marked done.
- A task that already has focus sessions or notes is moved to another project.
- The content is incomplete or invalid.

A new time block may lie in the past, so you can have an agent record what already happened. It takes effect like any other block; on **To confirm** the card notes that the time has passed, and you can confirm it as is.

In both modes, every change that took effect is recorded under **To confirm** → **Processed**: it names the agent, shows the previous value of each changed field, for example **Due time** → 18:00 (was: 17:00), and has jumps such as **Open task**. Focus that was logged after the fact carries the **Added by AI** mark. **Apply directly** has no one-click undo.

Each agent gets one conversation record a day in the companion, titled like **Conversation · Claude Code**, and that day's suggestions from it hang there. The conversation text itself stays with the agent; daybook does not copy it.

There is a daily limit on pending suggestions per agent. Once it is reached, the agent receives **This conversation has too many pending suggestions. Handle the existing ones first**; handle some and it can continue.

### Reviews and plans

Both need the visibility set to **Everything**. The flow is:

1. The agent calls `daybook_review_start` or `daybook_plan_start`. daybook assembles the material by scope, applies the exclusions you remembered earlier, and hands the material and the output format to the agent. At this point a review or plan that is being generated already appears in the companion.
2. The agent analyses it with its own model and hands the result back with `daybook_submit_result`. A result in the wrong format is sent back, and the agent can fix it and submit again.
3. The result is saved as a new draft version, and the **Model** field shows the agent, such as `External agent (Claude Code)` (written in the interface language at the time the result is submitted). On the **Reviews** page you read, edit and save the review, and its next steps become suggestions there; on the **Plan** page you tick the time blocks to confirm, and nothing is scheduled in the calendar before you confirm.

Compared with generation by dsh's built-in model, a few things differ:

- There is no preview before sending, and you cannot tick or exclude material before it is sent. All you control are the remembered exclusions and the visibility level.
- The model is the agent's, and the material goes to the model service behind the agent.
- After receiving the material, the agent must hand the result back within 30 minutes. After that this generation ends with **The model did not respond in time**.
- You can cancel a generation in progress in the companion.
- Only one agent-started generation can run at a time for each of reviews and plans, regardless of which agent.

A review covers at most 92 days. A plan covers one day, or 7 days from a given day.

## Tool reference

At **Titles and schedule** 12 tools are usable; at **Everything** all 17 are. When the level is too low, the tool still appears in the list, and calling it returns "This tool requires "What agents can see" to be set to "Everything" in daybook. Ask the user to change it in daybook Settings > External agents (MCP), then retry."

| Tool | Level | What it does | Notes |
| --- | --- | --- | --- |
| `daybook_list_projects` | Titles and schedule | List projects | Archived ones are left out by default. |
| `daybook_list_tasks` | Titles and schedule | List tasks (title, status, due date, estimate, overdue or not, planned and actual counts) | Can query today, the next 7 days or the inbox, and filter by project. Does not include task descriptions. |
| `daybook_get_task` | Titles and schedule | One task's details, planned time blocks and actual focus | At **Everything** it also returns the task description, time block notes and the note text under the task. |
| `daybook_get_schedule` | Titles and schedule | Plans, actual focus, tasks due and any running focus within a date range | At most 31 days. Time blocks and focus come with their project, blocks of a task with its current status (`taskStatus`), tasks due with their due time. |
| `daybook_preview` | Titles and schedule | Check a list before writing it | Only checks: nothing is written or kept, and nothing shows in the companion. Returns how daybook reads each item, overlaps with the calendar and with each other, items later than their due date, and missing titles or durations. Your own item numbers are kept. At most 50 items. |
| `daybook_list_entries` | Everything | List notes in the inbox, a project or a task | Includes text; 50 by default, at most 200. |
| `daybook_search` | Everything | Full-text search across notes, tasks and projects | 20 by default, at most 50. |
| `daybook_create_tasks` | Titles and schedule | Create tasks, optionally scheduling one time block for each new task | At most 50 at a time. The time block can be in the past. Takes `allowOverlap` when a time is given. |
| `daybook_update_tasks` | Titles and schedule | Change title, due date and time, estimate, project and archive | Cannot change descriptions. A task that already has focus sessions or notes cannot change project. Tasks in an archived project are read-only; an archived task can only be unarchived. |
| `daybook_set_task_status` | Titles and schedule | Change status: to do, in progress, done | Marking done does not end a focus session being timed. Archived tasks and tasks in an archived project are read-only. |
| `daybook_create_time_blocks` | Titles and schedule | Create time blocks: a task block for an existing task, or a routine block with its own title | Give either `taskId` or `title`. A routine block can take a project; without one it goes to the default project for routine blocks (**Life**), as in the companion. Past times are allowed. Cannot cross midnight; write the end as `T24:00` for the end of the day. Takes `allowOverlap`. Not for archived tasks, archived projects or their tasks. |
| `daybook_update_time_blocks` | Titles and schedule | Move a time block, change its length or notes, change the title and project of a routine block | Task and routine blocks can both be moved. A task block takes its title and project from the task, so change those with `daybook_update_tasks`. Recorded focus is not changed. Takes `allowOverlap`. |
| `daybook_add_focus_sessions` | Titles and schedule | Log focus that already happened | Can link to a task or take just a name; without a task it can be assigned to a project. At most 24 hours per item, and the end time cannot be later than now. Does not change task status. Takes `allowOverlap`. Not for archived tasks, archived projects or their tasks. |
| `daybook_create_entries` | Titles and schedule | Save notes | Saved to the inbox by default, or under a project or task. Cannot change existing notes. |
| `daybook_review_start` | Everything | Start a review and get the material and output format | By project or date range, at most 92 days. |
| `daybook_plan_start` | Everything | Start a plan and get the material and output format | You must give the available time slots and the tasks to schedule. |
| `daybook_submit_result` | Everything | Hand back the result of a review or plan | A result in the wrong format is sent back and can be resubmitted. |

All times are local times in the time zone daybook runs in. List results are capped at 200 items, and anything beyond is marked as truncated. Seven are read-only tools, marked `readOnlyHint` in MCP: the ones that list or get projects, tasks, the schedule and notes, search, and `daybook_preview`. The other ten all write something, and none of them deletes.

## Security and privacy

**Token and port**

- The server listens only on `127.0.0.1`, so other machines on your network cannot reach it.
- Every request must carry the token. Any request with an `Origin` header is refused, so a web page in a browser cannot reach it even if it guesses the port.
- The token is written into each agent's configuration file. Do not commit those files to a dotfiles repository or send them to others. If it leaks, regenerate the token.
- The port is fixed. While the companion is not running, another program on this computer can take the port first, and agents would send it the token. So when the status shows **The port is in use. Pick another port and regenerate the token.**, regenerate the token as well as changing the port, then update each agent's configuration. Pay extra attention on a computer shared by several people.
- The log `daybook/logs/companion.log` records only tool names, durations, result codes and counts, never the token, request content or returned content.

**Content goes to the model behind the agent**

What an agent reads over MCP enters the agent's context and is sent to the model service behind it (usually in the cloud). It also stays in the agent's own session history. Deleting or clearing data in daybook does not delete those copies. The default **Titles and schedule** level gives no note text; think about this before changing to **Everything**.

**The token cannot stop an agent running as the same user**

The token keeps out other users on this computer and web pages in browsers. An agent runs as the same user as you, so if it has shell or file access it can already read the database and `mcp-token` under `<dsh data directory>/daybook/` directly. The visibility setting limits only the MCP interface. In the agent, you should:

1. Forbid it from reading daybook's data directory.
2. Set the tools that can read text to ask every time: `daybook_get_task` (it carries text at **Everything**), `daybook_list_entries`, `daybook_search`, `daybook_review_start`, `daybook_plan_start`.
3. Also set the write tools to ask every time when you use **Apply directly**.

**A Claude Code permissions example**

Write it into `~/.claude/settings.json` (merge it into `permissions` if you already have one). The rule name is `mcp__daybook__<tool name>`, and the priority is deny over ask over allow:

```json
{
  "permissions": {
    "allow": [
      "mcp__daybook__daybook_list_projects",
      "mcp__daybook__daybook_list_tasks",
      "mcp__daybook__daybook_get_schedule",
      "mcp__daybook__daybook_preview"
    ],
    "ask": [
      "mcp__daybook__daybook_get_task",
      "mcp__daybook__daybook_list_entries",
      "mcp__daybook__daybook_search",
      "mcp__daybook__daybook_review_start",
      "mcp__daybook__daybook_plan_start",
      "mcp__daybook__daybook_submit_result",
      "mcp__daybook__daybook_create_tasks",
      "mcp__daybook__daybook_update_tasks",
      "mcp__daybook__daybook_set_task_status",
      "mcp__daybook__daybook_create_time_blocks",
      "mcp__daybook__daybook_update_time_blocks",
      "mcp__daybook__daybook_add_focus_sessions",
      "mcp__daybook__daybook_create_entries"
    ],
    "deny": [
      "Read(~/.dsh/daybook/**)"
    ]
  }
}
```

- If you use **Confirm first** and find the prompts too many, move the write tools from `ask` to `allow`; they still need your confirmation in the companion anyway.
- Do not write a wildcard like `mcp__daybook__*` in `ask`: it overrides `allow` and every tool becomes a prompt.
- `Read(~/.dsh/daybook/**)` makes the Read tool refuse; the official documentation says it is applied on a best-effort basis to Grep, Glob and `@` references, with no guarantee. It also cannot stop reads that go around it through Bash with `python`, `cat` and the like. For complete isolation, turn on Claude Code's sandbox. If your data directory is not `~/.dsh`, change the path.

**A Codex permissions example**

Add to the `[mcp_servers.daybook]` section of `~/.codex/config.toml`. This form parses on codex-cli 0.177.4; for the details of each value, go by the official Codex configuration reference:

```toml
[mcp_servers.daybook]
url = "http://127.0.0.1:39217/mcp/codex"
http_headers = { "Authorization" = "Bearer <TOKEN>" }
# Read-only tools do not ask; everything else does
default_tools_approval_mode = "writes"

# Read-only tools that can read text are set to ask individually
[mcp_servers.daybook.tools.daybook_get_task]
approval_mode = "prompt"

[mcp_servers.daybook.tools.daybook_list_entries]
approval_mode = "prompt"

[mcp_servers.daybook.tools.daybook_search]
approval_mode = "prompt"
```

To stop Codex from using a tool at all, add a list such as `disabled_tools = ["daybook_submit_result"]`.

Codex's configuration reference has a way to deny reads by path (`default_permissions` plus `[permissions.<name>.filesystem]`, with absolute paths and the value `"deny"`), but its effect on the daybook directory has not been tested, and it cannot be combined with `sandbox_mode`. Verify it yourself before relying on it.

**Kimi Code CLI**

Add rules in `~/.kimi-code/config.toml`. An MCP call that matches no rule asks by default, so you only need to allow the ones that do not read text:

```toml
[[permission.rules]]
decision = "allow"
pattern = "mcp__daybook__daybook_list_projects"

[[permission.rules]]
decision = "allow"
pattern = "mcp__daybook__daybook_list_tasks"

[[permission.rules]]
decision = "allow"
pattern = "mcp__daybook__daybook_get_schedule"

[[permission.rules]]
decision = "allow"
pattern = "mcp__daybook__daybook_preview"
```

When you start with `-y` (Ask When Needed mode) or `--auto` (Never Ask mode), the official description says MCP calls pass automatically, and write tools stop asking too. To keep asking in those modes, add rules with `decision = "ask"` (priority deny over ask over allow), for example:

```toml
[[permission.rules]]
decision = "ask"
pattern = "mcp__daybook__daybook_create_tasks"
```

The official documentation does not say whether a rule overrides these two modes; verify it yourself. No documented example of denying reads by directory was found for Kimi.

WorkBuddy's tool confirmation and permission settings are not documented anywhere I could find, so they are not covered here.

## Troubleshooting

| Symptom | Cause | What to do |
| --- | --- | --- |
| The agent cannot connect; curl reports `Failed to connect` | The switch is off; the companion is not running; the port is in use | Check **Status** in Settings. If the companion is not running, start it, and consider turning on **Start at login**. |
| **Status** shows **The port is in use. Pick another port and regenerate the token.** | Another program (or another daybook instance) holds the port | Change the port, regenerate the token, then update each agent's configuration. |
| **Status** shows **Could not start listening. Try another port.** | Some other listening error | Try another port. If that does not help, look for `mcp.listen-failed` in `daybook/logs/companion.log`. |
| Settings has no **External agents (MCP)** group | You are still running an older version | Update to 0.1.6 or later, restart dsh, then click **Restart app**. |
| No snippets, and **Show token** is greyed out | The switch is off | Turn the switch on first. |
| 401 `unauthorized`; Claude Code shows `Server rejected the configured Authorization header (HTTP 401)` | The token is missing, wrong or regenerated; with an environment variable, the variable is unset | Copy the snippet from Settings again and update the configuration. |
| 403 `forbidden` | The request went through port forwarding, an SSH tunnel, a reverse proxy or a container mapping, or the address used another host name, so the `Host` header is not `127.0.0.1:<port>` or `localhost:<port>`; or the request carried an `Origin` header (for example from a page in a browser) | Make the client connect directly to `http://127.0.0.1:<port>/mcp/<agent>`, bypassing any proxy for 127.0.0.1. The reason on `mcp.auth-failed` in the log, `host` or `origin`, tells you which. |
| 404 `not-found` | The address has no agent segment, has an extra trailing `/`, or the agent name is not one of the five | Write the address as in the snippet. |
| 405 or 415 in the log | A method other than POST was used, or a POST had no `Content-Type: application/json` | A client that sends a GET first and gets a 405 is normal; the MCP specification allows it, so ignore it if the tools list. If the tools do not list, the client most likely supports only local commands (stdio) or the old SSE style; switch to a form or a client that supports Streamable HTTP. |
| Nothing connects after a port change | Each agent's configuration still has the old port | Change the address in each one, or paste the snippet again. |
| A tool returns "This tool requires "What agents can see" to be set to "Everything"..." | Visibility is **Titles and schedule** | If you really need it, change it to **Everything** in Settings. |
| The agent says "created", but you cannot find it in the companion | Under **Confirm first**, a write is only a suggestion | Go to **To confirm** and confirm it. |
| Under **Apply directly**, some items did not take effect | Overlaps (without `allowOverlap`), crossing midnight, a changed target and other cases that need your decision | Handle them on **To confirm**. |
| **This conversation has too many pending suggestions. Handle the existing ones first** | This agent's pending suggestions for today reached the limit | Handle some, or click **Reject all suggestions from this conversation**. |
| A review or plan says one is already in progress | Only one generation of the same kind can run at a time | Have the agent submit its result first, or cancel that one in the companion. |
| **The model did not respond in time** when a review or plan is handed back | More than 30 minutes passed after the material was taken | Start again. |
| A tool returns **The data file cannot be opened** | The companion could not open the database | Look at the notice in the companion's main window and the log; if needed, restore from an export file in Settings. |
| Codex reports `Environment variable DAYBOOK_MCP_TOKEN for MCP server 'daybook' is empty` | The Codex process cannot see this environment variable (common with the desktop app) | Use the plain-text `http_headers` form instead (see the Codex section). |
| After going back to an older build, the companion shows **The data file comes from a newer daybook and cannot be opened by this version** | The database has been upgraded to a newer schema version | Go back to the new build, or restore from the export or directory backup made before the upgrade. |

The log is `<dsh data directory>/daybook/logs/companion.log`. MCP events start with `mcp.`: `mcp.listening`, `mcp.listen-failed`, `mcp.stopped`, `mcp.auth-failed` (with the reason `host`, `origin`, `no-token` or `bad-token`), and `mcp.call` (with the agent, tool name, duration and result code).

## Turning it off and revoking access

- **Pause access**: turn off **Allow local agents to connect over MCP**. Listening stops, existing connections drop, and the agents' later requests fail to connect. The token and port stay the same, so agent configuration does not need to change when you turn it on again.
- **Invalidate the token**: click **Regenerate token**, then **Regenerate**. The old token stops working at once, and every agent needs the new token. You can do this while the switch is off too; it writes a new token file.
- **Remove it from each agent**:

  ```bash
  # Claude Code
  claude mcp remove daybook --scope user

  # Codex (you can also delete the [mcp_servers.daybook] section from config.toml)
  codex mcp remove daybook
  ```

  Kimi Code CLI: delete it in `/mcp-config`, or delete the `daybook` entry from `~/.kimi-code/mcp.json`. In a session that is already open the tools remain, and calling them says they were removed; start a new session.

  WorkBuddy: delete the `daybook` entry in the MCP configuration, or turn it off. This has not been tested.

- **Updating Claude Code after the token changes**: first run `claude mcp remove daybook --scope user`, then run the new command from Settings. Running add again without removing first fails with "MCP server daybook already exists in user config", and the token is not replaced. For the other agents, edit the `Authorization` line in the configuration file.
- **Data**: daybook cannot delete the session history an agent keeps; clear it in each agent yourself. The agent's conversation record in daybook can be deleted, and the tasks, time blocks and notes it created are kept.
