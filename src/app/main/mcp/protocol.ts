// MCP 的 JSON-RPC 2.0 层（V0.1.4 design-spec 2.1、3.1、10）。手写，不加依赖。只做 tools：
// - initialize：协商 2025-11-25 / 2025-06-18 / 2025-03-26，客户端给的版本不认识时回 2025-11-25；capabilities 只声明 tools；
// - notifications/*（没有 id 的消息）和客户端回来的 response 回 202、没有响应体；
// - ping、tools/list、tools/call；其他方法 -32601；
// - 错误码：-32700 解析失败、-32600 请求结构不对、-32601 方法不存在、-32602 参数不对（含未知工具名，按规范）。
//   工具里的业务失败不走 JSON-RPC 错误，走 result.isError（tools.ts）。
// 不支持 JSON-RPC 批量（2025-06-18 起规范已去掉）：数组按 -32600 回。
// 这里不碰 HTTP 状态之外的传输细节，也不读口令、不写日志（调用日志在 tools.ts）。

import type { McpAgent } from '../../../shared/mcp.ts'
import type { McpHttpReply } from './http.ts'
import type { McpToolResult } from './tool-kit.ts'

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
const LATEST_VERSION = MCP_PROTOCOL_VERSIONS[0]

export const RPC_PARSE_ERROR = -32700
export const RPC_INVALID_REQUEST = -32600
export const RPC_METHOD_NOT_FOUND = -32601
export const RPC_INVALID_PARAMS = -32602

type RpcId = string | number

export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: unknown
  annotations: unknown
  _meta?: Record<string, unknown>
}

export interface McpProtocolDeps {
  serverVersion: string
  listTools: () => McpToolDescriptor[]
  /** 工具名不存在时返回 null（协议层回 -32602）；其余情况返回结果（业务失败带 isError）。 */
  callTool: (agent: McpAgent, name: string, args: Record<string, unknown>) => Promise<McpToolResult | null>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failure(id: RpcId | null, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function reply(status: number, value: unknown): McpHttpReply {
  return { status, body: JSON.stringify(value) }
}

/** 协商协议版本：客户端的版本我们支持就用它，不支持就回我们最新的，由客户端决定要不要继续。 */
export function negotiateVersion(requested: unknown): string {
  return typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : LATEST_VERSION
}

/** 处理一个 HTTP 请求体（JSON-RPC 文本）。不抛错：任何失败都变成一条 JSON-RPC 错误。 */
export async function handleRpc(raw: string, agent: McpAgent, deps: McpProtocolDeps): Promise<McpHttpReply> {
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return reply(400, failure(null, RPC_PARSE_ERROR, 'Parse error'))
  }
  if (!isRecord(message) || message.jsonrpc !== '2.0') return reply(400, failure(null, RPC_INVALID_REQUEST, 'Invalid Request'))

  // 客户端回给服务端的 response（我们不发请求，收到也只是确认）：202
  if (typeof message.method !== 'string') {
    return 'result' in message || 'error' in message ? { status: 202, body: null } : reply(400, failure(null, RPC_INVALID_REQUEST, 'Invalid Request'))
  }
  const { method } = message
  // 通知：没有 id 的消息，不回响应体
  if (!('id' in message)) return { status: 202, body: null }
  const { id } = message
  if (typeof id !== 'string' && typeof id !== 'number') return reply(400, failure(null, RPC_INVALID_REQUEST, 'Invalid Request'))
  const params = message.params
  if (params !== undefined && !isRecord(params)) return reply(200, failure(id, RPC_INVALID_PARAMS, 'Invalid params'))

  switch (method) {
    case 'initialize': {
      if (typeof params?.protocolVersion !== 'string') return reply(200, failure(id, RPC_INVALID_PARAMS, 'Invalid params'))
      return reply(200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: 'daybook', version: deps.serverVersion },
        },
      })
    }
    case 'ping':
      return reply(200, { jsonrpc: '2.0', id, result: {} })
    case 'tools/list':
      return reply(200, { jsonrpc: '2.0', id, result: { tools: deps.listTools() } })
    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments === undefined ? {} : params.arguments
      if (typeof name !== 'string' || !isRecord(args)) return reply(200, failure(id, RPC_INVALID_PARAMS, 'Invalid params'))
      const result = await deps.callTool(agent, name, args)
      if (result === null) return reply(200, failure(id, RPC_INVALID_PARAMS, 'Unknown tool'))
      return reply(200, { jsonrpc: '2.0', id, result })
    }
    default:
      return reply(200, failure(id, RPC_METHOD_NOT_FOUND, 'Method not found'))
  }
}
