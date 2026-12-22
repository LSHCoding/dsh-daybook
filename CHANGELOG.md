# Changelog

## 0.1.7 — Unreleased

- **3-day view**: the calendar can show today and the next two days, next to the week and month views (⌘3 on macOS, Ctrl+3 on Windows and Linux).
- **Readable blocks**: text in task and focus blocks scales with the size of the block, with the start time after the title. Titles are cut off only when they do not fit at the smallest size, and short blocks that used to show only a color now show their title.
- **To-do menu**: right-click a task in the to-do list beside the calendar to start focusing, edit, mark as done, schedule, change the due date, move, archive or delete it.
- The current time is shown at the left end of the time line instead of in the hour column.

## 0.1.6 — 2026-12-21

First public release on GitHub and npm, for DeepSeek Harness 0.3.0-rc.1 and later 0.3.x releases. macOS is supported; Windows and Linux are previews. Earlier version numbers were development builds and were never published.

What is included:

- **Calendar and tasks**: week and month views, drag to create and move time blocks, routine blocks for everyday commitments, projects with folders, colors and Markdown notes, and tasks with due dates, due times and estimates.
- **Focus**: time work on a task, a saved focus item or nothing in particular, log sessions afterwards, and assign standalone sessions to a project.
- **Quick capture**: a global shortcut opens a small Markdown editor above any app, with live formatting, colored `#tags` and Chinese input method support.
- **Search, export, restore and clear** for everything stored on this computer.
- **Coaching, reviews and plans** with the model configured in dsh. You choose the material that is sent, reviews cite their sources, and suggested tasks, time blocks and notes take effect only after you confirm them.
- **MCP server for local agents** such as Claude Code and Codex. It is off by default, listens on `127.0.0.1` only and puts writes on **To confirm** unless you choose otherwise.

If you ran a development build:

- The database is upgraded to schema version 10 the first time 0.1.6 opens it, and older builds cannot open it afterwards. Export your data before switching.
- 188 issues found in a full review of the development build are addressed, including a crash in the task detail menu, undoing a move reverting later edits, and unsaved text lost on quit. One is only partly fixed: when a companion instance hangs, the next start takes about 30 seconds to recover.
- Agents connected over MCP can no longer change tasks in archived projects, and logged focus sessions are limited to 24 hours and cannot be in the future.
