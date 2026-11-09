// Host 内部契约：与小程序的连接。companion 的 socket 客户端实现 AppLink；工具（tools/）、教练（coach/）、
// 模型生成（llm/）、页面路由（web/）都只通过它和小程序说话，互相不 import 对方的实现。
//
// 每条完成双向认证的连接是一个 AppConnection。连接断开时 signal 中止：在它上面发起的请求全部失败，
// 绑定在它上面的生成任务要立即中止（design-spec 10.10）；小程序发来的请求，处理函数拿到的是发起请求的那条连接，
// 所以 gen.event 只会推回发起任务的连接（第 6 节「只接受发起该 jobId 的那条连接发来的事件」的另一半）。

import type { AppToHostNotifications, AppToHostRequests, HostToAppNotifications, HostToAppRequests } from './shared/protocol.ts'

export interface AppConnection {
  /** 连接序号，每建立一条新连接加一。 */
  readonly id: number
  /** 连接断开时中止。 */
  readonly signal: AbortSignal
  /** 握手时小程序报告的版本信息。 */
  readonly app: { appVersion: string; appBuild: string; instanceId: string; pid: number | null }
  /** 向小程序发请求。连接已断开时以 RpcError（daybook/channel/closed）拒绝。 */
  request<M extends keyof HostToAppRequests>(
    method: M,
    params: HostToAppRequests[M]['params'],
    options?: { timeoutMs?: number },
  ): Promise<HostToAppRequests[M]['result']>
  /** 发通知；连接已断开时静默丢弃。 */
  notify<M extends keyof HostToAppNotifications>(method: M, params: HostToAppNotifications[M]): void
}

/**
 * 小程序发给 Host 的请求的处理函数。params 来自小程序，按不可信输入对待，处理函数自己校验；
 * 抛 DaybookError 时以业务错误回复。
 */
export type AppRequestHandler<M extends keyof AppToHostRequests> = (
  params: AppToHostRequests[M]['params'],
  connection: AppConnection,
) => Promise<AppToHostRequests[M]['result']>

export type AppRequestHandlers = { [M in keyof AppToHostRequests]: AppRequestHandler<M> }

export interface AppLink {
  /** 当前已认证的连接；没有时为 null。 */
  current(): AppConnection | null
  /** 连接建立（拿到新连接）或断开（拿到 null）时调用。返回取消订阅的函数。 */
  onConnection(listener: (connection: AppConnection | null) => void): () => void
  /** 订阅小程序推来的通知。返回取消订阅的函数。 */
  on<M extends keyof AppToHostNotifications>(
    method: M,
    listener: (params: AppToHostNotifications[M], connection: AppConnection) => void,
  ): () => void
}
