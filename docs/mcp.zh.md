# 让本机 Agent 接入 daybook（MCP）

[English](mcp.md) | 中文

daybook 的小程序可以在你的电脑上开一个 MCP 服务，让 Claude Code、Codex、Kimi Code CLI、WorkBuddy 这类本机 Agent 接进来。接上以后，你可以在 Agent 里用一句话查日程、批量建任务和时间块、改截止和状态、挪时间块、补记已经发生的专注、存想法，也可以让 Agent 拿 daybook 的材料，用它自己的模型做复盘和规划，结果交回 daybook。

有几件事 Agent 做不到：不能删除任何东西，不能改任务说明，不能改已有想法的正文。它的每次写入先变成一条「建议」，默认要你在小程序里确认后才生效。

这份说明面向两类读者：装了 daybook 插件的个人用户，以及想从源码试用的维护者。

## 开启前

### 版本要求

- daybook 0.1.6 或更新。0.1.6 是首个公开版本，已经带 MCP 服务。
- 确认过去的时间块、新建或挪动日常块、把独立专注记到项目下，要 0.1.7 或更新。0.1.6 会拒绝这些请求，或者没法确认。
- 写之前先核对（`daybook_preview`）、改日常块的标题和项目、用户同意之后允许重叠（`allowOverlap`），要 0.1.9 或更新。
- 更新 daybook 之后，让 Agent 重新连接或新开一个会话，它才会读到新的工具参数。
- dsh 版本：0.3.0-rc.1 或更新（`package.json` 的 `engines.dsh`）。daybook 0.1.6 和 0.1.7 只接受 0.3.x。
- 下面各 Agent 的写法按这些版本核对过：Claude Code 2.1.346、codex-cli 0.177.4、Kimi Code CLI 2.10.0、WorkBuddy 5.12.3。WorkBuddy 和 Kimi 没有实际连过 daybook，只核对了文档、安装包和本机的配置文件。

### 升级前先导出

第一次安装 daybook 的用户可以跳过这一节。

0.1.9 第一次打开数据库时会自动升级到结构版本 11（0.1.6 到 0.1.8 是 10，公开发布前的源码构建更低）。升级在事务里做，失败会回滚，原文件不动。

升级以后旧版本就打不开这个库了，界面会提示「数据文件来自更新版本的 daybook，当前版本不能打开」。0.1.9 导出的文件，旧版本也导入不了（提示「导出文件的格式版本不受支持」）。升级前不会自动备份。

所以可能要退回旧版本的话，更新之前，先在**当前的小程序**里导出一次：

1. 打开小程序的设置，找到「数据」分组里的「导出全部数据」，点「导出全部」。
2. 在保存对话框里选个位置。成功后会提示「已导出到 {path}」。

这份导出是旧格式，新旧构建都能用它恢复。想更稳一点，可以先从菜单栏「退出」小程序，再把整个 `~/.dsh/daybook/data/` 目录复制一份（里面有 `daybook.db` 和它的 `-wal`、`-shm` 文件）。之后想回到旧构建，只能用这份导出或目录备份。

### 从源码试用（维护者）

小程序不是从仓库的 `lib/app` 直接运行的。dsh 加载插件时，Host 会把构建结果装成一份副本放进 `<dsh 数据目录>/daybook/app/`，所有启动方式（dsh、`Daybook.app`、登录时自动启动）都从里面挑最新的一份来跑。Host 不会替你重启已经在跑的小程序，只会提示有新版本。所以换构建要两步：重启 dsh 装上新副本，再重启小程序换过去。

```bash
cd <本仓库>
git switch main
pnpm install
pnpm build
```

1. 按上一节先导出数据。
2. 构建完成后，重启 dsh（装着本仓库插件的那个 profile，比如 `daybook-dev`）。
3. 重启小程序。三处都可以：dsh 插件配置页上的「重启小窗」（更新改了两边的通信方式时它是灰的）；小程序菜单栏菜单里的「重启小窗」；小程序设置页「关于」里的「重启小窗」。dsh 插件配置页和小程序顶栏会提示「有新版本，重启小窗以更新」。
4. 打开小程序设置，看到「外部 Agent（MCP）」分区，就换好了。

几个容易踩的点：

- 只重启 dsh 不够，正在跑的仍是旧构建。只点「重启小窗」也不够，没重启 dsh 就没有装新副本。
- 不需要先从菜单栏「退出」。退出之后 dsh 不会再自动拉起小程序，要在 dsh 插件配置页点「启动小程序」或打开 `Daybook.app`，多一步。
- 小程序已经在跑时，直接双击 `Daybook.app` 只会把窗口带到前面，不会换构建。
- 回退到不带 MCP 的旧构建：切回旧提交、构建、重启 dsh 之后，如果 `app/` 里还留着更早装过的旧副本，可能仍选中带 MCP 的那份副本，要再重启一次 dsh，或者先手动删掉 `~/.dsh/daybook/app/` 下那份新构建的 `<版本>-<哈希>` 目录。这一条是读代码推断的，没有实测。

### 不装 dsh，单独试 MCP

