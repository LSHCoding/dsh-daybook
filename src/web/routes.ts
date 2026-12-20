// Client ↔ Host 的 /api/dsh-daybook/* 路由（design-spec 4.4，契约在 shared/panel.ts）。改编自 dsh-promptx 的 src/web/routes.ts
// （同一维护者，MIT，它的 D5）。
//
// 第三方插件用不了 dsh 内部的 Typert 远程接口，也不该用 session command（会写 session 日志），所以每条路由单独用
// connection.fetch.register() 注册成精确路径（不支持通配，返回异步的注销函数）：只有 owner 能访问，鉴权由 dsh 的 cookie 完成，
// 桌面版 dsh-app:// 页面的请求也会转发过来。往页面推送用长轮询（GET status?since=<seq>），不用 SSE：桌面版的转发器能否
// 保持长连接没有验证过，长轮询在 dsh-codex-pets、dsh-promptx 里已经在桌面版上用过。
//
// 处理函数一律不抛异常：Host 进程里任何未处理的拒绝都会让整个 dsh 退出（dsh-app-boot 的 fail-loud），而 dsh 的 node:http 桥接
// 对处理函数的拒绝不做兜底。请求格式不对返回 400，业务失败（DaybookError、小程序回的业务错误）返回 409，其他异常返回 500；
// 失败的响应体都是 JSON 且带 ok: false。日志只记路由、错误码和异常类名，请求里的任何内容都不进日志（第 14 节）。

import type { HostLogger } from '../background.ts'
import type { AppLink } from '../link.ts'
import { DaybookError, isErrorCode, type ErrorInfo } from '../shared/errors.ts'
import {
  checkClientState, checkCompanionAction, checkConfigPatch, checkRuntimeAction, parseSessionScopeQuery, parseStatusQuery, routePath,
  STATUS_POLL_TIMEOUT_MS, type CompanionAction, type ConfigFieldError, type DaybookConfig, type RouteName, type RuntimeAction,
  type SessionScopeResponse,
} from '../shared/panel.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, RPC_ERROR, type AppE2eCommand, type AppE2eResult } from '../shared/protocol.ts'
import { RpcError } from '../shared/rpc.ts'
import type { StatusStore } from './status-store.ts'

export type FetchMethod = 'GET' | 'HEAD' | 'POST'

