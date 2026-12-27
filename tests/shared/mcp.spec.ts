import { describe, expect, it } from 'vitest'
import {
  agentDisplayName, agentHostId, agentOfHostId, agentOfSessionId, agentSessionId, isAgentHostId, isAgentSessionId, isMcpAgent, MCP_AGENTS,
} from '../../src/shared/mcp.ts'

describe('shared/mcp', () => {
  it('Agent 标识固定五个，显示名中英文', () => {
    expect(MCP_AGENTS).toEqual(['claude-code', 'codex', 'kimi', 'workbuddy', 'other'])
    expect(MCP_AGENTS.map(agent => agentDisplayName(agent, 'zh'))).toEqual(['Claude Code', 'Codex', 'Kimi Code CLI', 'WorkBuddy', '其他'])
    expect(MCP_AGENTS.map(agent => agentDisplayName(agent, 'en'))).toEqual(['Claude Code', 'Codex', 'Kimi Code CLI', 'WorkBuddy', 'Other'])
    expect(isMcpAgent('kimi')).toBe(true)
    expect(isMcpAgent('Kimi')).toBe(false)
    expect(isMcpAgent(undefined)).toBe(false)
  })

  it('isAgentSessionId：只看 mcp: 前缀；会话 ID 的拼写与解析', () => {
    expect(isAgentSessionId('mcp:claude-code:2026-12-15')).toBe(true)
    expect(isAgentSessionId('ses_0123')).toBe(false)
    expect(isAgentSessionId('')).toBe(false)
    expect(agentSessionId('codex', '2026-12-15')).toBe('mcp:codex:2026-12-15')
    expect(agentOfSessionId('mcp:codex:2026-12-15')).toBe('codex')
    expect(agentOfSessionId(agentSessionId('dsh', '2026-12-15'))).toBe('dsh')
    expect(agentOfSessionId('mcp:nope:2026-12-15')).toBeNull()
    expect(agentOfSessionId('abc')).toBeNull()
  })

  it('发送目标 agent:<id>', () => {
    expect(agentHostId('kimi')).toBe('agent:kimi')
    expect(isAgentHostId('agent:kimi')).toBe(true)
    expect(isAgentHostId('conn-1')).toBe(false)
    expect(isAgentHostId(undefined)).toBe(false)
    expect(agentOfHostId('agent:kimi')).toBe('kimi')
    expect(agentOfHostId('agent:zzz')).toBeNull()
    expect(agentOfHostId('conn-1')).toBeNull()
  })
})