只想试 MCP 和 Agent 接入，可以不经 dsh，直接用临时数据目录跑小程序：

```bash
pnpm build
node scripts/dev-app.mjs
```

- 它直接运行 `lib/app`，不经安装副本。Electron 运行时取 `.smoke-runtime/` 里的缓存，没有的话先跑一次 `pnpm smoke`。
- 不给 `--home` 时会新建一个临时目录，终端里打印 `daybook home: <路径>`。数据、偏好（`prefs.json`）和口令文件（`mcp-token`）都在这个目录里，不碰你的真实数据。退出后目录不删，下次用 `--home <路径>` 接着用。
- 它和日常的小程序可以同时跑，但 MCP 端口会撞：两边都用 39217 时，后开的一边会显示端口被占用。在试用实例里把端口改成别的，比如 39317。
- 不要把 `--home` 指向 `~/.dsh/daybook`。日常小程序没在跑时，它会用你的真实数据启动并升级数据库。
- 复盘、规划由 Agent 自己的模型生成，这条路也能试；dsh 内置模型的那条生成路径要用真正的 dsh。

## 在小程序里打开

打开小程序的设置，找到「外部 Agent（MCP）」分区（在「协作规则」和「数据」之间）。从上到下是这些控件：

| 控件 | 默认 | 说明 |
| --- | --- | --- |
| 「允许本机 Agent 通过 MCP 连接」 | 关 | 打开后开始监听。小程序没运行时 Agent 连不上，建议同时在「通用」里打开「登录时自动启动」。 |
| 「状态」 | 「已关闭」 | 见下表。 |
| 「端口」 | 39217 | 1024 到 65535 的整数。改完按回车或点别处才生效，监听会立即重启，已经配置的 Agent 都要改端口。 |
| 「Agent 的写入」 | 「先确认」 | 另一项是「直接生效」，见「用起来」一节。切到「直接生效」会弹框确认。 |
| 「Agent 能看到的内容」 | 「标题与日程」 | 另一项是「全部内容」。切到「全部内容」会弹框确认。 |
| 「接入方式」 | Claude Code | 下拉框选 Agent，下面给出要粘贴的命令或配置，旁边是「显示口令」按钮。 |
| 「重新生成口令」 | | 按钮「重新生成…」。旧口令立刻失效。 |

「状态」一行可能显示：

| 显示 | 含义 |
| --- | --- |
| 「已关闭」 | 开关关着。 |
| 「正在检查…」 | 刚打开，还没拿到结果。 |
| 「正在监听 127.0.0.1:39217」 | 正常，Agent 可以连。 |
| 「端口被占用，请换一个端口并重新生成口令」 | 别的程序占了这个端口。 |
| 「无法开始监听，换一个端口再试」 | 其他原因开不了。 |

两档可见范围的区别：

- 「标题与日程」：项目名、任务标题和状态、截止、预计时长、时间块的起止、专注的起止和名称（任务标题，或者你给独立专注起的名字）。日常块只显示「日常」和所属项目，不给标题。不含项目意图、任务说明、时间块备注和任何想法正文。
- 「全部内容」：再加上项目意图、任务说明、时间块备注、日常块标题和想法正文。想法列表、搜索、复盘、规划这几个工具只在这一档能用。

写入方式和可见范围互相独立。「标题与日程」档下 Agent 照样能建任务、存想法。

### 口令

- 第一次打开开关时生成，存在 `<dsh 数据目录>/daybook/mcp-token`，默认就是 `~/.dsh/daybook/mcp-token`。dsh 数据目录默认是 `~/.dsh`，设置了环境变量 `DSH_HOME` 时是它；dsh 插件配置页里的 daybook 页也会显示数据目录。
- 文件内容是 64 个十六进制字符（32 字节随机数），末尾有一个换行，所以文件是 65 字节。权限 0600，只有你自己的用户能读。
- 口令跨重启不变。关掉再打开开关，口令和端口都不变，Agent 的配置不用改。
- 在设置「数据」里点「清除全部数据…」不会删它，卸载插件也不会删。
- 开关关着时设置页不显示接入片段，「显示口令」按钮也是灰的。

### 接入片段

开关打开后，「接入方式」下面会出现片段。每块有块名（「命令」「JSON」「TOML」）、「复制」按钮和一句用法说明。片段里的口令默认显示成 `••••••••`，点「显示口令」才显示明文。不管显示没显示，「复制」复制的都是完整口令。

剪贴板写不进去时会提示「没能写入剪贴板，请手动选中内容复制」，这时点进代码块手动选中复制即可。

片段下方有两条提示：「片段里含口令，不要提交到 dotfiles 仓库；口令泄露后点「重新生成口令」。」和「建议在 Agent 里把能读取正文的工具设为「每次询问」。」后一条的做法见「安全和隐私」。

## 接入 Agent

### 通用信息

