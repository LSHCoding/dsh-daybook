// 给 dsh Agent 的五个 daybook_* 工具（design-spec 10.4、X-04）。
//
// 工具体只做一件事：把 { sessionId, sessionChain, callId, args } 转给小程序，范围判定、查询、建议写入全在小程序里做
// （小程序是唯一的数据持有者，D4）。小程序返回后按 schemas.ts 声明的形状投影（D36），给模型的内容用
// <daybook_result> 包住并转义（10.2），材料里的「/技能名」和「</daybook_result>」都不会起作用。
//
// 全部注册在 ctx.inject(['tools'], …) 里：tools 服务不在时不激活，服务被替换或插件卸载时随子插件一起注销。
// 工具体里的异常都会变成失败的工具结果交给模型，不会变成悬空的 Promise；日志只记工具名、错误码和耗时。

import type { Context, Logger } from '@deepseek-ai/cordis'
import { defineTool, type InferValue, type ToolDefinition, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { AppLink } from '../link.ts'
import { isErrorCode } from '../shared/errors.ts'
import { errorMessage } from '../shared/i18n/errors.ts'
import type { Locale } from '../shared/i18n/index.ts'
import { wrapToolResult } from '../shared/materials.ts'
import type { CompanionView } from '../shared/panel.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, RPC_ERROR, type HostToAppRequests } from '../shared/protocol.ts'
import { RpcError } from '../shared/rpc.ts'
import type { ToolName } from '../shared/tools.ts'
import { ProjectionError, projectBySchema } from './projection.ts'
import {
  MATERIALS_OUTPUT, MATERIALS_PARAMETERS, PROPOSE_OUTPUT, PROPOSE_PARAMETERS, SCOPE_OUTPUT, SCOPE_PARAMETERS, SEARCH_OUTPUT,
  SEARCH_PARAMETERS, STATS_OUTPUT, STATS_PARAMETERS, TOOL_DESCRIPTIONS,
} from './schemas.ts'
import { buildSessionChain, createParentLookup, type CallerAgent } from './session-chain.ts'
import { toolText } from './strings.ts'

export { buildSessionChain, buildSessionChainOf, createParentLookup } from './session-chain.ts'
export type { CallerAgent, ParentLookup, SessionHeaderLike } from './session-chain.ts'
export { ProjectionError, projectBySchema, projectToolResult } from './projection.ts'
export {
  MATERIALS_OUTPUT, MATERIALS_PARAMETERS, PROPOSE_OUTPUT, PROPOSE_PARAMETERS, SCOPE_OUTPUT, SCOPE_PARAMETERS, SEARCH_OUTPUT,
  SEARCH_PARAMETERS, STATS_OUTPUT, STATS_PARAMETERS, TOOL_DESCRIPTIONS, TOOL_SCHEMAS,
} from './schemas.ts'
export { TOOL_STRINGS, toolText } from './strings.ts'

/** 工具只记状态和错误（cordis Logger 的子集，测试可以替换）。 */
export type ToolLogger = Pick<Logger, 'debug' | 'info' | 'warn'>

export interface ToolsOptions {
  /** 与小程序的连接；工具只通过它和小程序说话。 */
  link: AppLink
  logger: ToolLogger
  /**
   * dsh 当前的界面语言（dsh 设置里的语言偏好，没有时用页面上报的生效语言），由 Host 核心维护；
   * 还不知道时返回 null，错误说明就中英文都给。
   */
  getLocale: () => Locale | null
  getProtocolMismatch?: () => CompanionView['outdated']
}

type ToolMethod = 'tool.scope' | 'tool.materials' | 'tool.search' | 'tool.stats' | 'tool.propose'
type ToolParams<M extends ToolMethod> = HostToAppRequests[M]['params']
type ToolArgs<M extends ToolMethod> = ToolParams<M>['args']

/**
 * 工具体用到的执行信息：dsh-tools lib/types/contracts.d.ts 的 ToolRunContext 的子集。
 * exec.agent 本来就是可选的（没有 Agent 的调用）；会话头的字段按「可能缺失」读。
 */
export interface ToolCaller {
  readonly callId: string
  readonly agent?: CallerAgent
  /** 调用方的取消信号（ToolRunContext.signal）：取消后不再等小程序的回复。 */
  readonly signal: AbortSignal
}

/** 工具失败时给模型看的说明和写进日志的错误码（日志不带 detail，它可能比错误码更具体）。 */
export interface ToolFailure {
  message: string
  logCode: string
}

function firstLine(text: string | undefined): string | undefined {
  const line = text?.split('\n', 1)[0]?.trim().slice(0, 300)
  return line === undefined || line === '' ? undefined : line
}

/**
 * 小程序给的错误码要进日志和给模型的说明：只放行 daybook/ 开头、由安全字符组成的短串（含更新版小程序新加的码），
 * 其余一律当作 daybook/internal，免得一个畸形的码把任意文字带进日志。
 */
function safeCode(code: string): string {
  return /^daybook\/[\w./-]{1,80}$/.test(code) ? code : 'daybook/internal'
}

/**
 * 把转发失败变成模型看得懂、不带用户内容的说明。业务错误用错误码的文案（shared/i18n/errors.ts）；
 * 只有参数不合格时附上小程序给的 detail（协议约定 detail 只放系统信息，这里是出错的参数位置或取值要求），
 * 模型据此改参数重试。detail 只给模型看，不进日志。
 */
export function describeToolFailure(error: unknown, locale: Locale | null): ToolFailure {
  if (error instanceof ProjectionError) return { message: toolText(locale, 'error.unexpected'), logCode: `unexpected-result at ${error.path}` }
  if (error instanceof RpcError) {
    const info = error.info
    const code = safeCode(info.code)
    if (error.rpcCode === RPC_ERROR.timeout) return { message: toolText(locale, 'error.timeout'), logCode: code }
    if (error.rpcCode === RPC_ERROR.channelClosed) return { message: toolText(locale, 'error.disconnected'), logCode: code }
    // 旧版小程序没有这个方法（插件已更新、小程序还没重启）：提示重启小程序，不说成一般的出错。
    if (error.rpcCode === RPC_ERROR.methodNotFound) return { message: toolText(locale, 'error.unsupported'), logCode: 'method-not-found' }
    if (error.rpcCode === RPC_ERROR.business && isErrorCode(info.code)) {
      const known = info.code
      const detail = known === 'daybook/invalid-params' ? firstLine(info.detail) : undefined
      const message = toolText(locale, 'error.rejected', (l) => {
        const reason = errorMessage(l, { code: known })
        return { reason: detail === undefined ? reason : `${reason}: ${detail}`, code: known }
      })
      return { message, logCode: known }
    }
    // 认不出的错误码（例如更新版小程序新加的）只报出错误码，不附 detail。
    return { message: toolText(locale, 'error.failed', { code }), logCode: `${code} (rpc ${error.rpcCode})` }
  }
  const name = error instanceof Error ? error.name : typeof error
  return { message: toolText(locale, 'error.failed', { code: 'daybook/internal' }), logCode: `daybook/internal (${name})` }
}

/** 给模型的内容：结果 JSON 转义后包进 <daybook_result>（design-spec 10.2）。 */
export function renderToolResult(value: unknown, locale: Locale): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: wrapToolResult(value, locale) }]
}

