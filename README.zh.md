# dsh-daybook

[English](README.md) | 中文

daybook 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的插件，带一个常驻的桌面小程序。小程序本身就是日历、任务清单和工作记录：在周 / 月日历里安排工作、给任务计时、用全局快捷键在任何应用里顺手记一笔，dsh 没开、断网时也照常可用。需要帮忙理思路时，在 dsh 里和教练聊、生成带来源的复盘、起草规划。发给模型的只有你选定的材料，模型给出的任何建议都要你确认后才会写入。

> 开发版本为 v0.1.1。正式支持 macOS，Windows 和 Linux 为预览平台。

## 能做什么

- **日历与任务**：周视图、月视图；项目带一句意图；任务有截止日期和预计投入；时间块表示计划，忙碌块表示会议等占用。挪动时间块不会改动实际做过的记录。
- **工作会话**：对任务开始、暂停、继续、结束计时。结束会话不会勾选任务，完成任务也不会凭空生成会话。长时间空白或重启后还开着的会话，会请你核对，不替你猜。
- **快速记录**：按全局快捷键，在任何应用上方弹出一个小窗。记录归到进行中的会话、你正在看的页面或收件箱，保存前小窗上写明将保存到哪里。保存从不等待 dsh 或模型。
- **搜索**：记录、任务、项目的全文搜索，中英文都能搜。
- **在 dsh 里和教练聊**：在任务页或项目页点「和教练聊」，先看到将要发送的全部材料，可以逐项排除，超出预算会提示。dsh 里开出的对话带上 `daybook-coach` 技能，它的工具只能读你附加的范围。教练建议的任务、时间块、记录回到小程序的「待确认」页。
- **复盘**：用 dsh 里配置的模型对一个项目或一段日期生成复盘。每条事实都引用它依据的记录，引用了没有发送的材料会被标出来。可以编辑、保留多个版本、导出 Markdown，下一步可以转成待确认的建议。
- **规划**：给出一天或未来七天里可用的时间段并选好任务，模型起草时间块。每一块都按你现在的日历检查（重叠、已过去、超出时间段、晚于截止日期），你勾选要的那些再确认创建。
- **你的数据**：一键导出成一个文件，可以恢复（恢复前先自动备份），也可以全部清除。

## 不会做的事

- 写入你没有确认的任务、时间块或记录。模型只能给出建议。
- 发送你没有选定的材料。没有附加范围的 dsh 会话只能看到标题。
- 云同步、账号、和任何人共享数据。数据只留在这台电脑上。
- 读取你的屏幕、剪贴板、键盘输入或其他应用，也不会自己记录 dsh 里的事件。

## 环境要求

- DeepSeek Harness 0.2.2-rc.1 或之后的 0.2.x 版本（桌面应用或 `dsh web`）。教练、复盘、规划用 dsh 里配置的模型，其余功能不需要模型。
- macOS 13 或更新（Apple 芯片或 Intel）。Windows 10/11、Linux 为预览。
- 第一次启动需要联网：小程序运行在 Electron 44.10.2 上（约 120 MB），插件会把它下载到 dsh 数据目录里，并用插件里写好的 SHA-256 校验。下载先试国内镜像，失败时换 GitHub；也可以在插件页里指定下载源。

## 从本地仓库安装

```bash
pnpm install
pnpm build
npx @deepseek-ai/dsh plugin --profile <你的 profile> add /仓库的/绝对路径/dsh-todo
```

安装或更新插件后重启 dsh。第一次启动时，打开 dsh 的插件页、选择 daybook，可以看到运行时的下载进度。下载完成后小程序自动启动，菜单栏出现它的图标，主窗口会问你要不要开机自动启动。

之后 dsh 退出时小程序继续运行。不开 dsh 也能启动它：打开 dsh 数据目录里的 `Daybook.app`（默认是 `~/.dsh/daybook/Daybook.app`），或者允许开机自动启动。

## 怎样使用

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 快速记录 | ⌃⌥N（可修改） | Ctrl+Alt+N（可修改） |
| 主窗口 | ⌃⌥M（可修改） | Ctrl+Alt+M（可修改） |
| 快速记录小窗里保存 | ⌘↩ | Ctrl+Enter |
| 快速记录小窗里改归属 | ⌘K | Ctrl+K |
| 隐藏快速记录小窗 | Esc | Esc |

在 macOS 上，两个全局快捷键都会在当前桌面把对应的窗口浮到正在使用的应用上方，再按一次同一个快捷键即可隐藏窗口。

主窗口左侧有周视图、月视图、项目、收件箱、复盘、规划、待确认、设置，顶栏有搜索框。小程序的设置里有：快捷键、开机自动启动、快速记录的选项、一周从哪天开始、语言和主题、AI 请求发到哪个 dsh profile，以及导出、恢复、清除。dsh 插件页里的 daybook 页显示连接状态、运行时、材料预算（默认 24,000 个估算 token）和数据目录。

菜单栏菜单显示进行中的会话（可以暂停、继续、结束）和「待确认」里的建议数量，还有快速记录、打开主窗口、打开 dsh、设置、重启、退出。

## 数据放在哪里

都在 dsh 数据目录（默认 `~/.dsh`，设置了 `DSH_HOME` 时是它）下的 `daybook/` 里：

| 内容 | 位置 |
| --- | --- |
| 项目、任务、日历、会话、记录、对话记录、复盘、规划 | `daybook/data/daybook.db`（SQLite） |
| 小程序的设置 | `daybook/prefs.json` |
| 快速记录还没保存的草稿 | `daybook/drafts/` |
| 恢复前的自动备份 | `daybook/backups/` |
| Electron 运行时 | `daybook/runtime/` |
| 安装好的小程序副本 | `daybook/app/` |
| 日志（只有数量和错误码，没有记录正文） | `daybook/logs/` |
| 启动入口 | `daybook/Daybook.app`（Windows 是 `daybook.cmd`，Linux 是 `daybook.sh`） |

`daybook/` 目录只有你自己的用户能读。导出的文件放在你在保存对话框里选的位置。

## 卸载

```bash
npx @deepseek-ai/dsh plugin --profile <你的 profile> remove dsh-daybook
```

卸载插件不会删除你的数据。卸载前先从菜单栏图标退出小程序。想腾出磁盘空间，可以在卸载前到 daybook 插件页里删除运行时，或者卸载后删掉 `daybook/runtime/`。数据也不想要了，用小程序设置里的「清除全部数据」，或者删掉 `daybook/` 目录。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test        # 单元测试
pnpm smoke       # 构建、下载 Electron、启动小程序并走一遍路径 A
node scripts/dev-app.mjs --home /tmp/daybook-try   # 不开 dsh，直接启动小程序
node scripts/e2e-local.mjs                         # 在临时 DSH_HOME 里用真实的 dsh 跑端到端
node scripts/linux-docker.mjs                      # 在 Linux 容器里跑同样的检查
```

借用的代码和素材见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 许可证

MIT