- 地址：`http://127.0.0.1:<端口>/mcp/<agent>`，只有 http。
- 最后一段 `<agent>` 只能是 `claude-code`、`codex`、`kimi`、`workbuddy`、`other` 之一，写错会得到 404。它只是个标签，用来在小程序里标明建议来自哪个 Agent，不起鉴权作用。没列出的客户端用 `other`。
- 鉴权：请求头 `Authorization: Bearer <TOKEN>`。放在网址查询串里的口令不认。
- 传输：Streamable HTTP 的最简形态，只收 POST，每个请求回一个 JSON，没有 SSE，没有会话 ID。客户端要支持「Streamable HTTP / http」类型的远程 MCP 服务。只支持本地命令（stdio）或旧式 SSE 的客户端连不上。
- 服务端名字统一叫 `daybook`，下面的权限规则都按这个名字写。

下面的例子都用默认端口 39217，`<TOKEN>` 换成你的口令。最省事的做法是直接复制设置页里的片段，内容和下面一样。

### Claude Code

在终端里运行（设置页「命令」块）：

```bash
claude mcp add --scope user --transport http daybook http://127.0.0.1:39217/mcp/claude-code --header "Authorization: Bearer <TOKEN>"
```

- `--scope user` 让所有项目都能用 daybook。不写的话默认是 `local`，只在当前项目里可用。
- `--transport http` 必须带。

也可以用 JSON 添加（设置页「JSON」块）：

```bash
claude mcp add-json daybook '{ "type": "http", "url": "http://127.0.0.1:39217/mcp/claude-code", "headers": { "Authorization": "Bearer <TOKEN>" } }' --scope user
```

不想把口令明文写进 `~/.claude.json`，可以用 add-json 把头写成 `${DAYBOOK_MCP_TOKEN}`，JSON 外层用单引号，让它原样写进配置：

```bash
claude mcp add-json daybook '{ "type": "http", "url": "http://127.0.0.1:39217/mcp/claude-code", "headers": { "Authorization": "Bearer ${DAYBOOK_MCP_TOKEN}" } }' --scope user
```

再在启动 `claude` 的 shell 里 export 这个变量。变量没设时 `claude mcp list` 会显示 401，下方还有一条警告「Missing environment variables: DAYBOOK_MCP_TOKEN」。别把 `${...}` 放进 `--header "..."` 这种双引号参数里，shell 会先把它展开成明文再写进配置。

加好以后新开一个 Claude Code 会话，用 `/mcp` 确认 daybook 已连上。口令或端口改过以后，已经开着的会话可以在 `/mcp` 里对 daybook 选 Reconnect，不行就新开会话。

### Codex（命令行、IDE 扩展、桌面版）

三者共用 `~/.codex/config.toml`。把设置页「TOML」块追加进去：

```toml
[mcp_servers.daybook]
url = "http://127.0.0.1:39217/mcp/codex"
http_headers = { "Authorization" = "Bearer <TOKEN>" }
```

改完以后重启 Codex：桌面版在 MCP 设置里点 Restart，IDE 扩展点 Restart extension，命令行重新启动 `codex`。

不想把口令明文写进配置，可以用命令添加，口令从环境变量读：

```bash
codex mcp add daybook --url http://127.0.0.1:39217/mcp/codex --bearer-token-env-var DAYBOOK_MCP_TOKEN
```

它会写出 `bearer_token_env_var = "DAYBOOK_MCP_TOKEN"` 这一行。桌面版从 Dock 启动时一般读不到 shell 里 export 的变量，用桌面版的话更稳的办法是上面的 `http_headers` 明文写法。把 `DAYBOOK_MCP_TOKEN=<TOKEN>` 写进 `~/.codex/.env` 在 codex-cli 0.177.4 上实测也能连上，但官方文档没有说明，升级后可能失效，不推荐依赖它。

`codex mcp add` 没有加请求头的参数，想用固定请求头只能手改 TOML。

`codex mcp get daybook --json` 会把请求头里的口令明文打印出来（不加 `--json` 时显示 `Authorization=*****`），贴到 issue 或聊天里之前先打码。

### Kimi Code CLI

Kimi Code CLI 没有 `kimi mcp` 命令。把设置页「JSON」块写进 `~/.kimi-code/mcp.json`，或者在会话里用 `/mcp-config` 交互添加：

```json
{ "mcpServers": { "daybook": { "url": "http://127.0.0.1:39217/mcp/kimi", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
```

- 文件里已经有别的服务时，只把 `"daybook": {...}` 这一项加进已有的 `mcpServers` 里。
- 不要写 `transport` 字段，有 `url` 就按 HTTP 处理。
- 改 `mcp.json` 只对之后新建的会话生效。
- 想从环境变量读口令，去掉 `headers`，改写 `"bearerTokenEnvVar": "DAYBOOK_MCP_TOKEN"`。官方文档没有提 `${VAR}` 展开，Kimi 2.10.0 安装包自带的迁移说明写明 `mcp.json` 里不展开，所以别像 Claude Code 那样把变量写进 `headers`。
- 旧版 kimi-cli 读 `~/.kimi/mcp.json`，内容相同。
- 想把配置放到别处（比如试用时不碰 `~/.kimi-code`），启动前设环境变量 `KIMI_CODE_HOME=<目录>`。这个变量名来自安装包，官方文档没写；实测 `kimi doctor config` 会改查该目录下的 `config.toml`，`mcp.json` 是否也改从那里读还没有连过验证。

