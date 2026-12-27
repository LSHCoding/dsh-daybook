// 从小程序开对话：coach.start 的处理函数（design-spec 10.3 第 6、7 步，审查 SEC-12、API G-10，D12）。
//
// 顺序：校验参数 → 确保 <dsh>/daybook/coach 存在（0700）→ sessionController.create → 先请小程序 conversation.bindSession
// → 收到确认后给会话起名，再 prompt()。先绑定再送第一条消息：否则 Agent 第一步调用 daybook_scope 时小程序还查不到这个会话。
// 绑定失败就不 prompt，把小程序给的错误原样交回；prompt 失败报 daybook/coach/prompt-failed，小程序保留记录、
// 重试时带 reuseSessionId 复用这个空白会话（create 不带会话 ID 时每次都新建）。对话记录怎么收尾由小程序按失败阶段决定。
//
// 会话在 Host 端建立并开始运行，不需要 dsh 页面在线。firstMessage 是用户的材料：只转给 dsh，
// 不进日志、不进错误信息；日志只记步骤、错误码和 ID。

import { Buffer } from 'node:buffer'
import { chmod, mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context, Logger } from '@deepseek-ai/cordis'
import type { AppConnection, AppRequestHandler } from '../link.ts'
import { DaybookError, isErrorCode, type ErrorCode } from '../shared/errors.ts'
import { isIdOf } from '../shared/ids.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, RPC_ERROR, type AppToHostRequests } from '../shared/protocol.ts'
import { RpcError } from '../shared/rpc.ts'
import type { ModelInfo } from '../shared/types.ts'
import { v, validate } from '../shared/validate.ts'

/**
 * 用到的 sessionController 方法（dsh-api-session-controller lib/types/index.d.ts 的 SessionController.create、prompt；
 * 请求形状来自同目录 types.d.ts 的 SessionCreateRequest、SessionPromptRequest）。返回值按不可信的形状收窄。
 */
