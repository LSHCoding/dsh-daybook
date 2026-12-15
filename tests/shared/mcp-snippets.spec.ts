import { describe, expect, it } from 'vitest'
import { MCP_AGENTS } from '../../src/shared/mcp.ts'
import { mcpSnippets, mcpUrl } from '../../src/shared/mcp-snippets.ts'

const TOKEN = 'ab12'.repeat(16)

describe('MCP 接入片段（V0.1.4 design-spec 9）', () => {
  it('地址是 127.0.0.1:<端口>/mcp/<agent>', () => {
    expect(mcpUrl('claude-code', 39217)).toBe('http://127.0.0.1:39217/mcp/claude-code')
    expect(mcpUrl('other', 40000)).toBe('http://127.0.0.1:40000/mcp/other')
  })

  it('Claude Code：命令带 --transport http 和用户级 scope，另给一段 type 为 http 的 JSON', () => {
    const [command, json] = mcpSnippets('claude-code', 39217, TOKEN)
    expect(command).toEqual({
      kind: 'command',
      code: `claude mcp add --scope user --transport http daybook http://127.0.0.1:39217/mcp/claude-code --header "Authorization: Bearer ${TOKEN}"`,
    })
    expect(json?.kind).toBe('add-json')
    expect(JSON.parse(json?.code ?? '')).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:39217/mcp/claude-code',
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
  })

  it('Codex：写 ~/.codex/config.toml 的 mcp_servers.daybook 表，请求头在 http_headers 里', () => {
    expect(mcpSnippets('codex', 41000, TOKEN)).toEqual([{
      kind: 'toml',
      code: `[mcp_servers.daybook]\nurl = "http://127.0.0.1:41000/mcp/codex"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }`,
    }])
  })

  it('Kimi、其他：mcpServers JSON 只有 url 和 headers，路径最后一段不同', () => {
    for (const agent of ['kimi', 'other'] as const) {
      const snippets = mcpSnippets(agent, 39217, TOKEN)
      expect(snippets).toHaveLength(1)
      expect(snippets[0]?.kind).toBe('json')
      expect(JSON.parse(snippets[0]?.code ?? '')).toEqual({
        mcpServers: { daybook: { url: `http://127.0.0.1:39217/mcp/${agent}`, headers: { Authorization: `Bearer ${TOKEN}` } } },
      })
    }
  })

  it('WorkBuddy：同样的 mcpServers JSON，另带 "type": "http"（CodeBuddy 文档建议显式写）', () => {
    const snippets = mcpSnippets('workbuddy', 39217, TOKEN)
    expect(snippets).toHaveLength(1)
    expect(snippets[0]?.kind).toBe('json')
    expect(JSON.parse(snippets[0]?.code ?? '')).toEqual({
      mcpServers: { daybook: { type: 'http', url: 'http://127.0.0.1:39217/mcp/workbuddy', headers: { Authorization: `Bearer ${TOKEN}` } } },
    })
  })

  it('每个 Agent 都有片段，完整口令出现在每一段里，端口随参数变', () => {
    for (const agent of MCP_AGENTS) {
      const snippets = mcpSnippets(agent, 45678, TOKEN)
      expect(snippets.length, agent).toBeGreaterThan(0)
      for (const snippet of snippets) {
        expect(snippet.code, agent).toContain(TOKEN)
        expect(snippet.code, agent).toContain(':45678/mcp/')
      }
    }
  })
})