### WorkBuddy

WorkBuddy 的写法来自 WorkBuddy 和 CodeBuddy 的文档、第三方文章和本机 5.12.3 的配置文件，**没有实际连过 daybook**。

1. 打开 MCP 配置。入口名随版本不同：之前查到的 WorkBuddy MCP 说明页写的是侧边栏「插件」，右上角「MCP 服务器」，再点「配置 MCP」；第三方文章写的是「连接器」→「自定义连接器」→「配置 MCP」。两者都对应 `~/.workbuddy/mcp.json`。
2. 粘贴设置页「JSON」块：

   ```json
   { "mcpServers": { "daybook": { "type": "http", "url": "http://127.0.0.1:39217/mcp/workbuddy", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
   ```

   片段里带着 `"type": "http"`：WorkBuddy 基于 CodeBuddy，CodeBuddy 的文档把 `type` 列为可选、建议显式写；本机 WorkBuddy 自己写进 `mcp.json` 的 HTTP 条目也带着它。

3. 保存后在 MCP 服务器列表里确认 daybook 的开关是打开的。说明文档里写状态灯绿色为已连接，红色为配置或地址有问题。界面要求确认或信任这个服务时，按提示操作。还看不到 daybook 的工具，就把开关关了再开，或者新开一个会话、重启 WorkBuddy。

### 其他客户端

认 `mcpServers` 格式、按 `url` 判断远程服务的客户端（Cursor、CodeBuddy 等），粘贴设置页选「其他」时给出的 JSON：

```json
{ "mcpServers": { "daybook": { "url": "http://127.0.0.1:39217/mcp/other", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
```

这段不带 `type`。Claude Code 的 JSON 配置里只有 `url` 没有 `type` 的条目会被当成本地命令并报错跳过，Claude Code 请用它自己一节的写法；VS Code 见下面。

- Cursor：写进 `~/.cursor/mcp.json`。这条没有在 Cursor 上实测。
- VS Code（Copilot）：写进工作区的 `.vscode/mcp.json`，或在命令面板运行「MCP: Open User Configuration」打开用户级的 `mcp.json`。这两个文件的顶层键要写 `servers`（`mcpServers` 不认），远程服务必须带 `"type": "http"`：

  ```json
  { "servers": { "daybook": { "type": "http", "url": "http://127.0.0.1:39217/mcp/other", "headers": { "Authorization": "Bearer <TOKEN>" } } } }
  ```

  `~/.copilot/mcp-config.json` 和工作区根目录的 `.mcp.json` 用的是另一套「可移植格式」，顶层键是 `mcpServers`。VS Code 这条按官方配置参考写，没有实测。

- 在图形界面里手填的客户端：类型选 Streamable HTTP（或 http），地址填 `http://127.0.0.1:39217/mcp/other`，请求头名 `Authorization`，值 `Bearer <TOKEN>`。

### 确认连上了

| Agent | 怎么看 |
| --- | --- |
| Claude Code | 终端里 `claude mcp list` 或 `claude mcp get daybook`，显示 `✔ Connected`；会话里输入 `/mcp`。 |
| Codex | 在命令行或桌面版的输入框里输入 `/mcp`。`codex mcp list`、`codex mcp get daybook` 只显示配置，不会真的去连，用来确认连通不可靠。 |
| Kimi Code CLI | 新会话里输入 `/mcp`。`kimi doctor` 不检查 `mcp.json`。 |
| WorkBuddy | MCP 服务器列表里的状态灯，按说明文档绿色为已连接（没有实测）。 |

想绕开 Agent，直接确认服务本身是好的，可以用 curl（macOS 的 zsh 或 bash）：

```bash
TOKEN=$(cat ~/.dsh/daybook/mcp-token)
URL=http://127.0.0.1:39217/mcp/other

# 握手：应返回 HTTP 200，serverInfo 的 name 是 daybook
curl -sS -i "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# 列出工具名：应打印 17 行 daybook_...
curl -sS "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | python3 -c 'import sys,json; print("\n".join(t["name"] for t in json.load(sys.stdin)["result"]["tools"]))'

# 调一个只读工具：返回你的项目列表
curl -sS "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"daybook_list_projects","arguments":{}}}'
```

设置过 `DSH_HOME` 的话，口令路径换成 `$DSH_HOME/daybook/mcp-token`；用 `node scripts/dev-app.mjs` 跑的试用实例，口令在它打印的 `daybook home: <路径>` 下，即 `<路径>/mcp-token`。改过端口的话 `URL` 里的端口也要换。地址用 `127.0.0.1`，服务只监听 IPv4。

## 用起来

### 可以这样说

Agent 会自己先查出项目和任务的 ID，再调用写入工具。下面这些说法都能用现有工具完成：

