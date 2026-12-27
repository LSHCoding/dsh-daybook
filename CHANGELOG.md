# Changelog

## 0.1.9 — 2026-12-27

- **Today**: a new page, first in the sidebar. New installations open on it; after an update, the main window reopens the page you left. Say what you did or what you want to do, and an agent that uses the model configured in dsh turns it into a preview, shown as a list and as dashed blocks on the calendar. Correct it by talking or by editing it. Nothing is written until you confirm, and what was written can be undone as a whole or item by item, with a warning first if you have edited it since. A day is one conversation: the agent remembers what was said since the morning, and a button in the input box starts a new one.
- **Working rules**: how the agent decides and lays out previews is written in a folder of Markdown files. daybook creates a starting version in `daybook/rules/`; edit it, or choose your own folder in Settings. The same place sets what the built-in agent can see. The default is everything, including task descriptions and note text. The rule files themselves are always sent to the model. The first time you talk to the agent, daybook explains what is sent, even if you accepted the earlier notice for reviews and plans.
- **Choose the model and reasoning effort**: a button under the input box, and one next to **Will send to** on reviews and plans, lists every model already set up in dsh, such as DeepSeek and Kimi. Talking and generating reviews or plans remember separate choices, and dsh's own default does not change. Until you choose, everything uses the dsh default as before. If the model you chose is no longer usable in dsh, daybook asks you to choose again instead of switching to another provider.
- **Quick capture has the same input box, and ⌘↩ (Ctrl+Enter) has a new meaning**: it now hands the text to the agent. Use ⌥⌘↩ (Ctrl+Alt+Enter) to keep your words as a note, which is what ⌘↩ used to do. When dsh is not running, the text is still kept as a note.
- **A third global shortcut**, ⌃⌥O (Ctrl+Alt+O), opens Today with the cursor in the input box. On macOS, pressing it again while Today is in front hides the window. If it is the same as one of your other shortcuts, it starts out empty. In the main window, ⌘J starts a line from any page and ⌘0 goes to Today.
- **Talk it over** on task and project pages replaces **Chat with the coach**, which opened a conversation in dsh. Earlier conversations can still be read.
- **MCP**: a new read-only tool, `daybook_preview`, checks a plan before an agent writes it (17 tools in total). Agents can change the title and project of routine blocks, pass `allowOverlap` when you have agreed to an overlap, and see the status of a block's task in `daybook_get_schedule`.

Upgrading:

- **Export your data first if you may want to go back.** The database is upgraded to schema version 11 the first time 0.1.9 opens it. Older versions cannot open it afterwards, or import an export made by 0.1.9. Going back takes a few more steps, listed under [Update](README.md#update) in the README.
- Restart dsh, then choose **Restart daybook** from the companion's menu bar menu (the tray menu on Windows and Linux). **Restart app** on the plugin page is greyed out this time, because the new plugin cannot talk to the older companion that is still running. Agents connected over MCP need to reconnect or start a new session to see the new tools and parameters.

## 0.1.8 — 2026-12-27

- **Works with DeepSeek Harness 0.4**: 0.1.6 and 0.1.7 only accepted dsh 0.3.x, so dsh 0.4 refused to load them. This version runs on 0.3.0-rc.1 and later and no longer sets an upper limit, so a dsh update does not turn the whole plugin off. If a later dsh changes something daybook uses, only that part is affected.
- **Coaching conversations are titled on this computer.** From 0.4, dsh asks a DeepSeek model to title untitled conversations when one is set up, whichever model the conversation uses. For a short first message, that request included your question and the attached material. daybook now sets the title from your question before sending.
- Coaching works when the default mode in dsh is **Chat**. Since dsh 0.3.0-rc.3 that mode hides the daybook tools, so these conversations now open in **Standard**. Your default mode does not change.
- Titles in calendar blocks have an even size, and the AI mark in focus blocks no longer takes a line of its own.
- The squares in the Focus page's month view fill the column and, when it is wide enough, show each day's focus time, completed tasks or notes. The totals of the selected day are above its details.

Upgrading from 0.1.7:

- The database format has not changed (schema version 10).
- Restart dsh, then choose **Restart app** on the daybook plugin page. If dsh 0.4 has disabled the plugin, update it on the plugin page first; your data is kept.

## 0.1.7 — 2026-12-24

- **3-day view**: the calendar can show today and the next two days, next to the week and month views (⌘3 on macOS, Ctrl+3 on Windows and Linux).
- **Readable blocks**: text in task and focus blocks scales with the size of the block, with the start time after the title. Titles are cut off only when they do not fit at the smallest size, and short blocks that used to show only a color now show their title.
- **To-do menu**: right-click a task in the to-do list beside the calendar to start focusing, edit, mark as done, schedule, change the due date, move, archive or delete it.
- The current time is shown at the left end of the time line instead of in the hour column.
- **Project timeline**: a line marks the current time, with what is planned above it and what has happened below. Tasks now appear too: planned blocks and due dates ahead, completed tasks behind. What you are working on sits on the line with its timer. Filter by focus, tasks, routine, notes, conversations or reviews.
- **Month view on the Focus page**: one square per day, colored by focus time, completed tasks or notes. Pick a day to see what you did.
- **MCP tools catch up with the app**: agents can add time blocks in the past to record what already happened, and you can confirm them without changing the time (plans and reviews still schedule only future time). They can also create and move routine blocks and log standalone focus under a project. `daybook_get_schedule` now returns the project of routine blocks and focus, and the due time of tasks. If **Agent writes** is set to **Apply directly**, blocks in the past and changes to routine blocks now take effect at once; in 0.1.6 the first waited on **To confirm** and the second was refused.
- **Clearer wording in the Chinese interface**: a timed stretch of work is now called 专注 (it was 会话, the same word used for dsh conversations), and what you write down is called 想法 (it was 记录). The English interface now says "focus session" where it said "session". The window shown after a focus session ends no longer has a "No thanks" button; saving with nothing written simply closes it. The name field for a new folder no longer overflows its box or covers the first project in the list.
- Status labels have their own colors again, such as orange for focus that needs review and red for overdue. They had all turned the green used for `#tags`.
- Focus history no longer shows a total for the oldest day while part of that day is still to be loaded. Focus paused before midnight and resumed after it now counts toward the day it was timed on.

Upgrading from 0.1.6:

- The database format has not changed (schema version 10).
- Restart dsh, then choose **Restart app** on the daybook plugin page. Agents connected over MCP need to reconnect or start a new session to see the new tool parameters.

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
