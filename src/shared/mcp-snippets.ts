// 设置页「接入方式」里各 Agent 的配置片段（V0.1.4 design-spec 9）。纯函数：按 Agent、端口、口令生成，界面和测试共用。
// 只写用户级配置；写法来源见 Dev-Docs/V0.1.4/reference/agent-clients.md。口令是十六进制串，不含需要转义的字符，
// 放进 JSON、TOML 时仍用 JSON.stringify 加引号，免得口令格式以后变了把片段写坏。

import type { McpAgent } from './mcp.ts'

/** 片段的种类：命令行、Claude Code 的 add-json 用的 JSON、通用 JSON 配置、Codex 的 TOML。 */
export type McpSnippetKind = 'command' | 'add-json' | 'json' | 'toml'

export interface McpSnippet {
  kind: McpSnippetKind
  code: string
}

/** Agent 连接用的地址，路径最后一段是 Agent 标识（第 7 节）。 */
export function mcpUrl(agent: McpAgent, port: number): string {
  return `http://127.0.0.1:${port}/mcp/${agent}`
}

function bearer(token: string): string {
  return `Bearer ${token}`
}

/**
 * 认 `mcpServers` 的客户端共用的 JSON（Kimi Code CLI、WorkBuddy、其他）。
 * 只有 WorkBuddy 带 `"type": "http"`：它基于 CodeBuddy，CodeBuddy 文档建议显式写 type，WorkBuddy 自己写进 mcp.json 的 HTTP 条目也带着；
 * Kimi 的文档只给了 url + headers，Cursor 等「其他」客户端认不认 type 没有查到出处，这两种保持最通用的写法。
 */
function serversJson(agent: McpAgent, port: number, token: string, withType: boolean): string {
  const type = withType ? '"type": "http", ' : ''
  return `{ "mcpServers": { "daybook": { ${type}"url": ${JSON.stringify(mcpUrl(agent, port))}, "headers": { "Authorization": ${JSON.stringify(bearer(token))} } } } }`
}

export function mcpSnippets(agent: McpAgent, port: number, token: string): McpSnippet[] {
  const url = mcpUrl(agent, port)
  switch (agent) {
    case 'claude-code':
      return [
        // 必须带 --transport http：配置里有 url 没有 type 会被 Claude Code 拒绝
        { kind: 'command', code: `claude mcp add --scope user --transport http daybook ${url} --header ${JSON.stringify(`Authorization: ${bearer(token)}`)}` },
        { kind: 'add-json', code: `{ "type": "http", "url": ${JSON.stringify(url)}, "headers": { "Authorization": ${JSON.stringify(bearer(token))} } }` },
      ]
    case 'codex':
      return [{
        kind: 'toml',
        code: `[mcp_servers.daybook]\nurl = ${JSON.stringify(url)}\nhttp_headers = { "Authorization" = ${JSON.stringify(bearer(token))} }`,
      }]
    case 'workbuddy':
      return [{ kind: 'json', code: serversJson(agent, port, token, true) }]
    case 'kimi':
    case 'other':
      return [{ kind: 'json', code: serversJson(agent, port, token, false) }]
  }
}