- 「帮我在『论文』项目下建四个任务：整理参考文献、写引言、画图 1、跑消融实验，每个预计 60 分钟，周三截止，再把整理参考文献排在明天上午 9 点到 10 点。」
- 「把『写引言』的截止改成下周五 18:00，预计改成 120 分钟。」
- 「把『整理参考文献』标成进行中，『跑消融实验』标成完成。」
- 「把我明天下午『写引言』的时间块往后挪一小时。」
- 「今天上午 9 点到 10:30 我一直在跑实验，帮我补记一条专注，关联『跑消融实验』。」
- 「昨晚读了一小时文献没开计时，补记成一条独立专注，名字叫『读文献』。」
- 「昨天 20 点到 21 点我在读文献，补记到『论文』项目，不挂任务。」
- 「今天 12 点到 13 点吃午饭，17 点理发半小时，都记成日常块。」
- 「把今天中午那块日常改名叫『和同事吃饭』。」
- 「在『论文』项目下存一条想法：A 方案比 B 方案稳定，还要再加两组种子复核。」
- 「帮我复盘 12 月 8 日到 14 日『论文』项目的工作。」（要「全部内容」档）
- 「帮我做下周的规划：周一到周五每天 9 点到 12 点、14 点到 17 点能工作，把『写引言』『画图 1』『跑消融实验』排进去。」（要「全部内容」档）

做不到的：删除任务、时间块或想法；改任务说明或已有想法的正文；替你结束正在计时的专注；补记还没发生的专注。

### 写入在小程序里怎么出现

**「先确认」（默认）**

1. Agent 的每次写入都变成「待确认」页里的建议，什么都还没生效。Agent 收到的回复也会让它告诉你「还要在 daybook 里确认」。
2. 主窗口开着、你不在「待确认」页时，右下角会弹一条不打断的提示「有 {count} 条新的行动建议待确认」，点「查看」跳到待确认页；已经在「待确认」页时，列表顶上会出现「有 {count} 条新的行动建议 · 显示」，点了才把新建议排进列表。菜单栏的待确认数量也会变。不发系统通知。
3. 卡片上有来源「经 MCP · Claude Code · 2026-12-15 10:03」这样的标注，Agent 给了理由时显示「理由：……」。新增的建议类型有「补记专注」「修改任务」「改状态」「调整时间块」。
4. 逐条或批量确认、编辑、拒绝。整批不要可以点「拒绝这段对话的全部建议」。

**「直接生效」**

Agent 的写入在同一次调用里直接确认、立即生效。下面这些情况仍会留在「待确认」，等你决定：

- 新时间块和已有安排重叠，或挪动后重叠（标「需要决定」，按钮是「仍然创建」或「仍然修改」）；
- 补记的专注和已有专注重叠（标「需要决定」，按钮是「仍然创建」）；
- 上面两种重叠，你在 Agent 那边已经看过并同意时，它写入时带上 `allowOverlap`，就直接生效，不再留下（「先确认」时这个参数不起作用，照样由你在「待确认」页决定）；
- 时间块跨过午夜；
- 指向的任务、项目或时间块已删除或已归档（标「目标已变化」）；例外：已经在日历上的日常块，所属项目归档后仍然能挪，和你自己拖动一样；
- 把还有进行中或暂停专注的任务标成完成；
- 给已有专注或想法的任务换项目；
- 内容不完整或不合法。

新时间块可以排在过去，用来让 Agent 补记做过的事。它和别的时间块一样生效；在「待确认」页里卡片会提示时间已经过去，直接确认就行。

两种方式下，生效过的改动都记在「待确认」页的「已处理」里：标明来自哪个 Agent，改过的字段显示原值，例如「截止时刻 → 18:00（原：17:00）」，并有「查看任务」等跳转。补记的专注会带「AI 补记」标记。「直接生效」没有一键撤销。

每个 Agent 每天在小程序里有一段对话记录，标题是「对话 · Claude Code」这样的格式，当天它提的建议都挂在这里。对话正文留在 Agent 自己那边，daybook 不复制。

同一个 Agent 同一天待确认的建议有上限。满了以后 Agent 会收到「这段对话的待确认建议太多了，请先处理已有的建议」，处理掉一些就能继续。

### 复盘和规划

这两项要把可见范围设成「全部内容」。流程是：

1. Agent 调 `daybook_review_start` 或 `daybook_plan_start`。daybook 按范围组装材料，套用你之前记住的排除项，再把材料和输出格式交给 Agent。这时小程序里已经出现一个正在生成的复盘或规划。
2. Agent 用它自己的模型分析，把结果用 `daybook_submit_result` 交回。格式不对会被退回，Agent 可以改了再交。
3. 结果存成草稿新版本，「模型」一栏显示「外部 Agent（Claude Code）」这样的名字（按交回时的界面语言写下，英文界面是「External agent (Claude Code)」）。复盘在「复盘」页由你读、改、保存，下一步也在那里变成建议；规划在「规划」页由你勾选要确认的时间块，确认前什么都不会排进日历。

和 dsh 内置模型的生成相比，有几点不同：

- 没有发送前预览，不能在发送前勾选或排除材料。能控制的只有记住的排除项和可见范围档位。
- 模型是 Agent 的，材料会发给 Agent 背后的模型服务。
- Agent 拿到材料后要在 30 分钟内交回，超时这次生成就结束了，提示「模型响应超时」。
- 你可以在小程序里取消正在进行的生成。
- 复盘和规划各自同时只能有一个由 Agent 发起的生成在进行，不分是哪个 Agent。

