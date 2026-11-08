// Host ↔ 小程序协议的常量（design-spec 6）。方法表在 S7、S9 补齐；改协议要同时改两端和协议测试，并提升 PROTOCOL_VERSION。

export const PROTOCOL_VERSION = 1

/** JSON-RPC 错误码：标准码之外的业务码。 */
export const RPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  protocolMismatch: -32001,
  timeout: -32002,
  channelClosed: -32003,
  business: -32010,
  unauthenticated: -32011,
} as const

/** 小程序写在 <dsh>/daybook/run/companion.json 的发现文件（design-spec 5.4）。 */
export interface DiscoveryFile {
  version: 1
  pid: number
  appVersion: string
  appBuild: string
  protocol: number
  endpoint: string
  dataDir: string
  startedAt: number
  heartbeatAt: number
}