export interface SessionControllerLike {
  create(request: { cwd?: string; sessionId?: string; agentPreset?: string }): Promise<unknown>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  prompt(
    request: {
      requestId: string
      sessionId: string
      mode: 'queue' | 'steer'
      content: ReadonlyArray<{ type: 'text'; text: string }>
      clientTimeZone?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
}

/** dsh-agent-default-model lib/types/index.d.ts 的 AgentDefaultModelConfig.currentSelection（服务名 agentDefaultModel）。 */
interface AgentDefaultModelLike {
  currentSelection(): unknown
}

/** dsh-agent-preset-registry lib/types/index.d.ts 的 AgentPresetRegistry.defaultId（服务名 agentPresets）：没指定预设时用的那个。 */
interface AgentPresetsLike {
  readonly defaultId?: unknown
}

/** dsh-llm lib/types/index.d.ts 的 LlmRuntime.resolveModelInfo（服务名 llm；结果是 LlmResolvedModelInfo，用到 name）。 */
interface LlmLike {
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

export type CoachStartLogger = Pick<Logger, 'info' | 'warn'>

export interface CoachStartDeps {
  /** 插件的 Context：调用时按需取 sessionController、agentDefaultModel、llm（都是可选服务）。 */
  ctx: Context
  /** <dsh>/daybook/coach 的绝对路径；教练会话的工作目录，审批闸门（gate.ts）按它判定。 */
  coachDir: string
  /** 本 Host 的 profile 名，写进对话记录（「在 dsh 里打开」发给它）。 */
  hostProfile: string
  logger: CoachStartLogger
  /** 读模型显示名最多等多久（毫秒）；超时就用模型 ID 当显示名。 */
  modelTimeoutMs?: number
}

type CoachStartParams = AppToHostRequests['coach.start']['params']
type CoachStartResult = AppToHostRequests['coach.start']['result']

/**
 * firstMessage 的上限：8 MiB（UTF-8 字节）。要容得下材料预算上限（MATERIAL_BUDGET.max，40 万估算 token）的最坏情况：
 * estimateTokens 对 CJK 以外的字符按 4 个算 1 token，俄文、希腊文、泰文这类多字节文字每 token 约 8 到 12 字节，
 * 表情等 4 字节字符每 token 16 字节，40 万 token 约 6.4 MB。原来的 2 MiB 只按 CJK、ASCII 取值，预算调高后
 * 预览里没超限的材料发出时会被 Host 拒绝。8 MiB 仍在 16 MiB 的帧上限（MAX_FRAME_BYTES）之内。
 */
export const MAX_FIRST_MESSAGE_BYTES = 8 * 1024 * 1024
/** dsh 的会话 ID（如 session-<uuid>）：只有字母、数字和 . _ : -，没有路径分隔符和空白。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
/**
 * IANA 时区名（Asia/Shanghai、America/Argentina/Buenos_Aires、Etc/GMT+8、UTC）只用到这些字符。
 * 不用 Intl 核对时区是否存在：小程序（Chromium 的 ICU）和 Host（Node 的 ICU）认识的时区可能不完全一样。
 */
const TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/
const MODEL_INFO_TIMEOUT_MS = 5_000
/** 会话标题的上限（UTF-8 字节），和 dsh-session-title 自己截断的长度一致。 */
const MAX_TITLE_BYTES = 80
const FALLBACK_TITLE = 'daybook'
/** 能进日志、能当 detail 回给小程序的简短标识：错误码、errno、异常类名、参数名。 */
const SAFE_TAG = /^[\w./:-]{1,80}$/

const PARAMS_CHECK = v.object({
  conversationId: v.test(value => isIdOf('conversation', value)),
  firstMessage: v.test(value => typeof value === 'string' && value.trim() !== '' && Buffer.byteLength(value, 'utf8') <= MAX_FIRST_MESSAGE_BYTES),
  requestId: v.string({ min: 1, max: 100 }),
  reuseSessionId: v.optional(v.string({ pattern: SESSION_ID_PATTERN })),
  clientTimeZone: v.string({ pattern: TIME_ZONE_PATTERN }),
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** cordis 的 ctx.get 对没有类型声明的服务返回 any；统一转成 unknown，由调用处按用到的方法收窄（同 dsh-promptx）。 */
function optionalService(ctx: Context, name: string): unknown {
  return (ctx.get as (name: string) => unknown)(name)
}

/**
 * 异常的简短标识，用作 detail 和日志：dsh RemoteError 的 code（如 session/conflict）、Node 的 errno（如 EACCES），
 * 否则是异常类名。不取 message：dsh 的错误信息可能带上请求里的内容。
 */
function errorTag(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string' && SAFE_TAG.test(error.code)) return error.code
  if (error instanceof Error) return error.name
  return typeof error
}

/** 小程序回的错误（绑定失败）原样交回；认不出的错误码按开对话失败处理。 */
function appError(error: unknown): DaybookError {
  if (error instanceof RpcError && isErrorCode(error.info.code)) return new DaybookError(error.info.code, error.info.detail)
  return new DaybookError('daybook/conversation/start-failed')
}

async function ensureCoachDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // mkdir 的 mode 只作用于新建的目录；已有目录权限更宽时收紧（design-spec 5.1、D42）。Windows 上 chmod 只改只读位，跳过。
  if (process.platform !== 'win32') await chmod(dir, 0o700)
}

/** 最多等 ms 毫秒；超时、同步抛出或拒绝都返回 undefined。被放弃的 Promise 之后再失败也不会成为未处理的拒绝。 */
async function settleWithin<T>(start: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work = start().then(value => value, () => undefined)
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, ms, undefined)
      // 计时器不应阻止进程退出。根 tsconfig 同时带 DOM 类型，setTimeout 的返回类型可能被推成 number，所以按可选方法调用。
      ;(timer as { unref?: () => void }).unref?.()
    })
    return await Promise.race([work, timeout])
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 建会话时要不要指定预设。坑：dsh 0.3.0-rc.3 起 Chat 模式只放行网页搜索和抓取，用户把它设成默认模式时教练会话一个
 * daybook_* 工具都拿不到，这时改用 Standard。其他模式（包括用户自己的）照用户的来。
 */
function coachPreset(ctx: Context): { agentPreset?: string } {
  const presets = optionalService(ctx, 'agentPresets') as AgentPresetsLike | undefined
  return presets?.defaultId === 'chat' ? { agentPreset: 'standard' } : {}
}

/** 会话标题：第一条消息里的开场问题（第一行是 /daybook-coach 手势），合并空白、截到 dsh 的上限。 */
function coachTitle(firstMessage: string): string {
  const line = firstMessage.split('\n').find(text => text.trim() !== '' && !text.startsWith('/')) ?? ''
  let title = ''
  let bytes = 0
  for (const char of line.replace(/\s+/g, ' ').trim()) {
    bytes += Buffer.byteLength(char)
    if (bytes > MAX_TITLE_BYTES) break
    title += char
  }
  return title === '' ? FALLBACK_TITLE : title
}

/** 当前默认模型（provider、model、显示名）；没有模型服务时为 null。显示名取不到时用模型 ID。不抛异常。 */
async function describeModel(ctx: Context, signal: AbortSignal, timeoutMs: number): Promise<ModelInfo | null> {
  let selection: unknown
  try {
    selection = (optionalService(ctx, 'agentDefaultModel') as AgentDefaultModelLike | undefined)?.currentSelection()
  } catch {
    return null
  }
  if (!isRecord(selection) || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
  const provider = selection.provider
  const model = selection.model
  const llm = optionalService(ctx, 'llm') as LlmLike | undefined
  const resolved = llm === undefined ? undefined : await settleWithin(() => llm.resolveModelInfo(provider, model, signal), timeoutMs)
  const name = isRecord(resolved) && typeof resolved.name === 'string' && resolved.name !== '' ? resolved.name : model
  return { provider, model, name }
}

/**
 * 创建 coach.start 的处理函数（Host 核心把它登记到小程序请求的处理表里）。处理函数只抛 DaybookError，
 * 由协议层以业务错误回复；参数按不可信输入校验。
 */
export function createCoachStartHandler(deps: CoachStartDeps): AppRequestHandler<'coach.start'> {
  if (!isAbsolute(deps.coachDir)) throw new TypeError('coachDir must be an absolute path')
  const { ctx, coachDir, hostProfile, logger } = deps
  const modelTimeoutMs = deps.modelTimeoutMs ?? MODEL_INFO_TIMEOUT_MS

  /**
   * 记日志并造出回给小程序的错误。日志只带步骤、错误码、对话记录 ID，以及 Host 自己得出的简短标识
   * （系统错误码、异常类名、出错的参数名）；小程序回的 detail（loggable 为 false）不进日志。
   */
  const fail = (
    step: string,
    code: ErrorCode,
    detail: string | undefined,
    conversationId: string | null,
    loggable = true,
  ): DaybookError => {
    const tag = loggable && detail !== undefined && SAFE_TAG.test(detail) ? detail : '-'
    logger.warn('coach.start failed at %s: %s [%s] (conversation %s)', step, code, tag, conversationId ?? '-')
    return new DaybookError(code, detail)
  }

  return async (params: CoachStartParams, connection: AppConnection): Promise<CoachStartResult> => {
    const bad = validate(PARAMS_CHECK, params)
    // 参数不合格时不记 conversationId：它还没通过校验，可能是任意内容。
    if (bad !== null) throw fail('validate', 'daybook/invalid-params', bad, null)
    const { conversationId, firstMessage, requestId, reuseSessionId, clientTimeZone } = params
    // requestId 由对话记录 ID 推出：重试时不变，dsh 按它对第一条消息去重（10.3 第 7 步）。
    if (requestId !== `daybook-${conversationId}`) throw fail('validate', 'daybook/invalid-params', 'requestId', conversationId)

    const controller = optionalService(ctx, 'sessionController') as SessionControllerLike | undefined
    if (controller === undefined) throw fail('service', 'daybook/coach/unavailable', undefined, conversationId)
    if (connection.signal.aborted) throw fail('connection', 'daybook/channel/closed', undefined, conversationId)

    try {
      await ensureCoachDir(coachDir)
    } catch (error) {
      throw fail('coach-dir', 'daybook/coach/create-failed', errorTag(error), conversationId)
    }

    let sessionId: string
    try {
      const request = { cwd: coachDir, ...reuseSessionId === undefined ? {} : { sessionId: reuseSessionId }, ...coachPreset(ctx) }
      const created = await controller.create(request)
      if (!isRecord(created) || typeof created.sessionId !== 'string' || created.sessionId === '') throw new TypeError('no session id')
      // 指定的空白会话已经不能复用时，dsh 会另建一个会话、返回不同的 ID；绑定时由小程序判断接不接受（审查 SEC-12）。
      sessionId = created.sessionId
    } catch (error) {
      throw fail('create', 'daybook/coach/create-failed', errorTag(error), conversationId)
    }

    const model = await describeModel(ctx, connection.signal, modelTimeoutMs)

    try {
      const binding = { conversationId, sessionId, hostProfile, model }
      await connection.request('conversation.bindSession', binding, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS })
    } catch (error) {
      // 绑定失败就不 prompt：小程序会删掉这条还没绑定的对话记录（10.3 第 7 步），错误原样交回给它。
      // 超时、连接断开：Host 确定自己没有 prompt，第一条消息没发出。回明确的失败，不把通道错误码原样转交，
      // 否则小程序把 channel/timeout 当成「结果不明」，记录改成 unknown、不能重试；绑定若最终写进了记录，
      // 小程序会保留 starting 和会话 ID，带 reuseSessionId 重试能复用这个空白会话。
      if (error instanceof RpcError && (error.rpcCode === RPC_ERROR.timeout || error.rpcCode === RPC_ERROR.channelClosed)) {
        throw fail('bind', 'daybook/conversation/start-failed', 'bind-timeout', conversationId)
      }
      const appFailure = appError(error)
      throw fail('bind', appFailure.code, appFailure.detail, conversationId, false)
    }

    try {
      // 必须在第一句话之前起好名。坑：会话没有标题时 dsh 会拿第一句话去请求模型起标题，0.4 起那个请求优先发给 DeepSeek，
      // 和会话用的是哪家无关；问题和材料就到了「将发送给」没写的那一家（红线 4）。
      // dsh 会拒绝规范化之后为空的标题（例如问题的第一行只有零宽空格），这时换成固定的名字。
      await controller.rename({ sessionId, title: coachTitle(firstMessage) })
        .catch(() => controller.rename({ sessionId, title: FALLBACK_TITLE }))
    } catch (error) {
      logger.warn('coach session %s not renamed [%s]', sessionId, errorTag(error))
    }

    try {
      await controller.prompt(
        { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: firstMessage }], clientTimeZone },
        connection.signal,
      )
    } catch (error) {
      throw fail('prompt', 'daybook/coach/prompt-failed', errorTag(error), conversationId)
    }

    logger.info('coach.start ok: conversation %s, session %s', conversationId, sessionId)
    return { sessionId, model }
  }
}