复盘的日期范围最长 92 天。规划的时间跨度可以是一天或从某天起 7 天。

## 工具一览

「标题与日程」档能用 12 个，「全部内容」档 17 个都能用。档位不够时工具仍会出现在列表里，调用时返回「这个工具需要把 daybook 设置里的「Agent 能看到的内容」设为「全部内容」。请用户在 daybook 设置的「外部 Agent（MCP）」里改好之后再试。」

| 工具 | 档位 | 作用 | 要点 |
| --- | --- | --- | --- |
| `daybook_list_projects` | 标题与日程 | 列项目 | 默认不含已归档。 |
| `daybook_list_tasks` | 标题与日程 | 列任务（标题、状态、截止、预计、是否逾期、计划和实际次数） | 可按今天、未来 7 天、收件箱查，也可按项目过滤。不含任务说明。 |
| `daybook_get_task` | 标题与日程 | 单个任务的详情、计划时间块、实际专注 | 「全部内容」档多给任务说明、时间块备注和任务下的想法正文。 |
| `daybook_get_schedule` | 标题与日程 | 一段日期内的计划、实际专注、到期任务、正在进行的专注 | 最多 31 天。时间块和专注带所属项目，任务的时间块带任务现在的状态（`taskStatus`），到期任务带截止时刻。 |
| `daybook_preview` | 标题与日程 | 写之前核对一份清单 | 只核对，什么都不写、不留下，小程序里也看不到。返回 daybook 怎么理解每一条、和日历及彼此的重叠、晚于截止的、缺标题或时长的；编号照你给的。最多 50 条。 |
| `daybook_list_entries` | 全部内容 | 列收件箱、项目或任务下的想法 | 含正文，默认 50 条，最多 200 条。 |
| `daybook_search` | 全部内容 | 全文搜索想法、任务、项目 | 默认 20 条，最多 50 条。 |
| `daybook_create_tasks` | 标题与日程 | 建任务，可同时给新任务排一个时间块 | 一次最多 50 条。时间块可以在过去。排了时间的可以带 `allowOverlap`。 |
| `daybook_update_tasks` | 标题与日程 | 改标题、截止日期和时刻、预计、项目、归档 | 不能改说明。已有专注或想法的任务不能换项目。已归档项目里的任务只读，已归档的任务只能取消归档。 |
| `daybook_set_task_status` | 标题与日程 | 改状态：待办、进行中、完成 | 标完成不会结束正在计时的专注。已归档的任务和已归档项目里的任务只读。 |
| `daybook_create_time_blocks` | 标题与日程 | 建时间块：给已有任务排，或建一个有自己标题的日常块 | `taskId` 和 `title` 二选一。日常块可以带项目，不带时和小程序里新建一样归到日常的默认项目「生活」。可以是过去的时间。不能跨午夜，排到当天最后时结束时刻写 `T24:00`。可以带 `allowOverlap`。已归档的任务、已归档的项目和其中的任务不能排。 |
| `daybook_update_time_blocks` | 标题与日程 | 挪时间块、改长短或备注，改日常块的标题和项目 | 任务块和日常块都可以挪。任务块的标题和项目跟着任务走，要用 `daybook_update_tasks` 改。不改已记录的专注。可以带 `allowOverlap`。 |
| `daybook_add_focus_sessions` | 标题与日程 | 补记已经发生的专注 | 可关联任务，也可只给名字；不关联任务时可以归到一个项目。一条最长 24 小时，结束时间不能晚于现在。不改任务状态。可以带 `allowOverlap`。已归档的任务、已归档的项目和其中的任务不能补记。 |
| `daybook_create_entries` | 标题与日程 | 存想法 | 默认存进收件箱，也可存到项目或任务下。不能改已有想法。 |
| `daybook_review_start` | 全部内容 | 开始一次复盘，取材料和输出格式 | 按项目或日期范围，最长 92 天。 |
| `daybook_plan_start` | 全部内容 | 开始一次规划，取材料和输出格式 | 要给出可用的时间段和要排的任务。 |
| `daybook_submit_result` | 全部内容 | 把复盘或规划的结果交回 | 格式不对会退回，可重交。 |

所有时间都是 daybook 所在时区的本地时间。列表类结果最多 200 条，多出来的会标明被截断。查项目、任务、任务详情、日程、想法、搜索和 `daybook_preview` 这七个是只读工具，在 MCP 里标了 `readOnlyHint`；其余十个都会写东西，没有一个是删除。

## 安全和隐私

**口令和端口**

