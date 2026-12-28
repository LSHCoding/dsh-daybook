# dsh-daybook

English | [中文](docs/README.zh.md)

daybook is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin with a resident desktop companion. The companion is a calendar, task list and work log that runs on its own: plan your week, time your work and jot notes from any app with a global shortcut, even when dsh is closed or you are offline. With dsh connected, one sentence on the Today page records what you did or plans what comes next: the agent shows a preview, and it is written only after you have checked, changed and confirmed it. You can also generate a review with sources or draft a plan.

![daybook week view: planned blocks next to the focus time actually recorded, with the to-do list on the right and a running timer](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/calendar.en.png)

> [daybook v0.1.9](https://github.com/LSHCoding/dsh-daybook/releases/tag/v0.1.9) supports DeepSeek Harness 0.3.0-rc.1 and later, and is tested up to 0.4.0-rc.1. macOS is supported. Windows and Linux are previews pending manual verification.

## A quick look

All screenshots use made-up data.

**Say it, check it, write it.** Say what you did or what comes next. The agent lists what it would write and draws it on the calendar as dashed blocks. Nothing is written until you confirm.

![Today page: a sentence turned into a preview of three items, shown as a list on the left and as dashed blocks on the schedule on the right](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/today.en.png)

**Say it without leaving what you are doing.** Press the global shortcut and write a line in the small window: hand it to the agent to arrange, or just keep it as a note.

![Quick note window: a sentence about the task being timed, with buttons to keep it as a note or hand it to the agent](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/quick-note.en.png)

| See where a project stands | Look back on a month |
| --- | --- |
| [![Project page with a timeline: planned work above the current time, notes, focus and completed tasks below](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/timeline.en.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/timeline.en.png) | [![Focus page in dark mode: last 7 days, a month of colored squares and the focus history](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/focus.en.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/focus.en.png) |
| Plans are above the blue line, what you did is below it. | One square per day. Pick a day to see its focus sessions, tasks and notes. |
| **Decide what an agent may change** | **Review with sources** |
| [![To confirm page with six suggestions from an agent, each with Reject and Confirm buttons](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/to-confirm.en.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/to-confirm.en.png) | [![Project review with numbered citations after each fact](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/review.en.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/review.en.png) |
| By default, suggestions from Codex, Claude Code and other local agents wait here until you confirm them. | Numbers after each fact lead to the note or focus session it came from. |

## What it does

- **Today**: the first page in the sidebar, where a new installation starts; after that the main window reopens the page you left. The day's record, the input box and tasks without a time are on the left, the schedule is on the right. Say what you did or what you want to do, and the built-in agent turns it into a preview, using a model configured in dsh. Under the input box you can choose another model and its reasoning effort. The list and the dashed blocks on the calendar are the same preview, and you can edit either. Nothing is written until you choose **Save** or answer "OK"; afterwards you can undo all of it or one item, with a warning first if you have edited it since. The agent asks when it is unsure, and you can also just ask it something. It remembers what was said during the day and starts afresh the next day; the button at the left end of the input box starts a new conversation at once. When dsh is not running, what you write is kept as a note.
- **Working rules**: how the agent decides and lays out previews is written in a folder of Markdown files that is read again for every message. A starting version is included. Edit it, or point daybook at your own folder and share it with other agents. The full text of every `.md` file in that folder and its subfolders, up to 64 KB in total, is sent to the model with what you say.
- **Calendar and tasks**: the Calendar opens in week view, with a switch for a 3-day view (today and the next two days) and month view. For a single day, page through dates on Today. The week and 3-day views show plans alongside recorded focus time and let you drag to create and schedule a task in 15-minute increments. Right-click a task in the to-do list beside them to start focusing on it, edit it, schedule it, change its due date, archive it or delete it. Projects have an intent, folders, Markdown notes and a timeline, with what is planned above the current time and what has happened below; tasks can have a due date and time and an estimate; and routine blocks reserve time for meetings, meals and other commitments. Moving a block never changes what you actually did.
- **Focus sessions**: start, pause, resume and end a timer on a task, or focus without one and assign it to a project later. Log a focus session afterwards if you forgot the timer. Ending a focus session never completes the task, and completing a task never invents one. A focus session left open across a long gap or a restart is checked with you instead of being guessed. The Focus page has a month view of focus time, completed tasks and notes; pick a day to see what you did.
- **Quick capture** (**Quick note** in the interface): a global shortcut opens a small window above any app. It has the same input box as Today: ⌘↩ hands the text to the agent, ⌥⌘↩ keeps your words as a note. When you are writing about the task you are timing or something you pointed at, the box shows a label for it that you can remove; without a label the note goes to the inbox. Keeping a note never waits for dsh or the model. Notes support Markdown, with colored `#tags`.
- **Search**: full-text search over notes, tasks and projects, Chinese and English.
- **Talk something over**: on a task or project page, choose **Talk it over** to go to Today with that task or project attached. Ask what to do first, spread the work over the week or change a due date. Earlier conversations with the coach can still be read.
- **Reviews**: generate a review of a project or a date range with a model configured in dsh. Choose the model and reasoning effort next to **Will send to**; this choice is kept apart from the one for talking. Each fact cites the material it came from, and citations to material that was not sent are flagged. Edit items, keep versions, export Markdown, and turn next steps into suggestions to confirm.
- **Plans**: give the windows you have for a day or the next seven days and pick tasks; the model drafts time blocks. Every block is checked against your current calendar (overlaps, past times, windows, due dates) before you confirm the ones you want.
- **Your data**: export everything to one file, restore it (a backup is made first), or clear all data.
- **Local agents over MCP**: once turned on in Settings, local agents such as Claude Code, Codex, Kimi Code CLI and WorkBuddy can read your schedule, create tasks, time blocks and routine blocks in batches (past times included), change due dates and status, log focus after the fact, save notes, and fetch material to run a review or plan with their own model, storing the result back in daybook. By default their writes wait on **To confirm**; see "Connect local agents" below.

## What it will not do

- Write a task, time block or note that you did not confirm. The model only produces previews and suggestions. Saying "change item 1 to …, the rest is fine" counts as confirming, so the change is made and written; if the agent added something you did not ask for, you see it first. The one exception is when you switch external agents' writes to **Apply directly** in Settings.
- Change what the model can see behind your back. By default the built-in agent can see everything: each message carries your projects, the schedule from yesterday to 7 days ahead and unfinished tasks, and the agent looks up the rest (task descriptions, note text, reviews and plans) when it needs it. All of this goes to the model you chose, or to the dsh default if you have not chosen one. If the chosen model is no longer usable, you are asked to choose again; daybook never switches to another provider by itself. Under **Working rules** in Settings you can limit it to titles and schedule; the rule files themselves are always sent, so do not choose a folder of private notes. Reviews and plans send only the material you select. A dsh session that was not started from daybook sees titles only.
- Sync to a cloud, require an account, or share data with anyone. Data stays on this computer.
- Watch your screen, clipboard, keyboard or other apps, or record dsh events on its own.

## Requirements

- DeepSeek Harness 0.3.0-rc.1 or later (desktop app or `dsh web`). This version is tested with 0.3.0-rc.1, 0.3.0-rc.5 and 0.4.0-rc.1; newer releases are not blocked, see [Newer DeepSeek Harness versions](#newer-deepseek-harness-versions). The agent on Today, reviews and plans use the model configured in dsh; everything else works without it.
- macOS 13 or later (Apple silicon or Intel). Windows 10/11 and Linux are previews; on Linux the `unzip` command must be installed.
- Network access on first start: the companion runs on Electron 44.10.2 (about 120 MB), which the plugin downloads once into the dsh data directory and verifies against SHA-256 checksums shipped with the plugin. The download tries a mirror in mainland China first and falls back to GitHub; you can choose the source on the plugin page.

## Install

Install daybook from the Plugins page in DeepSeek Harness Desktop.

1. Open **Plugins** and select **Add plugin**.
2. Enter `dsh-daybook@0.1.9` in the package input. Plain `dsh-daybook` also works, but for about a day after a release it can still install the previous version.
3. Select **Install**, then **Enable now**. Restart dsh if prompted.
4. Open the daybook plugin page to watch the runtime download. When it finishes, the companion starts, its icon appears in the menu bar and the main window asks whether to start daybook at login.

For a CLI installation of dsh, use the profile you normally run, then restart that dsh instance.

```bash
npx @deepseek-ai/dsh plugin --profile <your profile> add dsh-daybook@0.1.9
```

### Install a release tarball

Download `dsh-daybook-0.1.9.tgz` and `SHA256SUMS` from the [v0.1.9 release](https://github.com/LSHCoding/dsh-daybook/releases/tag/v0.1.9). On macOS, run `shasum -a 256 -c SHA256SUMS` in the download folder. Once the checksum matches, enter the tarball's absolute path in dsh's **Add plugin** dialog. CLI users can pass the same path to the command above.

### Update

Use the plugin page's update action when dsh offers it. dsh does not restart a companion that is already running, so after updating, restart dsh and then choose **Restart daybook** from the companion's menu bar menu (the tray menu on Windows and Linux). **Restart app** on the daybook plugin page does the same, but it is greyed out when the update changed how the plugin and the companion talk to each other. Your data is kept. If the database format changed, older versions can no longer open it, so use **Export all data** in the companion's Settings before updating if you may want to go back.

To go back to 0.1.8 or earlier after 0.1.9 has run: quit daybook, delete the folders starting with `0.1.9-` in `daybook/app/` under the dsh data directory, install the older version of the plugin and restart dsh. Then restore the export you made before updating in the companion's Settings. Without deleting those folders, the newer companion keeps starting.

### Newer DeepSeek Harness versions

daybook does not set an upper limit on the dsh version, so a dsh update no longer turns the whole plugin off. Each part that relies on dsh (the plugin page, the agent on Today, reviews and plans) connects on its own. If a later dsh changes something daybook uses, that part may stop working until daybook is updated, while the calendar, tasks, focus timer and quick capture run in the companion app and do not depend on dsh.

The versions listed under [Requirements](#requirements) are the ones that have been tested.

Versions 0.1.6 and 0.1.7 only accept dsh 0.3.x. If the plugin page says the plugin is incompatible with your dsh version, update daybook to 0.1.8 or later. Your data is kept.

### Start without dsh

Once installed, the companion keeps running when dsh exits. To start it without dsh, open `Daybook.app` in the dsh data directory (`~/.dsh/daybook/Daybook.app` by default), or allow it to start at login.

## Using it

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Quick capture | ⌃⌥N (configurable) | Ctrl+Alt+N (configurable) |
| Main window | ⌃⌥M (configurable) | Ctrl+Alt+M (configurable) |
| Write on Today; press again on Today to hide the window (macOS) | ⌃⌥O (configurable) | Ctrl+Alt+O (configurable) |
| Input box (the same on Today, in quick capture and in the floating box): hand it to the agent; with an empty box and a preview, write the preview | ⌘↩ | Ctrl+Enter |
| Input box: keep it as a note only | ⌥⌘↩ | Ctrl+Alt+Enter |
| Input box: new line | ↩ | Enter |
| In the main window: say something (floats at the bottom of other pages) | ⌘J | Ctrl+J |
| In the main window: go to Today | ⌘0 | Ctrl+0 |
| In the main window: back to the current week or month in the Calendar; Today from other pages | ⌘T | Ctrl+T |
| In quick capture: point at something | ⌘K | Ctrl+K |
| In quick capture: hide | Esc | Esc |

On macOS, each of the three global shortcuts shows its window above the current app in the current Space. Press the same shortcut again to hide the window. The Today shortcut hides it only when the window is in front, showing Today, and was brought there by this shortcut; otherwise it puts the cursor in the input box.

The sidebar of the main window has a search box and Today, Calendar, Focus, Projects, Inbox, Reviews, Plan, To confirm and Settings. The companion's Settings hold the shortcuts, start at login, quick-capture options, the first day of the week, language and theme, which dsh profile AI requests go to, the working rules folder and what the built-in agent can see, and export, restore and clear. The daybook page in dsh's Plugins page shows the connection, the runtime, the material budget (24,000 estimated tokens by default) and the data folder.

The menu bar menu shows the running focus session (pause, resume or end it) and the number of suggestions waiting on To confirm, and has Quick note, Open main window, Open dsh, Settings, Restart daybook and Quit.

## Connect local agents (MCP)

The companion can run an MCP server on this computer (Streamable HTTP, listening on `127.0.0.1` only). It is off by default. In Settings, under **External agents (MCP)**:

1. Turn on **Allow local agents to connect over MCP**. The default port is 39217.
2. Under **Connect an agent**, pick an agent and copy the command or configuration shown (a `claude mcp add` command for Claude Code, a block for `~/.codex/config.toml` for Codex, and an `mcpServers` JSON for Kimi Code CLI, WorkBuddy and other clients). The snippet contains the token: keep it out of dotfiles repositories, and choose **Regenerate token** if it leaks.
3. Agents can connect only while the companion is running, so turning on start at login helps.

Step-by-step setup for each agent, permission examples and troubleshooting are in [docs/mcp.md](docs/mcp.md).

There are 17 tools: list projects and tasks, get a task, get the schedule (plans and recorded focus kept apart), list notes, search; check a plan before writing it (overlaps, later than due, missing durations; nothing is written); create tasks in batches (optionally scheduled), update tasks (title, due date and time, estimate, project, archive), set task status, create time blocks, move time blocks, change the title and project of routine blocks, log focus after the fact, save notes; and fetch material for, and submit the result of, a review or a plan. Agents cannot delete anything, and cannot change task descriptions or note text.

- **Agent writes**: with **Confirm first** (the default), every write becomes a suggestion on **To confirm** and takes effect only when you confirm it. With **Apply directly**, writes take effect at once; items that need your decision, such as a block overlapping your calendar, still wait on **To confirm**, unless you have already agreed to the overlap in the agent and it says so with the write. Either way, **To confirm → Processed** shows what each agent did, which agent did it, and the previous values of changed fields.
- **What agents can see**: **Titles and schedule** (the default) gives project names, task titles and status, due dates, the start and end of time blocks, and the start, end and name of focus sessions. **Everything** adds task descriptions and note text; listing notes, search, reviews and plans are available only at this level.
- **Reviews and plans**: the agent receives the material and the output format, analyses it with its own model, and submits the result to daybook, where it goes through the same parsing and citation checks and is saved as a new version. Next steps and confirming the plan stay with you in the companion.

Keep in mind:

- What an agent reads over MCP goes to the model service behind it (usually in the cloud) and stays in the agent's own session history. Deleting or clearing data in daybook does not remove those copies.
- The token keeps out other users on this computer and web pages. An agent running as your user with shell or file access can read the `daybook/` folder directly, so the visibility setting limits the MCP interface, not the machine. Consider denying agents access to the daybook data folder, and setting the tools that read text (`daybook_search`, `daybook_list_entries`, `daybook_get_task`, `daybook_review_start`, `daybook_plan_start`) to ask every time.
- The port is fixed. While the companion is not running, another program on this computer could take the port and receive the token from your agents. On a shared computer, watch for the "port in use" notice in Settings, then change the port and regenerate the token.

## Where data lives

Everything is under the dsh data directory (`~/.dsh` unless `DSH_HOME` is set). Apart from dsh's own copy of your conversations, it is all in `daybook/`:

| What | Where |
| --- | --- |
| Projects, tasks, calendar, focus sessions, notes, what you talked over with the agent, conversation records, reviews, plans | `daybook/data/daybook.db` (SQLite) |
| dsh's copy of conversations with the agent, including the schedule, tasks and notes that were sent along | `sessions/` (managed by dsh) |
| Working rules (the default folder; your own folder stays where it is) | `daybook/rules/` |
| Companion settings | `daybook/prefs.json` |
| MCP token (created when MCP is first turned on) | `daybook/mcp-token` |
| Unsaved quick-capture draft | `daybook/drafts/` |
| Backups made before a restore | `daybook/backups/` |
| Electron runtime | `daybook/runtime/` |
| Installed companion copies | `daybook/app/` |
| Logs (counts and error codes, no note text) | `daybook/logs/` |
| Launcher | `daybook/Daybook.app` (`daybook.cmd` on Windows, `daybook.sh` on Linux) |

The daybook directory is readable only by your user. Exports go wherever you choose in the save dialog.

## Uninstall

In dsh, open **Plugins**, select daybook and choose **Uninstall**. For a CLI installation, use the same profile as during installation.

```bash
npx @deepseek-ai/dsh plugin --profile <your profile> remove dsh-daybook
```

Removing the plugin keeps your data. Quit the companion from its menu bar icon first. To reclaim disk space, delete the runtime from the daybook plugin page before removing the plugin, or delete `daybook/runtime/` afterwards. To remove your data as well, use **Clear all data** in the companion's Settings, or delete the `daybook/` directory. Neither removes the conversations kept by dsh; delete those in dsh.

## Development

Use Node.js ^24.22.3 or >=26.13.1 (the same range as DeepSeek Harness) and the pnpm version declared in `package.json`.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test        # unit tests
pnpm smoke       # builds, downloads Electron, starts the companion and walks path A
node scripts/dev-app.mjs --home /tmp/daybook-try   # start the companion without dsh
node scripts/e2e-local.mjs                         # end to end with a real dsh in a temporary DSH_HOME
node scripts/linux-docker.mjs                      # the same checks in a Linux container
```

To try a local checkout, run `pnpm build`, then enter the checkout's absolute path in dsh's **Add plugin** dialog. For development, use a dedicated dsh profile such as `daybook-dev`. After rebuilding, restart that dsh instance and then the companion.

`pnpm pack` runs the build and produces `dsh-daybook-0.1.9.tgz`. The following command installs the package into an isolated temporary dsh profile and runs the end-to-end checks against it, with a stand-in for the model. It uses the latest dsh; add `--dsh 0.3.0-rc.1` to check the oldest supported release as well.

```bash
node scripts/e2e-local.mjs --package /absolute/path/to/dsh-daybook-0.1.9.tgz
```

The product documents in [docs/product/](docs/product/README.md) (Chinese) explain what daybook is for and what it deliberately leaves out.

## License

daybook is released under the [MIT license](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for adapted code and bundled libraries.
