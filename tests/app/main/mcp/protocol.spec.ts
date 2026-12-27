// MCP 的 JSON-RPC 层（design-spec 12.1）：开场与版本协商、ping、tools/list、tools/call、错误码、通知回 202。
import { describe, expect, it } from 'vitest'
import {
  handleRpc, MCP_PROTOCOL_VERSIONS, negotiateVersion, RPC_INVALID_PARAMS, RPC_INVALID_REQUEST, RPC_METHOD_NOT_FOUND, RPC_PARSE_ERROR,
  type McpProtocolDeps,
} from '../../../../src/app/main/mcp/protocol.ts'
import type { McpToolResult } from '../../../../src/app/main/mcp/tool-kit.ts'
import type { McpAgent } from '../../../../src/shared/mcp.ts'

interface Seen {
  agent: McpAgent
  name: string
  args: Record<string, unknown>
}

function makeDeps(seen: Seen[] = []): McpProtocolDeps<McpAgent> {
  return {
    serverVersion: '9.9.9',
    listTools: () => [{ name: 'daybook_x', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {} }],
    callTool: (agent, name, args): Promise<McpToolResult | null> => {
      seen.push({ agent, name, args })
      if (name === 'missing') return Promise.resolve(null)
      if (name === 'daybook_fail') return Promise.resolve({ content: [{ type: 'text', text: 'nope' }], isError: true })
      return Promise.resolve({ content: [{ type: 'text', text: 'ok' }] })
    },
  }
}

interface RpcJson {
  jsonrpc?: string
  id?: unknown
  result?: { protocolVersion?: string; tools?: Array<{ name: string }>; isError?: boolean }
  error?: { code: number; message: string }
}

async function rpc(message: unknown, deps: McpProtocolDeps<McpAgent> = makeDeps(), agent: McpAgent = 'claude-code'): Promise<{ status: number; json: RpcJson | null }> {
  const reply = await handleRpc(typeof message === 'string' ? message : JSON.stringify(message), agent, deps)
  return { status: reply.status, json: reply.body === null ? null : JSON.parse(reply.body) as RpcJson }
}

describe('initialize', () => {
  it('回 serverInfo、只声明 tools 的 capabilities，版本认识就原样回', async () => {
    for (const version of MCP_PROTOCOL_VERSIONS) {
      const { status, json } = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'c', version: '1' } } })
      expect(status).toBe(200)
      expect(json).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'daybook', version: '9.9.9' } },
      })
    }
  })

  it('客户端的版本不认识（旧的、新的、乱写的）回 2025-11-25', async () => {
    for (const version of ['2024-11-05', '2099-01-01', 'abc']) {
      const { json } = await rpc({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: version } })
      expect(json?.result?.protocolVersion).toBe('2025-11-25')
    }
    expect(negotiateVersion(undefined)).toBe('2025-11-25')
  })

  it('缺 protocolVersion 是 -32602', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json?.error?.code).toBe(RPC_INVALID_PARAMS)
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize' })).json?.error?.code).toBe(RPC_INVALID_PARAMS)
  })
})

describe('通知与响应', () => {
  it('没有 id 的消息（notifications/initialized、cancelled、未知通知）回 202，没有响应体', async () => {
    for (const method of ['notifications/initialized', 'notifications/cancelled', 'notifications/whatever']) {
      expect(await rpc({ jsonrpc: '2.0', method })).toEqual({ status: 202, json: null })
    }
    expect(await rpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).toEqual({ status: 202, json: null })
  })

  it('客户端回的 response（result 或 error）也回 202', async () => {
    expect(await rpc({ jsonrpc: '2.0', id: 3, result: {} })).toEqual({ status: 202, json: null })
    expect(await rpc({ jsonrpc: '2.0', id: 3, error: { code: -1, message: 'x' } })).toEqual({ status: 202, json: null })
  })
})

describe('ping、tools/list', () => {
  it('ping 回空对象，id 原样（数字和字符串都行）', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 7, method: 'ping' })).json).toEqual({ jsonrpc: '2.0', id: 7, result: {} })
    expect((await rpc({ jsonrpc: '2.0', id: 'x-1', method: 'ping' })).json).toEqual({ jsonrpc: '2.0', id: 'x-1', result: {} })
  })

  it('tools/list 给出注册表的描述', async () => {
    const { json } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(json?.result?.tools).toHaveLength(1)
    expect(json?.result?.tools?.[0]?.name).toBe('daybook_x')
  })
})

describe('tools/call', () => {
  it('把 agent、工具名、参数交给注册表；结果原样放进 result', async () => {
    const seen: Seen[] = []
    const { status, json } = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'daybook_x', arguments: { a: 1 } } }, makeDeps(seen), 'kimi')
    expect(status).toBe(200)
    expect(json).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'ok' }] } })
    expect(seen).toEqual([{ agent: 'kimi', name: 'daybook_x', args: { a: 1 } }])
  })

  it('arguments 缺省按 {}', async () => {
    const seen: Seen[] = []
    await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'daybook_x' } }, makeDeps(seen))
    expect(seen[0]?.args).toEqual({})
  })

  it('业务失败走 result.isError，不是 JSON-RPC 错误', async () => {
    const { json } = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'daybook_fail', arguments: {} } })
    expect(json?.error).toBeUndefined()
    expect(json?.result).toEqual({ content: [{ type: 'text', text: 'nope' }], isError: true })
  })

  it('未知工具、name 缺失或类型不对、arguments 不是对象都是 -32602', async () => {
    for (const params of [{ name: 'missing', arguments: {} }, {}, { name: 5 }, { name: 'daybook_x', arguments: [] }, { name: 'daybook_x', arguments: 'a' }, { name: 'daybook_x', arguments: null }]) {
      const { status, json } = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
      expect(status, JSON.stringify(params)).toBe(200)
      expect(json?.error?.code, JSON.stringify(params)).toBe(RPC_INVALID_PARAMS)
    }
  })
})

describe('错误码', () => {
  it('未知方法 -32601（capabilities 里没有的 prompts、resources 也一样）', async () => {
    for (const method of ['nope', 'prompts/list', 'resources/list', 'logging/setLevel', 'completion/complete']) {
      const { json } = await rpc({ jsonrpc: '2.0', id: 1, method })
      expect(json).toMatchObject({ id: 1, error: { code: RPC_METHOD_NOT_FOUND } })
    }
  })

  it('params 不是对象 -32602', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping', params: [1] })).json?.error?.code).toBe(RPC_INVALID_PARAMS)
  })

  it('不是 JSON：-32700，HTTP 400，id 为 null', async () => {
    const { status, json } = await rpc('{"jsonrpc":')
    expect(status).toBe(400)
    expect(json).toMatchObject({ id: null, error: { code: RPC_PARSE_ERROR } })
  })

  it('结构不对：-32600（不是对象、没有 jsonrpc 2.0、id 类型不对、数组批量）', async () => {
    for (const message of ['"x"', 'null', '1', {}, { id: 1, method: 'ping' }, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: null, method: 'ping' },
      { jsonrpc: '2.0', id: {}, method: 'ping' }, { jsonrpc: '2.0', id: 1 }, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]]) {
      const { status, json } = await rpc(message)
      expect(status, JSON.stringify(message)).toBe(400)
      expect(json?.error?.code, JSON.stringify(message)).toBe(RPC_INVALID_REQUEST)
    }
  })
})