- 服务只监听 `127.0.0.1`，局域网里的其他机器连不到。
- 每个请求都要带口令。带 `Origin` 头的请求一律拒绝，浏览器里的网页就算猜到端口也访问不了。
- 口令写在各 Agent 的配置文件里。别把这些文件提交到 dotfiles 仓库或发给别人。泄露了就点「重新生成口令」。
- 端口是固定的。小程序没运行时，本机别的程序可以先占住这个端口，Agent 会把口令发给它。所以状态显示「端口被占用，请换一个端口并重新生成口令」时，除了换端口，也请重新生成口令，再更新各 Agent 的配置。多人共用的电脑上更要留意。
- 日志 `daybook/logs/companion.log` 只记工具名、耗时、结果码和条数，不记口令、请求内容和返回内容。

**内容会发给 Agent 背后的模型**

经 MCP 读到的东西会进入 Agent 的上下文，发给它背后的模型服务（多半在云端），也会留在 Agent 自己的会话记录里。在 daybook 里删除或清除数据，删不掉这些副本。默认的「标题与日程」档不给正文，改成「全部内容」前先想想这一点。

**口令挡不住同一用户下的 Agent**

口令挡的是这台电脑上的其他用户和浏览器网页。Agent 和你是同一个用户，有 shell 或文件权限的话，本来就能直接读 `<dsh 数据目录>/daybook/` 下的数据库和 `mcp-token`。可见范围只约束 MCP 接口。建议在 Agent 里：

1. 禁止它读 daybook 的数据目录；
2. 给能读正文的工具设成每次询问：`daybook_get_task`（「全部内容」档下带正文）、`daybook_list_entries`、`daybook_search`、`daybook_review_start`、`daybook_plan_start`；
3. 写入工具在「直接生效」时也设成每次询问。

**Claude Code 的权限例子**

写进 `~/.claude/settings.json`（已有 `permissions` 时合并进去）。规则名是 `mcp__daybook__<工具名>`，优先级 deny 高于 ask 高于 allow：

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

- 用的是「先确认」且嫌询问太多，可以把写入工具从 `ask` 移到 `allow`，反正它们在小程序里还要你确认。
- 不要在 `ask` 里写 `mcp__daybook__*` 这种通配，它会盖过 `allow`，所有工具都变成询问。
- `Read(~/.dsh/daybook/**)` 会让 Read 工具拒读；官方说明它对 Grep、Glob 和 `@` 引用是「尽力应用」，不作保证。它也挡不住 Bash 里用 `python`、`cat` 之类绕开的读取。要彻底隔离得开 Claude Code 的 sandbox。数据目录不是 `~/.dsh` 的话把路径改掉。

**Codex 的权限例子**

在 `~/.codex/config.toml` 的 `[mcp_servers.daybook]` 段里加。以下写法在 codex-cli 0.177.4 上能解析，各取值的细节以 Codex 官方配置参考为准：

```toml
[mcp_servers.daybook]
url = "http://127.0.0.1:39217/mcp/codex"
http_headers = { "Authorization" = "Bearer <TOKEN>" }
# 只读工具不问，其余都问
default_tools_approval_mode = "writes"

# 能读正文的只读工具单独设成询问
[mcp_servers.daybook.tools.daybook_get_task]
approval_mode = "prompt"

[mcp_servers.daybook.tools.daybook_list_entries]
approval_mode = "prompt"

[mcp_servers.daybook.tools.daybook_search]
approval_mode = "prompt"
```

不想让 Codex 用某个工具，可以加 `disabled_tools = ["daybook_submit_result"]` 这样的列表。

Codex 的配置参考里有按路径拒读的写法（`default_permissions` 加 `[permissions.<名字>.filesystem]`，路径要写绝对路径，值为 `"deny"`），但没有实测它对 daybook 目录的效果，也不能和 `sandbox_mode` 同时用，要用请自己验证。

**Kimi Code CLI**

在 `~/.kimi-code/config.toml` 里加规则。没匹配任何规则的 MCP 调用默认会询问，所以只需放行不读正文的几个：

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

用 `-y`（Ask When Needed 模式）或 `--auto`（Never Ask 模式）启动时，按官方说明 MCP 调用会自动通过，写入工具也不再询问。想在这些模式下仍然询问，可以加 `decision = "ask"` 的规则（优先级 deny 高于 ask 高于 allow），例如：

```toml
[[permission.rules]]
decision = "ask"
pattern = "mcp__daybook__daybook_create_tasks"
```

规则能不能压过这两种模式，官方文档没写，请自己验证。Kimi 没有查到按目录拒读的文档示例。

WorkBuddy 的工具确认和权限设置没有查到文档，这里不写。

