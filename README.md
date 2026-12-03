# dsh-daybook

English | [中文](README.zh.md)

daybook is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin with a resident desktop companion. The companion is a calendar, task list and work log that runs on its own: plan your week, time your work and jot notes from any app with a global shortcut, even when dsh is closed or you are offline. When you want help thinking, start a coaching conversation in dsh, generate a review with sources or draft a plan. Only the material you select is sent to the model, and nothing the model suggests is written until you confirm it.

> Development version: v0.1.1. macOS is the supported platform. Windows and Linux are preview platforms.

## What it does

- **Calendar and tasks**: the Calendar opens in week view, with a switch for month view. Week view shows plans alongside recorded focus time and lets you drag to create and schedule a task in 15-minute increments. Projects have an intent, tasks can have a due date and an estimate, and busy blocks reserve time for meetings and other commitments. Moving a block never changes what you actually did.
- **Work sessions**: start, pause, resume and end a timer on a task. Ending a session never completes the task, and completing a task never invents a session. A session left open across a long gap or a restart is checked with you instead of being guessed.
- **Quick capture**: a global shortcut opens a small window above any app. The note goes to the running session, the page you are on or the inbox, and the window shows where before you save. Saving never waits for dsh or the model.
- **Search**: full-text search over notes, tasks and projects, Chinese and English.
- **Coaching in dsh**: from a task or project page, choose **Chat with the coach**. You see the exact material that will be sent, can exclude items, and see when the budget would be exceeded. dsh opens a conversation with the `daybook-coach` skill; its tools can read only the scope you attached. Suggested tasks, time blocks and notes come back to the **To confirm** page.
- **Reviews**: generate a review of a project or a date range with the model configured in dsh. Each fact cites the notes it came from, and citations to material that was not sent are flagged. Edit items, keep versions, export Markdown, and turn next steps into suggestions to confirm.
- **Plans**: give the windows you have for a day or the next seven days and pick tasks; the model drafts time blocks. Every block is checked against your current calendar (overlaps, past times, windows, due dates) before you confirm the ones you want.
- **Your data**: export everything to one file, restore it (a backup is made first), or clear all data.

## What it will not do

- Write a task, time block or note that you did not confirm. The model only produces suggestions.
- Send material you did not select. A dsh session without an attached scope sees titles only.
- Sync to a cloud, require an account, or share data with anyone. Data stays on this computer.
- Watch your screen, clipboard, keyboard or other apps, or record dsh events on its own.

## Requirements

- DeepSeek Harness 0.2.2-rc.1 or a later 0.2.x release (desktop app or `dsh web`). Coaching, reviews and plans use the model configured in dsh; everything else works without it.
- macOS 13 or later (Apple silicon or Intel). Windows 10/11 and Linux are previews.
- Network access on first start: the companion runs on Electron 44.10.2 (about 120 MB), which the plugin downloads once into the dsh data directory and verifies against SHA-256 checksums shipped with the plugin. The download tries a mirror in mainland China first and falls back to GitHub; you can choose the source on the plugin page.

## Install from a local checkout

```bash
pnpm install
pnpm build
npx @deepseek-ai/dsh plugin --profile <your profile> add /absolute/path/to/dsh-todo
```

Restart dsh after installing or updating the plugin. On the first start, open dsh's Plugins page, choose daybook and watch the runtime download. When it finishes, the companion starts, its icon appears in the menu bar and the main window asks whether to start daybook at login.

After that the companion keeps running when dsh exits. To start it without dsh, open `Daybook.app` in the dsh data directory (`~/.dsh/daybook/Daybook.app` by default), or allow it to start at login.

## Using it

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Quick capture | ⌃⌥N (configurable) | Ctrl+Alt+N (configurable) |
| Main window | ⌃⌥M (configurable) | Ctrl+Alt+M (configurable) |
| In quick capture: save | ⌘↩ | Ctrl+Enter |
| In quick capture: change where the note goes | ⌘K | Ctrl+K |
| In quick capture: hide | Esc | Esc |

On macOS, each global shortcut shows its window above the current app in the current Space. Press the same shortcut again to hide the window.

The main window has Calendar, Projects, Inbox, Reviews, Plan, To confirm and Settings, with a search box in the top bar. The companion's Settings hold the shortcuts, start at login, quick-capture options, the first day of the week, language and theme, which dsh profile AI requests go to, and export, restore and clear. The daybook page in dsh's Plugins page shows the connection, the runtime, the material budget (24,000 estimated tokens by default) and the data folder.

The menu bar menu shows the running session (pause, resume or end it) and the number of suggestions waiting on To confirm, and has Quick capture, Open main window, Open dsh, Settings, Restart and Quit.

## Where data lives

Everything is under the dsh data directory (`~/.dsh` unless `DSH_HOME` is set), in `daybook/`:

| What | Where |
| --- | --- |
| Projects, tasks, calendar, sessions, notes, conversations, reviews, plans | `daybook/data/daybook.db` (SQLite) |
| Companion settings | `daybook/prefs.json` |
| Unsaved quick-capture draft | `daybook/drafts/` |
| Backups made before a restore | `daybook/backups/` |
| Electron runtime | `daybook/runtime/` |
| Installed companion copies | `daybook/app/` |
| Logs (counts and error codes, no note text) | `daybook/logs/` |
| Launcher | `daybook/Daybook.app` (`daybook.cmd` on Windows, `daybook.sh` on Linux) |

The daybook directory is readable only by your user. Exports go wherever you choose in the save dialog.

## Uninstall

```bash
npx @deepseek-ai/dsh plugin --profile <your profile> remove dsh-daybook
```

Removing the plugin keeps your data. Quit the companion from its menu bar icon first. To reclaim disk space, delete the runtime from the daybook plugin page before removing the plugin, or delete `daybook/runtime/` afterwards. To remove your data as well, use **Clear all data** in the companion's Settings, or delete the `daybook/` directory.

## Development

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test        # unit tests
pnpm smoke       # builds, downloads Electron, starts the companion and walks path A
node scripts/dev-app.mjs --home /tmp/daybook-try   # start the companion without dsh
node scripts/e2e-local.mjs                         # end to end with a real dsh in a temporary DSH_HOME
node scripts/linux-docker.mjs                      # the same checks in a Linux container
```

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for code and assets adapted from other projects.

## License

MIT