/** 只转发 schema 里声明过的参数：dsh 的参数根对象是开放的，模型多给的键不往小程序送。 */
function pickDeclared<T extends object>(args: T, parameters: object): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(parameters)) {
    const value: unknown = (args as Record<string, unknown>)[key]
    if (Object.hasOwn(args, key) && value !== undefined) out[key] = value
  }
  return out as T
}

/**
 * 等 work，但 signal 取消时立即放弃等待（调用方按 signal.aborted 判断是取消）。被放弃的 work 之后再失败也不会成为未处理的拒绝。
 * 小程序没有「取消工具调用」的消息：已经发出的请求仍可能被处理，daybook_propose 的建议可能照样进了待确认页
 * （模型下一次调用是新的 callId，幂等键防不住重复），所以 run 在这种情况下给出不同的取消说明。
 */
function abandonOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('daybook tool call aborted'))
    }
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        // RpcError 等原样交给调用方分类；协议层只会以 Error 拒绝，其他值只是兜底。
        reject(error instanceof Error ? error : new Error('daybook tool call failed'))
      },
    )
  })
}

/**
 * 五个工具的定义（不注册）。ctx 用来在调用时查找父会话（agents、sessions、sessionPersistence 服务）。
 * applyTools 用它注册；测试直接调用 execute。
 */