/** dsh-client-connection lib/types/rpc.d.ts 的 ConnectionFetchRoute（0.2.2-rc.1）。 */
export interface FetchRoute {
  readonly path: string
  readonly methods: readonly FetchMethod[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

/** ctx.connection 里用到的部分（同一文件的 HostConnectionFetch.register）。 */
export interface ConnectionLike {
  readonly fetch: { register(route: FetchRoute): () => Promise<void> }
}

export interface RouteDeps {
  store: StatusStore
  /** 小程序的连接：会话芯片的范围摘要要问小程序。 */
  link: Pick<AppLink, 'current'>
  /** 配置页「保存」：已校验、非空的改动写进 dsh 设置（settings.update）。settings 服务不在时抛 daybook/settings/unavailable。 */
  updateConfig: (patch: Partial<DaybookConfig>) => Promise<void>
  /** 配置页和会话芯片的小程序操作。抛 DaybookError 时以 409 返回错误码。 */
  companion: (action: CompanionAction) => Promise<void>
  /** 配置页的「下载 / 重试」「删除运行时」。删除等了 5 秒小程序还在运行时抛 daybook/runtime/app-running。 */
  runtime: (action: RuntimeAction) => Promise<void>
  /**
   * 端到端测试命令（src/web/e2e.ts）。只在 Host 进程的环境变量 DSH_DAYBOOK_E2E=1 时提供（见 isE2eEnabled）；
   * 不提供时 e2e 路由根本不注册（design-spec 4.4、13）。
   */
  e2e?: ((command: AppE2eCommand) => Promise<AppE2eResult>) | undefined
  /** 长轮询最长挂起的时间，测试时调小。默认 STATUS_POLL_TIMEOUT_MS。 */
  pollTimeoutMs?: number | undefined
  /** 会话 ID 到会话链（和工具同一套规则：沿 parentSession 往上）。不提供时只用会话自己。 */
  sessionChain?: ((sessionId: string) => Promise<string[]>) | undefined
  /** 问小程序要范围摘要的超时，测试时调小。 */
  scopeTimeoutMs?: number | undefined
  logger?: Pick<HostLogger, 'warn'> | undefined
}

/**
 * 端到端测试路由的开关。只认 DSH_DAYBOOK_E2E=1：dsh 会把项目目录的 .env 读进 process.env，但拒绝 DSH_ 前缀的变量，
 * 所以克隆下来的仓库里的 .env 打不开测试钩子（同 dsh-promptx D17）。
 */
export function isE2eEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.DSH_DAYBOOK_E2E === '1'
}

/** 请求体上限（字符）。最大的合法请求是端到端命令里的一条记录正文，远小于它。 */
const MAX_BODY_CHARS = 1_000_000

/** 端到端命令名：小写字母开头，可带点和连字符（host.status、call）。 */
const E2E_ACTION_PATTERN = /^[a-z][a-z0-9.-]{0,63}$/

const SILENT: Pick<HostLogger, 'warn'> = {
  warn: () => undefined,
}

/** 每条路由一个对象，调用方逐条注册（host.ts 用 ctx.effect 包住，随子插件注销）。 */
export function buildRoutes(deps: RouteDeps): FetchRoute[] {
  const logger = deps.logger ?? SILENT
  const pollTimeoutMs = deps.pollTimeoutMs ?? STATUS_POLL_TIMEOUT_MS
  const scopeTimeoutMs = deps.scopeTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const routes: FetchRoute[] = [
    route('status', ['GET'], logger, async (request) => {
      const { since, clientId } = parseStatusQuery(new URL(request.url).searchParams)
      // request.signal 在页面断开时中止（dsh 的 node:http 桥接在 res close 时 abort），等待随之结束、计时器清掉。
      const status = await deps.store.waitForChange(since, request.signal, pollTimeoutMs, clientId ?? undefined)
      return json(200, status)
    }),
    route('config', ['POST'], logger, async (request) => {
      const body = await readJsonObject(request)
      onlyKeys(body, ['patch'])
      const checked = checkConfigPatch(body.patch)
      // 不认识的字段整体拒绝：Client 和 Host 随同一个包发布，字段对不上说明有一边写错了，宁可报错也不默默忽略。
      if (checked.unknownKeys.length > 0) throw new BadRequest(checked.unknownKeys[0] === '(root)' ? 'patch' : 'patch: unknown field')
      if (Object.keys(checked.errors).length > 0) return json(400, { ok: false, errors: checked.errors })
      // 页面在没有改动时不提交；万一提交了空改动，也不去碰 profile 文件。
      if (Object.keys(checked.patch).length > 0) await deps.updateConfig(checked.patch)
      return json(200, { ok: true })
    }, { errors: {} satisfies Partial<Record<keyof DaybookConfig, ConfigFieldError>> }),
    route('companion', ['POST'], logger, async (request) => {
      const checked = checkCompanionAction(await readJsonObject(request))
      if (!checked.ok) throw new BadRequest(checked.path)
      await deps.companion(checked.value)
      return json(200, { ok: true })
    }),
    route('runtime', ['POST'], logger, async (request) => {
      const checked = checkRuntimeAction(await readJsonObject(request))
      if (!checked.ok) throw new BadRequest(checked.path)
      await deps.runtime(checked.value)
      return json(200, { ok: true })
    }),
    route('client-state', ['POST'], logger, async (request) => {
      const checked = checkClientState(await readJsonObject(request))
      if (!checked.ok) throw new BadRequest(checked.path)
      const { clientId, locale, visible } = checked.value
      deps.store.touchClient(clientId, visible, locale)
      return json(200, { ok: true })
    }),
    route('session-scope', ['GET'], logger, async (request) => {
      const sessionId = parseSessionScopeQuery(new URL(request.url).searchParams)
      if (sessionId === null) throw new BadRequest('sessionId')
      // 芯片和工具用同一条会话链判定范围：旁支、子代理会话本身没有绑定记录，要看祖先
      let chain = [sessionId]
      if (deps.sessionChain !== undefined) {
        try {
          chain = await deps.sessionChain(sessionId)
        } catch {
          chain = [sessionId]
        }
        if (chain[0] !== sessionId) chain = [sessionId, ...chain]
      }
      return json(200, await sessionScope(deps.link, sessionId, chain, scopeTimeoutMs))
    }),
  ]
  const e2e = deps.e2e
  if (e2e !== undefined) {
    routes.push(route('e2e', ['POST'], logger, async (request) => {
      const body = await readJsonObject(request)
      onlyKeys(body, ['command'])
      return json(200, await e2e(parseE2eCommand(body.command)))
    }))
  }
  return routes
}

/**
 * 会话芯片的范围摘要：问小程序（scope.summary，范围判定在小程序里）。小程序没连着、连接中途断开、或者是不认识这个方法的旧版
 * 小程序时按「没有附加范围」回复（芯片不显示），别的失败照常报错。小程序可能比这个 Host 新，只取认识的字段。
 */
export async function sessionScope(link: Pick<AppLink, 'current'>, sessionId: string, sessionChain: string[], timeoutMs: number): Promise<SessionScopeResponse> {
  const connection = link.current()
  if (connection === null) return { attached: false }
  let raw: unknown
  try {
    raw = await connection.request('scope.summary', { sessionId, sessionChain }, { timeoutMs })
  } catch (error) {
    if (error instanceof RpcError && (error.rpcCode === RPC_ERROR.channelClosed || error.rpcCode === RPC_ERROR.methodNotFound)) {
      return { attached: false }
    }
    throw error
  }
  const summary = projectScopeSummary(raw)
  if (summary === null) throw new Error('malformed scope.summary result')
  return summary
}

/** 只取认识的字段；附加了范围却缺对话记录 ID、范围标签或记录数时返回 null（不显示一枚点了也打不开的芯片）。 */
export function projectScopeSummary(raw: unknown): SessionScopeResponse | null {
  if (!isPlainObject(raw) || typeof raw.attached !== 'boolean') return null
  if (!raw.attached) return { attached: false }
  const { conversationId, scopeLabel, entryCount, mode } = raw
  if (typeof conversationId !== 'string' || conversationId === '' || typeof scopeLabel !== 'string' || scopeLabel === '') return null
  if (typeof entryCount !== 'number' || !Number.isSafeInteger(entryCount) || entryCount < 0) return null
  const summary: SessionScopeResponse = { attached: true, conversationId, scopeLabel, entryCount }
  if (mode === 'materials' || mode === 'scope-only') summary.mode = mode
  return summary
}

/** 请求格式不对。只在这个文件里抛出和捕获，变成 400；message 只放字段位置，不放请求内容。 */
class BadRequest extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BadRequest'
  }
}