## 常见问题

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| Agent 连不上，curl 报 `Failed to connect` | 开关没开；小程序没在运行；端口被占用 | 看设置页「状态」。没运行就启动小程序，建议打开「登录时自动启动」。 |
| 状态是「端口被占用，请换一个端口并重新生成口令」 | 别的程序（或另一个 daybook 实例）占了端口 | 换端口，重新生成口令，再更新各 Agent 的配置。 |
| 状态是「无法开始监听，换一个端口再试」 | 其他监听错误 | 换个端口。还不行看 `daybook/logs/companion.log` 里的 `mcp.listen-failed`。 |
| 设置页没有「外部 Agent（MCP）」分区 | 跑的还是旧版本 | 更新到 0.1.6 或以上，重启 dsh，再点「重启小窗」。 |
| 没有接入片段，「显示口令」是灰的 | 开关关着 | 先打开开关。 |
| 401 `unauthorized`；Claude Code 显示 `Server rejected the configured Authorization header (HTTP 401)` | 口令缺了、写错了，或者重新生成过；用环境变量时变量没设 | 从设置页重新复制片段，更新配置。 |
| 403 `forbidden` | 请求经过了端口转发、SSH 隧道、反向代理或容器映射，或者地址里用了别的主机名，`Host` 头不是 `127.0.0.1:<端口>` 或 `localhost:<端口>`；或者请求带了 `Origin` 头（比如从浏览器页面发出） | 让客户端直接连 `http://127.0.0.1:<端口>/mcp/<agent>`，对 127.0.0.1 不走代理。日志里 `mcp.auth-failed` 的原因是 `host` 还是 `origin`，可以分辨是哪一种。 |
| 404 `not-found` | 地址最后没有 agent 段、末尾多了 `/`，或 agent 名不在五个之内 | 照片段里的地址写。 |
| 日志里有 405 或 415 | 用 POST 以外的方法发了请求，或 POST 没带 `Content-Type: application/json` | 客户端连接时先发一个 GET、收到 405，是 MCP 规范允许的正常情况，能列出工具就不用管。工具列不出来的话，多半是客户端只支持本地命令（stdio）或旧式 SSE，换成支持 Streamable HTTP 的写法或客户端。 |
| 改了端口之后全都连不上 | 各 Agent 的配置还是旧端口 | 逐个改地址，或重新粘贴片段。 |
| 工具返回「这个工具需要把 daybook 设置里的「Agent 能看到的内容」设为「全部内容」……」 | 「Agent 能看到的内容」是「标题与日程」 | 确实需要的话，在设置里改成「全部内容」。 |
| Agent 说「已创建」，小程序里找不到 | 「先确认」下写入只是建议 | 去「待确认」页确认。 |
| 「直接生效」下有几条没生效 | 重叠（没带 `allowOverlap`）、跨午夜、目标已变化等要你决定的情况 | 去「待确认」页处理。 |
| 「这段对话的待确认建议太多了，请先处理已有的建议」 | 这个 Agent 今天待确认的建议到上限了 | 处理一些，或点「拒绝这段对话的全部建议」。 |
| 复盘或规划时提示已有一个在进行 | 同类生成同时只能有一个 | 让 Agent 先交回结果，或在小程序里取消那一个。 |
| 复盘或规划交回时「模型响应超时」 | 拿到材料后超过 30 分钟没交回 | 重新开始一次。 |
| 工具返回「数据文件无法打开」 | 小程序没能打开数据库 | 看小程序主窗口里的提示和日志；需要时在设置里从导出文件恢复。 |
| Codex 报 `Environment variable DAYBOOK_MCP_TOKEN for MCP server 'daybook' is empty` | Codex 进程拿不到这个环境变量（桌面版常见） | 改用 `http_headers` 明文写法（见 Codex 一节）。 |
| 换回旧构建后小程序提示「数据文件来自更新版本的 daybook，当前版本不能打开」 | 数据库已升级到更新的结构版本 | 换回新构建，或用升级前的导出、目录备份恢复。 |

日志在 `<dsh 数据目录>/daybook/logs/companion.log`，MCP 相关的事件以 `mcp.` 开头：`mcp.listening`、`mcp.listen-failed`、`mcp.stopped`、`mcp.auth-failed`（带原因 `host`、`origin`、`no-token`、`bad-token`）、`mcp.call`（带 Agent、工具名、耗时和结果码）。

## 关闭与撤销

- **暂停接入**：关掉「允许本机 Agent 通过 MCP 连接」。监听停止，已有连接断开，Agent 之后的请求都会连接失败。口令和端口不变，再打开时 Agent 的配置不用改。
- **作废口令**：点「重新生成口令」→「重新生成」。旧口令马上失效，所有 Agent 都要换成新口令。开关关着时也能点，会写出新的口令文件。
- **从各 Agent 里移除**：

  ```bash
  # Claude Code
  claude mcp remove daybook --scope user

  # Codex（也可以直接删掉 config.toml 里的 [mcp_servers.daybook] 段）
  codex mcp remove daybook
  ```

  Kimi Code CLI：在 `/mcp-config` 里删，或删掉 `~/.kimi-code/mcp.json` 里的 `daybook` 一项。已经开着的会话里工具还在，调用会提示已移除，新开会话就好。

  WorkBuddy：在 MCP 配置里删掉 `daybook` 一项，或把它关掉。这一条没有实测。

- **换了口令后更新 Claude Code**：先 `claude mcp remove daybook --scope user`，再运行设置页给出的新命令。不先 remove 直接再 add 会报「MCP server daybook already exists in user config」，口令不会被替换。其他 Agent 改配置文件里 `Authorization` 那一行即可。
- **数据**：Agent 那边留下的会话记录 daybook 删不掉，要在各 Agent 里自己清理。daybook 里那段 Agent 对话记录可以删除，从它创建的任务、时间块和想法会保留。
