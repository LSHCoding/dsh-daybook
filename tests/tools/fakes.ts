// tests/tools、tests/coach 共用的替身：小程序连接、日志记录器、带生命周期的 tools 服务。

import { Context, Service } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AppConnection, AppLink } from '../../src/link.ts'
import type { HostToAppRequests } from '../../src/shared/protocol.ts'

export interface LogCall {
  level: 'debug' | 'info' | 'warn' | 'error'
  args: unknown[]
}

/** 记录每一次日志调用；text() 把全部参数序列化成一段文字，便于检查哨兵有没有漏进去。 */
export function recordingLogger() {
  const calls: LogCall[] = []
  const method = (level: LogCall['level']) => (...args: unknown[]): void => {
    calls.push({ level, args })
  }
  return {
    calls,
    logger: { debug: method('debug'), info: method('info'), warn: method('warn'), error: method('error') },
    text: (): string => JSON.stringify(calls),
  }
}

export interface RecordedRequest {
  method: string
  params: unknown
  options: { timeoutMs?: number } | undefined
}

export type RequestHandler = (method: keyof HostToAppRequests, params: unknown) => unknown

/** 模拟一条已认证的连接：请求交给 handler，记下每个请求；close() 让 signal 中止。 */
export function fakeConnection(handler: RequestHandler = () => ({})) {
  const controller = new AbortController()
  const requests: RecordedRequest[] = []
  const request = async (method: keyof HostToAppRequests, params: unknown, options?: { timeoutMs?: number }): Promise<unknown> => {
    requests.push({ method, params, options })
    return handler(method, params)
  }
  const connection: AppConnection = {
    id: 1,
    signal: controller.signal,
    app: { appVersion: '0.1.0', appBuild: 'test', instanceId: 'instance-1', pid: 4242 },
    request: request as AppConnection['request'],
    notify: () => {},
  }
  return {
    connection,
    requests,
    close: () => {
      controller.abort()
    },
  }
}

export function fakeLink(connection: AppConnection | null): AppLink {
  return {
    current: () => connection,
    onConnection: () => () => {},
    on: () => () => {},
  }
}

/** 工具执行信息的最小替身：工具体只读 callId、agent、signal。 */
export function fakeExec(options: {
  callId?: string
  agent?: { id: string; session?: { header?: { parentSession?: string; cwd?: string } } }
  signal?: AbortSignal
} = {}): ToolRunContext {
  return {
    callId: options.callId ?? 'call-1',
    signal: options.signal ?? new AbortController().signal,
    ...options.agent === undefined ? {} : { agent: options.agent },
  } as unknown as ToolRunContext
}

/**
 * 带生命周期的 tools 服务替身：register 和真的 ToolsService 一样把注册挂在调用方的 fiber 上
 * （this.ctx 是 cordis 追踪到的调用方 Context），调用方卸载或服务消失时自动注销。
 */
export class FakeTools extends Service {
  static registered = new Map<string, ToolDefinition>()
  static registerCalls = 0

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(definition: ToolDefinition): () => Promise<void> {
    FakeTools.registerCalls += 1
    if (FakeTools.registered.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered`)
    return this.ctx.effect(() => {
      FakeTools.registered.set(definition.name, definition)
      return () => {
        FakeTools.registered.delete(definition.name)
      }
    }, 'fake tools.register()')
  }

  static reset(): void {
    FakeTools.registered.clear()
    FakeTools.registerCalls = 0
  }
}

/** 按名字提供一个任意值的服务（绕开 Context 上的类型声明）。返回撤掉它的函数。 */
export function provideService(ctx: Context, name: string, value: unknown): () => void {
  return ctx.provide(name, value)
}

/** 等 cordis 把挂起的插件启动、卸载跑完。 */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
}

/** dsh-tool-skill 的手势正则（dsh 0.2.2-rc.1，lib/index.js:1108）。 */
export const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g