/**
 * 包一层：任何异常都变成 JSON 响应。failureExtras 是失败响应里额外带的字段
 * （配置路由带 errors: {}，让响应仍符合 ConfigUpdateResult 的形状）。
 */
function route(
  name: RouteName,
  methods: readonly FetchMethod[],
  logger: Pick<HostLogger, 'warn'>,
  handler: (request: Request) => Promise<Response>,
  failureExtras: Record<string, unknown> = {},
): FetchRoute {
  const path = routePath(name)
  return {
    path,
    methods,
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        return await handler(request)
      } catch (error) {
        const failure = classify(error)
        // 400 是页面发错了请求，不记；其余只记路由名、HTTP 状态、错误码和异常类名（detail 可能比错误码更具体，不记）。
        if (failure.status !== 400) {
          try {
            logger.warn('daybook route %s failed: %d %s (%s)', name, failure.status, failure.info.code, errorKind(error))
          } catch {
            // 日志本身出错也不能让处理函数抛出。
          }
        }
        try {
          return json(failure.status, { ok: false, ...failureExtras, error: failure.info })
        } catch {
          // 连序列化都失败了（不该发生）：仍然给出一个响应。
          return new Response('{"ok":false,"error":{"code":"daybook/internal"}}', { status: 500, headers: JSON_HEADERS })
        }
      }
    },
  }
}

/** 异常 → 状态码和错误信息。小程序回的业务错误按它的错误码（认不出的码归为 internal），detail 只放系统信息。 */
function classify(error: unknown): { status: 400 | 409 | 500; info: ErrorInfo } {
  if (error instanceof BadRequest) return { status: 400, info: { code: 'daybook/invalid-params', detail: error.message } }
  if (error instanceof DaybookError) return { status: 409, info: error.toInfo() }
  if (error instanceof RpcError) {
    if (error.rpcCode === RPC_ERROR.timeout) return { status: 409, info: { code: 'daybook/channel/timeout' } }
    if (error.rpcCode === RPC_ERROR.channelClosed) return { status: 409, info: { code: 'daybook/channel/closed' } }
    if (error.rpcCode === RPC_ERROR.business && isErrorCode(error.info.code)) {
      const { code, detail } = error.info
      return { status: 409, info: detail === undefined ? { code } : { code, detail } }
    }
  }
  return { status: 500, info: { code: 'daybook/internal' } }
}

/** 异常的类名（只认像标识符的短名字，其余写成 Error），日志里用它代替 message。 */
export function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  return /^[A-Za-z][\w.]{0,40}$/.test(error.name) ? error.name : 'Error'
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function json(status: number, body: unknown): Response {
  // 长轮询和动作结果都不能被浏览器或桌面版的转发层缓存。
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await request.text()
  } catch {
    throw new BadRequest('body unreadable')
  }
  if (text.length > MAX_BODY_CHARS) throw new BadRequest('body too large')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new BadRequest('body is not JSON')
  }
  if (!isPlainObject(value)) throw new BadRequest('(root)')
  return value
}

/** 不认识的字段一律拒绝。错误里只写「有多余字段」，不回显字段名（那是请求内容）。 */
function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new BadRequest('unexpected field')
  }
}

/** 端到端命令：{ action, params? }。具体参数由 e2e 处理函数（或小程序的 e2e.run）再校验。 */
function parseE2eCommand(value: unknown): AppE2eCommand {
  if (!isPlainObject(value)) throw new BadRequest('command')
  onlyKeys(value, ['action', 'params'])
  const action = value.action
  if (typeof action !== 'string' || !E2E_ACTION_PATTERN.test(action)) throw new BadRequest('command.action')
  return value.params === undefined ? { action } : { action, params: value.params }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}
