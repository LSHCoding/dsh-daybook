# dsh-daybook

[English](README.md) | 中文

daybook 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的插件，带一个常驻的桌面小程序。小程序本身就是日历、任务清单和工作记录：在周 / 月日历里安排工作、给任务计时、用全局快捷键在任何应用里顺手记一笔，dsh 没开、断网时也照常可用。接上 dsh 之后，在「今天」页说一句话就能记下做过的事、排好要做的事：Agent 先给一份预览，你看过、改过、确认了才写入。也可以生成带来源的复盘、起草规划。

![daybook 周视图：计划的时间块和实际专注并排，右侧是待办，左下角正在计时](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/calendar.zh.png)

> [daybook v0.1.9](https://github.com/LSHCoding/dsh-daybook/releases/tag/v0.1.9) 适配 DeepSeek Harness 0.3.0-rc.1 及以后的版本，测到 0.4.0-rc.1。macOS 正式支持。Windows 和 Linux 为预览，系统交互实机验收待完成。

## 先看看样子

截图里的数据都是编的。

**说一句，看一眼，再写入。** 直接说做了什么、要做什么，Agent 把准备写入的列成清单，同时在日历上画出虚线块。你确认了才写进去。

![「今天」页：一句话变成三条预览，左边是清单，右边日程上是对应的虚线块](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/today.zh.png)

**手上的事不用停，想到就说。** 按全局快捷键弹出小窗，写一句：交给 Agent 去安排，或者只记成一条想法。

![快速记录小窗：写一句和正在专注的任务有关的话，可以只记下，也可以说给 Agent](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/quick-note.zh.png)

| 项目走到哪了 | 回头看这个月 |
| --- | --- |
| [![项目页和时间线：现在往上是安排，往下是想法、专注和完成的任务](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/timeline.zh.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/timeline.zh.png) | [![深色模式的专注页：近 7 天、按月的方块图和专注记录](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/focus.zh.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/focus.zh.png) |
| 蓝线往上是安排，往下是做过的事。 | 一天一个方块，点一天能看到那天的专注、任务和想法。 |
| **Agent 改什么，你说了算** | **复盘带来源** |
| [![待确认页：Agent 提的六条建议，每条都有拒绝和确认按钮](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/to-confirm.zh.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/to-confirm.zh.png) | [![项目复盘：每条事实后面带编号的来源](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/review.zh.png)](https://raw.githubusercontent.com/LSHCoding/dsh-daybook/main/docs/images/review.zh.png) |
| Codex、Claude Code 等本机 Agent 的建议默认先放在这里，等你确认。 | 每条事实后面的编号，点开就是它依据的想法或专注。 |

## 能做什么

- **今天**：侧栏第一项，新装时打开就是这一页，之后主窗口回到上次停留的页面。左边是这一天的记录、输入框和没定时间的任务，右边是日程。直接说做了什么、要做什么，内置 Agent（用 dsh 里配置的模型，输入框底下可以换模型和推理强度）整理成预览：清单和日历上的虚线块是同一份，哪边都能改。你点「写入」或回一句「确认」才写进去，写完能整段或单条撤回；后来手改过的，撤回前会先提醒。拿不准的它会问，只问不记也可以。当天聊过的它都记得，第二天从头开始；想马上换个新对话，点输入框最左边的按钮。dsh 没开时，写的话先存成想法。
- **协作规则**：Agent 怎么判断、怎么列预览，写在一个文件夹的 Markdown 文件里，每句话都现读。自带一份初始版本，可以直接改，也可以换成你自己的文件夹，和别的 Agent 共用。文件夹和子文件夹里的 `.md` 全文（合计最多 64 KB）会随对话发给模型。
- **日历与任务**：「日历」默认打开周视图，右上角可切换 3 天视图（今天、明天、后天）和月视图，看单独一天在「今天」页翻日期。周视图和 3 天视图显示计划时间和实际专注，可按 15 分钟拖选时段，新建任务并排进日历；在旁边的待办列里右键任务，可以直接开始专注、修改、安排时间、改截止日期、归档或删除。项目可写一句意图、放进文件夹、写 Markdown 笔记，还有一条时间线：现在往上是安排，往下是做过的事。任务可设截止日期与时刻和预计投入，日常块用来为会议、吃饭、外出等事项预留时间。计划和实际专注分别记录。
- **专注**：对任务开始、暂停、继续、结束计时；也可以不选任务直接专注，之后再归到项目。忘了计时可以事后补记。结束专注不会勾选任务，完成任务也不会凭空生成专注。长时间空白或重启后还没结束的专注，会请你核对，不替你猜。「专注」页有月视图，按天看专注时长、完成的任务和写下的想法，点一天能看到那天做了什么。
- **快速记录**：按全局快捷键，在任何应用上方弹出一个小窗。输入框和「今天」页是同一个：⌘↩ 说给 Agent，⌥⌘↩ 只记下，原话存成想法。说的是正在专注的任务、你指着的事项时，框上有它的标签，可以去掉；没有标签就进收件箱。「只记下」从不等待 dsh 或模型。想法支持 Markdown，`#标签` 带颜色。
- **搜索**：想法、任务、项目的全文搜索，中英文都能搜。
- **商量一件事**：在任务页或项目页点「商量一下」，回到「今天」页，框里带上这个任务或项目，问它该先做什么、把时间排开、改截止都行。以前和教练的对话记录照样能看。
- **复盘**：用 dsh 里配置的模型对一个项目或一段日期生成复盘，用哪个模型、多大推理强度可以在「将发送到」旁边选，和对话分开记。每条事实都引用它依据的材料，引用了没有发送的材料会被标出来。可以编辑、保留多个版本、导出 Markdown，下一步可以转成待确认的建议。
- **规划**：给出一天或未来七天里可用的时间段并选好任务，模型起草时间块。每一块都按你现在的日历检查（重叠、已过去、超出时间段、晚于截止日期），你勾选要的那些再确认创建。
- **你的数据**：一键导出成一个文件，可以恢复（恢复前先自动备份），也可以全部清除。
- **接入本机 Agent（MCP）**：在设置里打开后，Claude Code、Codex、Kimi Code CLI、WorkBuddy 等本机 Agent 可以经 MCP 查日程、批量建任务、时间块和日常块（过去的时间也可以）、改截止和状态、补记专注、存想法，也能取材料用它自己的模型做复盘和规划，结果存回 daybook。默认先进「待确认」，见下面「接入本机 Agent」。

## 不会做的事

- 写入你没有确认的任务、时间块或想法。模型只能给出预览和建议。你说「第 1 条改成……，其他可以」就算确认，改好直接写入；它多加了你没提的东西时，还是先给你看。例外只有一个：你在设置里把外部 Agent 的写入改为「直接生效」。
- 悄悄换掉模型能看到的范围。内置 Agent 默认能看到你的全部内容：每句话带上项目、昨天到之后 7 天的日程和没完成的任务，别的（任务说明、想法正文、复盘和规划）在需要时由它自己查，都发给你选的模型；没选就是 dsh 的默认，选的用不了了会让你重选，不会自己换成另一家。设置的「协作规则」里可以改成只看标题与日程；规则文件本身总会发过去，别选放私人笔记的文件夹。复盘和规划只发你选定的材料。不是从 daybook 里开始的 dsh 会话，只能看到标题。
- 云同步、账号、和任何人共享数据。数据只留在这台电脑上。
- 读取你的屏幕、剪贴板、键盘输入或其他应用，也不会自己记录 dsh 里的事件。

## 环境要求

- DeepSeek Harness 0.3.0-rc.1 或更新（桌面应用或 `dsh web`）。这一版在 0.3.0-rc.1、0.3.0-rc.5、0.4.0-rc.1 上测过；更新的版本不会被拦下，见[更新的 DeepSeek Harness 版本](#更新的-deepseek-harness-版本)。「今天」页的 Agent、复盘、规划用 dsh 里配置的模型，其余功能不需要模型。
- macOS 13 或更新（Apple 芯片或 Intel）。Windows 10/11、Linux 为预览，Linux 上需要装好 `unzip` 命令。
- 第一次启动需要联网：小程序运行在 Electron 44.10.2 上（约 120 MB），插件会把它下载到 dsh 数据目录里，并用插件里写好的 SHA-256 校验。下载先试国内镜像，失败时换 GitHub；也可以在插件页里指定下载源。

## 安装

可以直接在 DeepSeek Harness 桌面版的插件页安装 daybook。

1. 打开「插件」，点击「添加插件」。
2. 在包名输入框填写 `dsh-daybook@0.1.9`。只填 `dsh-daybook` 也可以，但新版本发布后一天左右，装到的可能还是上一版。
3. 点击「安装」，完成后选择「立即启用」，按提示重启 dsh。
4. 打开 daybook 插件页，查看运行时的下载进度。下载完成后小程序自动启动，菜单栏出现它的图标，主窗口会问你要不要登录时自动启动。

使用 dsh 命令行版时，在平时运行的 profile 中安装，然后重启对应的 dsh 实例。

```bash
npx @deepseek-ai/dsh plugin --profile <你的 profile> add dsh-daybook@0.1.9
```

### 从 Release 安装包安装

从 [v0.1.9 发布页](https://github.com/LSHCoding/dsh-daybook/releases/tag/v0.1.9) 下载 `dsh-daybook-0.1.9.tgz` 和 `SHA256SUMS`。在 macOS 上，进入下载目录，运行 `shasum -a 256 -c SHA256SUMS`。校验通过后，在 dsh 的「添加插件」对话框填写安装包的绝对路径。命令行版把上面命令里的包名换成这个路径即可。

### 更新

dsh 的插件页提供更新操作时，可以直接使用。dsh 不会替你重启已经在运行的小程序，更新后先重启 dsh，再从小程序的菜单栏菜单（Windows、Linux 是托盘菜单）选「重启小窗」。daybook 插件页上的「重启小窗」也可以，但更新改了两边的通信方式时它是灰的，点不了。数据会保留。新版本改了数据库格式时，旧版本就打不开了；如果可能要退回旧版本，更新前先在小程序设置里「导出全部数据」。

运行过 0.1.9 之后想退回 0.1.8 或更早的版本：退出 daybook，删掉 dsh 数据目录下 `daybook/app/` 里以 `0.1.9-` 开头的文件夹，装回旧版插件并重启 dsh，再到小程序设置里恢复更新前导出的文件。不删这些文件夹，启动的还是新版小程序。

### 更新的 DeepSeek Harness 版本

daybook 不限制 dsh 的最高版本，dsh 升级后插件不会整个停用。依赖 dsh 的几部分（插件页、「今天」页的 Agent、复盘和规划）各自连接：以后的 dsh 改了其中某处接口，那一部分可能要等 daybook 更新才能用；日历、任务、专注计时和快速记录在小程序里运行，不依赖 dsh。

测过的版本写在[环境要求](#环境要求)里。

0.1.6 和 0.1.7 只接受 dsh 0.3.x。如果插件页提示插件与当前 dsh 版本不兼容，把 daybook 更新到 0.1.8 或更新的版本即可，数据会保留。

### 不开 dsh 启动

装好以后，dsh 退出时小程序继续运行。不开 dsh 也能启动它：打开 dsh 数据目录里的 `Daybook.app`（默认是 `~/.dsh/daybook/Daybook.app`），或者允许登录时自动启动。

## 怎样使用

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 快速记录 | ⌃⌥N（可修改） | Ctrl+Alt+N（可修改） |
| 主窗口 | ⌃⌥M（可修改） | Ctrl+Alt+M（可修改） |
| 到「今天」输入；停在「今天」时再按一次收起窗口（macOS） | ⌃⌥O（可修改） | Ctrl+Alt+O（可修改） |
| 输入框（「今天」页、小窗、浮窗一样）：说给 Agent；框空着、有预览时是写入 | ⌘↩ | Ctrl+Enter |
| 输入框：只记下，原话存成想法 | ⌥⌘↩ | Ctrl+Alt+Enter |
| 输入框：换行 | ↩ | Enter |
| 主窗口里说一句（别的页面在底部浮出来） | ⌘J | Ctrl+J |
| 主窗口里到「今天」 | ⌘0 | Ctrl+0 |
| 主窗口里：在日历里回到这一周或这个月，在别的页面到「今天」 | ⌘T | Ctrl+T |
| 快速记录小窗里指着一件事 | ⌘K | Ctrl+K |
| 隐藏快速记录小窗 | Esc | Esc |

在 macOS 上，三个全局快捷键都会在当前桌面把对应的窗口浮到正在使用的应用上方。再按一次就隐藏。「到今天输入」要窗口在最前面、停在「今天」，而且是用这个快捷键打开的才会隐藏，否则先把光标放进输入框。

主窗口的侧栏有搜索框，以及今天、日历、专注、项目、收件箱、复盘、规划、待确认和设置。小程序的设置里有：快捷键、登录时自动启动、快速记录的选项、一周从哪天开始、语言和主题、AI 请求发到哪个 dsh profile、协作规则文件夹和内置 Agent 能看到的范围，以及导出、恢复、清除。dsh 插件页里的 daybook 页显示连接状态、运行时、材料预算（默认 24,000 个估算 token）和数据目录。

菜单栏菜单显示进行中的专注（可以暂停、继续、结束）和「待确认」里的建议数量，还有快速记录、打开主窗口、打开 dsh、设置、重启小窗、退出。

## 接入本机 Agent（MCP）

小程序可以在本机开一个 MCP 服务（Streamable HTTP，只监听 `127.0.0.1`），默认关闭。在设置的「外部 Agent（MCP）」里：

1. 打开「允许本机 Agent 通过 MCP 连接」，默认端口 39217。
2. 在「接入方式」里选 Agent，复制给出的命令或配置（Claude Code 是一条 `claude mcp add` 命令，Codex 是 `~/.codex/config.toml` 的一段，Kimi Code CLI、WorkBuddy 和其他客户端是一段 `mcpServers` JSON）。片段里带口令，不要提交到 dotfiles 仓库；泄露后点「重新生成口令」。
3. 小程序要在运行，Agent 才连得上，建议同时打开登录时自动启动。

各 Agent 的接入步骤、权限设置例子和常见问题见 [docs/mcp.zh.md](docs/mcp.zh.md)。

工具共 17 个：查项目、任务、任务详情、日程（计划和实际专注分开）、想法、搜索；写之前核对一遍（重叠、晚于截止、缺时长，不写入）；批量建任务（可同时排时间）、改任务（标题、截止日期与时刻、预计时长、项目、归档）、改状态、建时间块、挪时间块、改日常块的标题和项目、补记专注、存想法；复盘、规划的取材料和提交结果。不能删除任何东西，也不能改任务说明和想法正文。

- **Agent 的写入**：「先确认」（默认）时，Agent 的每次写入都变成「待确认」里的一条建议，你确认后才生效；「直接生效」时立即生效，和已有安排重叠这类要你决定的条目仍留在「待确认」；你在 Agent 那边看过重叠并同意时，它可以带上「允许重叠」直接写入。两种方式下，Agent 做过什么都在「待确认 → 已处理」里，标着来自哪个 Agent，改过的字段带原值。
- **Agent 能看到的内容**：「标题与日程」（默认）只给项目名、任务标题与状态、截止、时间块的起止、专注的起止和名称；「全部内容」再给任务说明和想法正文，想法列表、搜索、复盘和规划也只在这一档可用。
- **复盘和规划**：Agent 取到材料和输出格式，用它自己的模型分析，再把结果交回 daybook，经同样的解析和引用校验存成新版本；后面的下一步、确认安排仍在小程序里由你完成。

注意：

- 经 MCP 读到的内容会发给 Agent 背后的模型服务（多半在云端），也会留在 Agent 自己的会话记录里；在 daybook 里删除或清除数据，清不掉这些副本。
- 口令挡的是这台电脑上的其他用户和浏览器网页。和你同一个用户、带 shell 或文件权限的 Agent 本来就能直接读 `daybook/` 目录，可见范围约束的是 MCP 接口，不是安全边界。建议在 Agent 的权限设置里禁止它读写 daybook 的数据目录，并给读正文的工具（`daybook_search`、`daybook_list_entries`、`daybook_get_task`、`daybook_review_start`、`daybook_plan_start`）设为每次询问。
- 端口是固定的。小程序没运行时，本机别的程序可以先占住这个端口，Agent 会把口令发给它。多人共用的电脑上请留意，端口被占用时设置页会提示，换端口后重新生成口令。

## 数据放在哪里

都在 dsh 数据目录（默认 `~/.dsh`，设置了 `DSH_HOME` 时是它）里。除了 dsh 自己存的那份对话，其余都在 `daybook/` 下：

| 内容 | 位置 |
| --- | --- |
| 项目、任务、日历、专注、想法、和 Agent 商量的对话、对话记录、复盘、规划 | `daybook/data/daybook.db`（SQLite） |
| 和 Agent 的对话在 dsh 里的那一份，含每次带过去的日程、任务和读到的想法 | `sessions/`（由 dsh 管理） |
| 协作规则（默认的文件夹；换成自己的就在你选的位置） | `daybook/rules/` |
| 小程序的设置 | `daybook/prefs.json` |
| MCP 的口令（打开 MCP 后才生成） | `daybook/mcp-token` |
| 快速记录还没保存的草稿 | `daybook/drafts/` |
| 恢复前的自动备份 | `daybook/backups/` |
| Electron 运行时 | `daybook/runtime/` |
| 安装好的小程序副本 | `daybook/app/` |
| 日志（只有数量和错误码，没有想法正文） | `daybook/logs/` |
| 启动入口 | `daybook/Daybook.app`（Windows 是 `daybook.cmd`，Linux 是 `daybook.sh`） |

`daybook/` 目录只有你自己的用户能读。导出的文件放在你在保存对话框里选的位置。

## 卸载

在 dsh 的「插件」页选择 daybook，点击「卸载」。命令行版使用安装时的同一个 profile。

```bash
npx @deepseek-ai/dsh plugin --profile <你的 profile> remove dsh-daybook
```

卸载插件不会删除你的数据。卸载前先从菜单栏图标退出小程序。想腾出磁盘空间，可以在卸载前到 daybook 插件页里删除运行时，或者卸载后删掉 `daybook/runtime/`。数据也不想要了，用小程序设置里的「清除全部数据」，或者删掉 `daybook/` 目录。这两种办法都删不掉 dsh 里存的对话，要到 dsh 里删。

## 开发

使用 Node.js ^24.22.3 或 >=26.13.1（与 DeepSeek Harness 的要求相同），以及 `package.json` 声明的 pnpm 版本。

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test        # 单元测试
pnpm smoke       # 构建、下载 Electron、启动小程序并走一遍路径 A
node scripts/dev-app.mjs --home /tmp/daybook-try   # 不开 dsh，直接启动小程序
node scripts/e2e-local.mjs                         # 在临时 DSH_HOME 里用真实的 dsh 跑端到端
node scripts/linux-docker.mjs                      # 在 Linux 容器里跑同样的检查
```

试用本地代码时，运行 `pnpm build`，再在 dsh 的「添加插件」对话框填写仓库的绝对路径。开发时使用 `daybook-dev` 这样的专用 profile。重新构建后，先重启对应的 dsh 实例，再重启小程序。

`pnpm pack` 会构建并生成 `dsh-daybook-0.1.9.tgz`。下面的命令把安装包装进独立的临时 dsh profile，再跑一遍端到端检查，模型用替身。默认用最新的 dsh；加上 `--dsh 0.3.0-rc.1` 再查一遍最早支持的版本。

```bash
node scripts/e2e-local.mjs --package /安装包的/绝对路径/dsh-daybook-0.1.9.tgz
```

daybook 为什么做、有哪些刻意不做的事，见 [docs/product/](docs/product/README.md) 里的产品文档。

## 许可证

daybook 使用 [MIT 许可证](LICENSE)。借用的代码和打包的依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