export function createToolDefinitions(ctx: Context, options: ToolsOptions): ToolDefinition[] {
  const { link, logger } = options
  const currentLocale = (): Locale | null => {
    try {
      return options.getLocale()
    } catch {
      return null
    }
  }
  // 给模型的包裹说明只是固定的一句提醒，界面语言未知时用英文（工具说明本身也是英文）。
  const render = (value: unknown) => renderToolResult(value, currentLocale() ?? 'en')

  const run = async <M extends ToolMethod, S extends ValueSchemaSpec>(
    name: ToolName,
    method: M,
    args: ToolArgs<M>,
    output: S,
    caller: ToolCaller,
  ): Promise<InferValue<S>> => {
    const connection = link.current()
    if (connection === null) {
      logger.info('daybook tool %s: companion app not connected', name)
      const locale = currentLocale()
      const proposing = name === 'daybook_propose'
      const mismatch = options.getProtocolMismatch?.() ?? null
      if (mismatch !== null) {
        const hintKey = mismatch === 'host-newer' ? 'error.restartFromMenu' : 'error.upgradePlugin'
        throw new Error(toolText(locale, proposing ? 'error.protocolMismatchPropose' : 'error.protocolMismatchRead', language => ({
          hint: toolText(language, hintKey),
        })))
      }
      throw new Error(toolText(locale, proposing ? 'error.notConnectedPropose' : 'error.notConnectedRead'))
    }
    const started = Date.now()
    let sent = false
    try {
      caller.signal.throwIfAborted()
      // 往上找祖先会话可能要读磁盘上的会话头（stat 也拿到同一个取消信号）；取消时立即放弃等待，不等它自己结束。
      const walk = buildSessionChain(caller.agent, createParentLookup(ctx, caller.signal), caller.signal)
      const sessionChain = await abandonOnAbort(walk, caller.signal)
      // 发请求前必须再看一次取消：走链途中取消的，链可能被截短（漏掉持有范围的祖先，小程序会按未附加范围处理），
      // 请求一旦发出小程序就会处理（daybook_propose 会建出待确认建议），而模型被告知「已取消」。
      caller.signal.throwIfAborted()
      // 泛型 M 下 TypeScript 推不出 HostToAppRequests[M]['params'] 就是 ToolCall<ToolArgs<M>>，这里显式标注。
      const params = { sessionId: sessionChain[0] ?? null, sessionChain, callId: caller.callId, args } as ToolParams<M>
      const pending: Promise<unknown> = connection.request(method, params, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS })
      sent = true
      const raw = await abandonOnAbort(pending, caller.signal)
      const value = projectBySchema(output, raw) as InferValue<S>
      logger.debug('daybook tool %s ok in %d ms', name, Date.now() - started)
      return value
    } catch (error) {
      if (caller.signal.aborted) {
        logger.debug('daybook tool %s cancelled after %d ms', name, Date.now() - started)
        const key = sent && name === 'daybook_propose' ? 'error.cancelledAfterSendPropose' : 'error.cancelled'
        throw new Error(toolText(currentLocale(), key))
      }
      const locale = currentLocale()
      const failure = describeToolFailure(error, locale)
      if (sent && name === 'daybook_propose' && error instanceof RpcError
        && (error.rpcCode === RPC_ERROR.timeout || error.rpcCode === RPC_ERROR.channelClosed)) {
        failure.message = toolText(locale, 'error.proposeResultUnknown')
      }
      logger.warn('daybook tool %s failed after %d ms: %s', name, Date.now() - started, failure.logCode)
      throw new Error(failure.message)
    }
  }

  return [
    defineTool({
      name: 'daybook_scope',
      // 只经 Host 自己的套接字找本机的小程序，不依赖调用绑定的执行主机；不声明会在绑定非本地主机时报 HOST_UNSUPPORTED。
      host: 'independent',
      description: TOOL_DESCRIPTIONS.daybook_scope,
      parameters: SCOPE_PARAMETERS,
      output: { schema: SCOPE_OUTPUT, render: (_args, value) => render(value) },
      isConcurrencySafe: () => true,
      execute: (_args, exec) => run('daybook_scope', 'tool.scope', {}, SCOPE_OUTPUT, exec),
    }),
    defineTool({
      name: 'daybook_materials',
      // 只经 Host 自己的套接字找本机的小程序，不依赖调用绑定的执行主机；不声明会在绑定非本地主机时报 HOST_UNSUPPORTED。
      host: 'independent',
      description: TOOL_DESCRIPTIONS.daybook_materials,
      parameters: MATERIALS_PARAMETERS,
      output: { schema: MATERIALS_OUTPUT, render: (_args, value) => render(value) },
      isConcurrencySafe: () => true,
      execute: (args, exec) => run('daybook_materials', 'tool.materials', pickDeclared(args, MATERIALS_PARAMETERS), MATERIALS_OUTPUT, exec),
    }),
    defineTool({
      name: 'daybook_search',
      // 只经 Host 自己的套接字找本机的小程序，不依赖调用绑定的执行主机；不声明会在绑定非本地主机时报 HOST_UNSUPPORTED。
      host: 'independent',
      description: TOOL_DESCRIPTIONS.daybook_search,
      parameters: SEARCH_PARAMETERS,
      output: { schema: SEARCH_OUTPUT, render: (_args, value) => render(value) },
      isConcurrencySafe: () => true,
      execute: (args, exec) => run('daybook_search', 'tool.search', pickDeclared(args, SEARCH_PARAMETERS), SEARCH_OUTPUT, exec),
    }),
    defineTool({
      name: 'daybook_stats',
      // 只经 Host 自己的套接字找本机的小程序，不依赖调用绑定的执行主机；不声明会在绑定非本地主机时报 HOST_UNSUPPORTED。
      host: 'independent',
      description: TOOL_DESCRIPTIONS.daybook_stats,
      parameters: STATS_PARAMETERS,
      output: { schema: STATS_OUTPUT, render: (_args, value) => render(value) },
      isConcurrencySafe: () => true,
      execute: (_args, exec) => run('daybook_stats', 'tool.stats', {}, STATS_OUTPUT, exec),
    }),
    defineTool({
      name: 'daybook_propose',
      // 只经 Host 自己的套接字找本机的小程序，不依赖调用绑定的执行主机；不声明会在绑定非本地主机时报 HOST_UNSUPPORTED。
      host: 'independent',
      description: TOOL_DESCRIPTIONS.daybook_propose,
      parameters: PROPOSE_PARAMETERS,
      output: { schema: PROPOSE_OUTPUT, render: (_args, value) => render(value) },
      execute: (args, exec) => run('daybook_propose', 'tool.propose', pickDeclared(args, PROPOSE_PARAMETERS), PROPOSE_OUTPUT, exec),
    }),
  ]
}

/**
 * 注册五个 daybook_* 工具（Host 核心在 apply 里调用一次）。注册在 ctx.inject(['tools'], …) 的子插件里，
 * tools 服务不在时不激活，服务消失或插件卸载时工具一起注销；不依赖小程序在线（离线时工具返回可读的错误）。
 */
export function applyTools(ctx: Context, options: ToolsOptions): void {
  ctx.inject(['tools'], (child) => {
    for (const definition of createToolDefinitions(child, options)) {
      try {
        child.tools.register(definition)
      } catch (error) {
        // 例如同名工具已被别的插件注册：只记工具名和错误类型，其余工具照常注册。
        options.logger.warn('daybook tool %s not registered: %s', definition.name, error instanceof Error ? error.name : typeof error)
      }
    }
  })
}
