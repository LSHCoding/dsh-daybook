// 和内置 Agent 说话：小程序的 agent.send / agent.cancel 和推回去的 agent.event（V0.1.9 design-spec 1、3，协议版本 3）。
// 接法照 Dev-Docs/V0.1.9/reference/dsh-trial-2.md；合并推送、计时器和异常兜底照 llm/gen.ts。
//
// 一天的对话（chatId）对应一个 dsh 会话，一句话是一轮（round），事件带着它属于页面上的哪一段（talkId）：
// - 同一段对话同时只有一轮算数。又说了一句、按了停、小程序断开，旧的一轮马上作废，之后它的什么都不推。
//   dsh 那边用 agent.cancel 停：sessionController.cancel 不清排队的话，刚发出十几毫秒内停不掉，那句话会照样跑完（实测）。
// - 一段对话里的几次 agent.send 排成一队：上一句可能还在建会话、挂工具。轮到时已经作废的就不再发给模型，只把会话 ID 交回去。
// - 事件只推给发起这一轮的那条连接。从 dsh 的 follow 流里读，按「自己这句话被哪一轮领走」（agent/inbox/claimed）认轮次，
//   用户同时在 dsh 页面里往这个会话说话也不会混进来。
//
// 顺序：建会话或恢复会话 → 停掉正在跑的 → 换提示词 → 接上工具 → 选模型 → 开始收帧 → 发这句话。
// 日志只记对话 ID、步骤、错误码、耗时和字数；系统提示词、用户的话、口令不进日志和错误信息。

import { chmod, mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AppConnection, AppRequestHandler } from '../link.ts'
import { classifyFailure } from '../llm/chunks.ts'
import { defaultTimers, GEN_DELTA_FLUSH_MS, GEN_MAX_OUTPUT_CHARS, GEN_MAX_PROMPT_CHARS } from '../llm/gen.ts'
import { lookupModelName, type ModelNameLookup } from '../llm/model-name.ts'
import { askReasoning } from '../llm/reasoning.ts'
import { chooseModel, PICK_PARAMS, pickedError, settleEffort } from '../llm/selection.ts'
import type { GenDefaultModel, GenLlm, GenLogger, GenModelSelection, GenTimers, ModelLookup } from '../llm/types.ts'
import { DaybookError, isErrorCode, type ErrorInfo } from '../shared/errors.ts'
import type { AgentEvent, AgentSendParams, ModelRequest } from '../shared/protocol.ts'
import type { TokenUsage } from '../shared/types.ts'
import { v, validate } from '../shared/validate.ts'
import { createConverter, type AgentSignal } from './convert.ts'
import {
  errorTag, isRecord, PRESET_ID, serviceOf,
  type AgentLike, type ChatControllerLike, type WorkspacesLike,
} from './dsh.ts'
import type { ChatSessions } from './sessions.ts'

/** dsh 侧栏里的分组名。 */
const WORKSPACE_TITLE = 'daybook'
/** dsh 的会话标题最多 80 字节（dsh-base 的 cordis.patch.yml）。 */
const MAX_TITLE_BYTES = 80
/** 只在想、在写工具的参数，没有正文时，最多隔这么久推一次（正文照旧）：小程序 60 秒没动静就当没有回应。 */
const HEARTBEAT_MS = 20_000

const TALK_ID = v.string({ pattern: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/ })
const SESSION_ID = v.string({ pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/ })
const SEND_PARAMS = v.object({
  talkId: TALK_ID,
  chatId: TALK_ID,
  round: v.number({ integer: true, min: 0 }),
  requestId: v.string({ min: 1, max: 200 }),
  sessionId: v.optional(SESSION_ID),
  title: v.string({ max: 1_000 }),
  system: v.string({ min: 1, max: GEN_MAX_PROMPT_CHARS }),
  text: v.test(value => typeof value === 'string' && value.trim() !== '' && value.length <= GEN_MAX_PROMPT_CHARS),
  clientTimeZone: v.string({ pattern: /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/ }),
  reasoning: v.literal('off', 'low', 'default'),
  // 不写的话会被悄悄放过（exact: false），用户选的就不起作用了。
  pick: v.optional(PICK_PARAMS),
  mcp: v.object({
    // 只认本机：口令不能发到别处去。
    url: v.string({ pattern: /^http:\/\/127\.0\.0\.1:\d{1,5}\/[\w./~%:-]{0,300}$/ }),
    token: v.string({ pattern: /^[\w.~+/=-]{16,512}$/ }),
  }, { exact: false }),
}, { exact: false })
const CANCEL_PARAMS = v.object({ talkId: TALK_ID }, { exact: false })

interface Round {
  readonly talkId: string
  readonly chatId: string
  readonly round: number
  readonly requestId: string
  readonly connection: AppConnection
  readonly pick: ModelRequest | undefined
  /** 停掉收帧。 */
  readonly controller: AbortController
  readonly startedAt: number
  ended: boolean
  /** 建好、恢复好之后才有；作废时用它停 dsh 那边。 */
  agent: AgentLike | null
  /** 这句话被 dsh 的第几轮领走；还没领走时是 null。 */
  turn: number | null
  /** 前面几次模型请求说完的正文，和正在说的这一段。 */
  said: string[]
  saying: string
  usage: TokenUsage[]
  /** 有一次请求没报用量：合计就不知道了。 */
  usageUnknown: boolean
  selection: GenModelSelection | null
  name: ModelNameLookup | null
  frames: AsyncIterator<unknown> | null
  lastPushAt: number
  flushTimer: unknown
}

export interface AgentServiceOptions {
  ctx: Context
  /** daybook 自己的目录，当会话的工作目录和 dsh 侧栏里的分组。 */
  agentDir: string
  sessions: ChatSessions
  getLlm: () => GenLlm | undefined
  getDefaultModel: () => GenDefaultModel | undefined
  /** dsh 里能选的模型：核对用户选的。 */
  models: ModelLookup
  logger: GenLogger
  timers?: GenTimers
}

export interface AgentService {
  readonly handlers: {
    readonly 'agent.send': AppRequestHandler<'agent.send'>
    readonly 'agent.cancel': AppRequestHandler<'agent.cancel'>
  }
  /** dsh 领走了一句话（agent/inbox/claimed）：第几轮由它定。 */
  claimed(requestId: string, turn: number): void
  /** 一句话还没领走就被丢掉（用户在 dsh 页面里删了排队的话）。 */
  discarded(requestId: string): void
  /** 静默停掉全部（插件卸载）。 */
  abortAll(): void
}

export function createAgentService(options: AgentServiceOptions): AgentService {
  if (!isAbsolute(options.agentDir)) throw new TypeError('agentDir must be an absolute path')
  const { ctx, sessions, logger } = options
  const timers = options.timers ?? defaultTimers
  /** 每个对话（chatId）当前算数的那一轮。 */
  const rounds = new Map<string, Round>()
  /** 每个对话的 agent.send 排成一队。 */
  const queues = new Map<string, Promise<unknown>>()
  /** 建好的会话：小程序没等到回复（断开、又说了一句）时不重复建。 */
  const known = new Map<string, string>()
  const watched = new WeakSet<AbortSignal>()

  // ───────────────────────────── 请求处理 ─────────────────────────────

  function send(params: AgentSendParams, connection: AppConnection): Promise<{ sessionId: string }> {
    // params 来自小程序，按不可信输入校验；错误里只带出错的路径，不带值。
    const bad = validate(SEND_PARAMS, params)
    if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
    if (connection.signal.aborted) throw new DaybookError('daybook/channel/closed')
    const { talkId, chatId } = params
    const previous = rounds.get(chatId)
    if (previous !== undefined) stop(previous, 'superseded')
    const round: Round = {
      talkId,
      chatId,
      round: params.round,
      requestId: params.requestId,
      connection,
      pick: params.pick,
      controller: new AbortController(),
      startedAt: Date.now(),
      ended: false,
      agent: null,
      turn: null,
      said: [],
      saying: '',
      usage: [],
      usageUnknown: false,
      selection: null,
      name: null,
      frames: null,
      lastPushAt: performance.now(),
      flushTimer: undefined,
    }
    rounds.set(chatId, round)
    watch(connection)
    const result = (queues.get(chatId) ?? Promise.resolve()).then(() => begin(round, params)).catch((error: unknown) => {
      // 做到一半被停掉（收帧、发送被中止）不算失败，会话已经有了就把它交回去。
      const sessionId = known.get(chatId)
      if (round.ended && sessionId !== undefined) return { sessionId }
      // 没发出去：错误由这次回复带回，不再另推事件。
      finish(round)
      const failure = refusal(error, params.pick)
      logOutcome(round, failure.code, failure.detail)
      throw failure
    })
    const settled: Promise<unknown> = result.catch(() => undefined).finally(() => {
      if (queues.get(chatId) === settled) queues.delete(chatId)
    })
    queues.set(chatId, settled)
    return result
  }

  function cancel(params: { talkId: string }, connection: AppConnection): Record<string, never> {
    const bad = validate(CANCEL_PARAMS, params)
    if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
    const round = [...rounds.values()].find(one => one.talkId === params.talkId)
    // 只能停自己发起的；没有在跑的什么也不做。
    if (round !== undefined && round.connection.id === connection.id) stop(round, 'cancelled')
    return {}
  }

  async function begin(round: Round, params: AgentSendParams): Promise<{ sessionId: string }> {
    const controller = serviceOf(ctx, 'sessionController')
    const workspaces = serviceOf(ctx, 'workspaceRegistry')
    if (controller === undefined || workspaces === undefined) throw new DaybookError('daybook/agent/unavailable', 'services')
    const llm = options.getLlm()
    if (llm === undefined) throw new DaybookError('daybook/llm/no-model')
    // 选的用不了了要在这里就说：等 dsh 报错的话，这句话已经进了它的历史，换个模型再说就重复了。
    const chosen = chooseModel(params.pick, options.models.get(), options.getDefaultModel(), llm)

    // 自己记着的更新：上次重建过、可小程序没等到回复时，它给的还是旧的。
    const wanted = known.get(round.chatId) ?? params.sessionId
    if (isEnded(round)) {
      if (wanted !== undefined) return { sessionId: wanted }
      if (round.connection.signal.aborted) throw new DaybookError('daybook/channel/closed')
      // 第一句还没建会话就又说了一句：照样建好，把会话 ID 交回去，下一句接着用它。
    }
    const existing = wanted === undefined ? null : await resume(controller, workspaces, wanted)
    const agent = existing ?? await create(controller, workspaces, params.title)
    const sessionId = agent.id
    known.set(round.chatId, sessionId)
    if (isEnded(round)) return { sessionId }
    round.agent = agent
    // 上一轮，或者用户正在 dsh 页面里让它说的。要赶在换工具之前：换的时候跑到一半的调用会失败。
    agent.cancel({ kind: 'user' })
    sessions.setPrompt(sessionId, params.system)
    await sessions.mount(sessionId, params.mcp, round.connection.id)
    const reasoning = options.models.reasoning(chosen) ?? await askReasoning(llm, chosen, timers)
    round.selection = settleEffort(chosen, params.pick, reasoning, params.reasoning)
    if (isEnded(round)) {
      // 挂工具的时候连接断了：断开时要卸的那一次可能赶在挂好之前。
      if (round.connection.signal.aborted) sessions.unmountOwnedBy(round.connection.id)
      return { sessionId }
    }
    // 每次都选：没选过的旧会话会停在它上次用的模型上，不跟着用户在 dsh 里的默认走。只影响这个会话。
    agent.model.select(round.selection)
    round.name = lookupModelName(llm, round.selection.provider, round.selection.model, timers)

    // 先接上再发，开头的几帧才不会漏。第一帧是快照。
    const frames = controller.follow(
      { address: { kind: 'session', sessionId }, assistantStream: true, maxMessages: 1 },
      round.controller.signal,
    )[Symbol.asyncIterator]()
    round.frames = frames
    await frames.next()
    if (isEnded(round)) return { sessionId }
    await controller.prompt(
      { requestId: params.requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: params.text }], clientTimeZone: params.clientTimeZone },
      round.controller.signal,
    )
    if (isEnded(round)) {
      // 正在发的时候被停：stop 里的那次 cancel 可能赶在这句话进队之前。
      agent.cancel({ kind: 'user' })
      return { sessionId }
    }
    // 回复在微任务里发出，读流推迟到下一个宏任务：小程序先知道会话 ID，再收到事件（同 llm/gen.ts）。
    timers.setTimeout(() => {
      consume(round, frames).catch((error: unknown) => {
        guard('agent stream', () => {
          fail(round, { code: 'daybook/host/unavailable', detail: errorTag(error) })
        })
      })
    }, 0)
    return { sessionId }
  }

  // ───────────────────────────── 会话 ─────────────────────────────

  /**
   * 接着用已有的会话；会话没了、正被别的 dsh 占着、是更新的 dsh 写的、或者不是 daybook 预设的，返回 null（由调用方重建）。
   * 占着：会话存在 <DSH_HOME>/sessions，各 profile 共用，谁先打开谁有写锁，直到那个 dsh 退出都不放。小程序重启后
   * 不记得会话是哪个 profile 建的，换了发送目标就会拿着旧 ID 来问；等不来锁，另建一个才能接着说。
   */
  async function resume(controller: ChatControllerLike, workspaces: WorkspacesLike, sessionId: string): Promise<AgentLike | null> {
    // 归档着发的话会被 dsh 静默丢掉。
    await workspaces.unarchiveSession(sessionId)
    // dsh 重启后会话还没恢复：这里恢复，agent/created 的监听结束后才返回。
    const found = await controller.resolveAgent(sessionId)
    if ('error' in found) {
      const tag = errorTag(found.error)
      if (tag === 'session/not-found' || tag === 'session/writer-held' || isFromNewerDsh(found.error)) return null
      throw new DaybookError('daybook/host/unavailable', tag)
    }
    return sessions.get(sessionId)
  }

  async function create(controller: ChatControllerLike, workspaces: WorkspacesLike, title: string): Promise<AgentLike> {
    let sessionId: string
    try {
      await mkdir(options.agentDir, { recursive: true, mode: 0o700 })
      // mkdir 的 mode 只作用于新建的目录（同 coach/start.ts）。
      if (process.platform !== 'win32') await chmod(options.agentDir, 0o700)
      const workspace = await workspaces.create(options.agentDir, WORKSPACE_TITLE)
      const created = await controller.create({ workspaceId: workspace.id, agentPreset: PRESET_ID })
      if (!isRecord(created) || typeof created.sessionId !== 'string' || created.sessionId === '') throw new TypeError('no session id')
      sessionId = created.sessionId
    } catch (error) {
      const tag = errorTag(error)
      throw new DaybookError(tag.startsWith('agent-preset/') ? 'daybook/agent/unavailable' : 'daybook/coach/create-failed', tag)
    }
    const name = clipTitle(title)
    if (name !== '') {
      try {
        // 在第一句话之前改名，dsh 就不会为了起标题多请求一次模型。
        await controller.rename({ sessionId, title: name })
      } catch (error) {
        log('warn', 'agent session %s not renamed [%s]', sessionId, errorTag(error))
      }
    }
    const agent = await sessions.get(sessionId)
    if (agent === null) throw new DaybookError('daybook/agent/unavailable', 'preset')
    log('info', 'agent session %s created', sessionId)
    return agent
  }

  // ───────────────────────────── 读流 ─────────────────────────────

  async function consume(round: Round, frames: AsyncIterator<unknown>): Promise<void> {
    const convert = createConverter(turn => turn === round.turn)
    for (;;) {
      if (isEnded(round)) return
      const next = await frames.next()
      if (isEnded(round)) return
      if (next.done === true) throw new DaybookError('daybook/host/unavailable')
      for (const signal of convert(next.value)) {
        if (signal.type === 'end') {
          await settle(round, signal.error)
          return
        }
        apply(round, signal)
        if (isEnded(round)) return
      }
    }
  }

  function apply(round: Round, signal: Exclude<AgentSignal, { type: 'end' }>): void {
    switch (signal.type) {
      case 'text':
        round.saying += signal.delta
        // 防适配器失控：全文要装进一帧（同 llm/gen.ts）。
        if (fullText(round).length > GEN_MAX_OUTPUT_CHARS) {
          round.saying = ''
          fail(round, { code: 'daybook/llm/truncated' })
          return
        }
        scheduleFlush(round)
        return
      case 'busy':
        if (round.flushTimer === undefined && performance.now() - round.lastPushAt >= HEARTBEAT_MS) push(round, { type: 'text', text: fullText(round) })
        return
      case 'retract':
        round.saying = ''
        scheduleFlush(round)
        return
      case 'settled':
        if (round.saying !== '') round.said.push(round.saying)
        round.saying = ''
        if (signal.usage === null) round.usageUnknown = true
        else round.usage.push(signal.usage)
        return
      case 'tool':
        flush(round)
        push(round, { type: 'tool', name: signal.name })
        return
      case 'retry':
        flush(round)
        push(round, { type: 'retry', error: signal.error })
    }
  }

  async function settle(round: Round, error: ErrorInfo | null): Promise<void> {
    flush(round)
    if (error !== null) {
      fail(round, error, false)
      return
    }
    const name = await round.name?.promise
    // 等显示名的时候可能被停掉。
    if (isEnded(round)) return
    const { selection } = round
    push(round, {
      type: 'done',
      text: fullText(round),
      usage: round.usageUnknown ? null : sumUsage(round.usage),
      model: selection === null ? null : { provider: selection.provider, model: selection.model, name: name ?? selection.model },
    })
    finish(round)
    logOutcome(round, 'done')
  }

  function scheduleFlush(round: Round): void {
    if (round.flushTimer !== undefined) return
    round.flushTimer = timers.setTimeout(() => {
      guard('agent flush', () => {
        flush(round)
      })
    }, GEN_DELTA_FLUSH_MS)
  }

  /** 有攒着的变化就推一次全文。 */
  function flush(round: Round): void {
    if (round.flushTimer === undefined) return
    timers.clearTimeout(round.flushTimer)
    round.flushTimer = undefined
    push(round, { type: 'text', text: fullText(round) })
  }

  type EventBody = AgentEvent extends infer E ? E extends AgentEvent ? Omit<E, 'talkId' | 'round'> : never : never

  function push(round: Round, body: EventBody): void {
    if (round.ended) return
    round.lastPushAt = performance.now()
    try {
      round.connection.notify('agent.event', { talkId: round.talkId, round: round.round, ...body })
    } catch {
      log('warn', 'agent talk %s event not delivered', round.talkId)
    }
  }

  // ───────────────────────────── 收尾 ─────────────────────────────

  /** 以错误结束。stopAgent：dsh 那边还在跑，要一起停（它自己报的结束不用）。 */
  function fail(round: Round, reason: ErrorInfo, stopAgent = true): void {
    if (round.ended) return
    const error: ErrorInfo = pickedError(reason, round.pick)
    flush(round)
    push(round, { type: 'error', error: isErrorCode(error.code) ? error : { code: 'daybook/llm/failed' } })
    finish(round)
    if (stopAgent) cancelAgent(round)
    logOutcome(round, error.code, error.detail)
  }

  /** 这一轮不算数了：什么都不再推，dsh 那边也停下。 */
  function stop(round: Round, reason: string): void {
    if (round.ended) return
    finish(round)
    cancelAgent(round)
    logOutcome(round, reason)
  }

  function finish(round: Round): void {
    round.ended = true
    if (rounds.get(round.chatId) === round) rounds.delete(round.chatId)
    timers.clearTimeout(round.flushTimer)
    round.flushTimer = undefined
    round.name?.abort()
    round.controller.abort()
    // 让 dsh 收掉这次订阅；中止之后它可能以拒绝结束，不用管。
    round.frames?.return?.().catch(() => undefined)
    round.frames = null
  }

  function cancelAgent(round: Round): void {
    guard('agent cancel', () => {
      round.agent?.cancel({ kind: 'user' })
    })
  }

  function watch(connection: AppConnection): void {
    if (watched.has(connection.signal)) return
    watched.add(connection.signal)
    connection.signal.addEventListener('abort', () => {
      guard('agent connection closed', () => {
        for (const round of [...rounds.values()]) {
          if (round.connection.id === connection.id) stop(round, 'connection closed')
        }
        sessions.unmountOwnedBy(connection.id)
      })
    }, { once: true })
  }

  // ───────────────────────────── 工具 ─────────────────────────────

  function findByRequest(requestId: string): Round | undefined {
    for (const round of rounds.values()) if (round.requestId === requestId) return round
    return undefined
  }

  function logOutcome(round: Round, outcome: string, detail?: string): void {
    log('info', 'agent talk %s round %d %s [%s] after %d ms, %d chars', round.talkId, round.round, outcome, detail ?? '-', Date.now() - round.startedAt, fullText(round).length)
  }

  function log(level: 'info' | 'warn', format: string, ...args: unknown[]): void {
    try {
      logger[level](format, ...args)
    } catch {
      // 日志本身出错时也不能抛出。
    }
  }

  /** 计时器、abort 监听和 dsh 的事件回调里抛出的异常会让整个 dsh 退出；这里兜住，只记异常的简短标识。 */
  function guard(label: string, task: () => void): void {
    try {
      task()
    } catch (error) {
      log('warn', '%s failed: %s', label, errorTag(error))
    }
  }

  return {
    handlers: {
      // 同步抛出的 DaybookError 在 Promise 的执行器里变成拒绝，由 RPC 层以业务错误回复（同 llm/gen.ts）。
      'agent.send': (params, connection) => new Promise((resolve) => {
        resolve(send(params, connection))
      }),
      'agent.cancel': (params, connection) => new Promise((resolve) => {
        resolve(cancel(params, connection))
      }),
    },
    claimed(requestId, turn) {
      const round = findByRequest(requestId)
      if (round !== undefined) round.turn = turn
    },
    discarded(requestId) {
      const round = findByRequest(requestId)
      if (round !== undefined) fail(round, { code: 'daybook/llm/cancelled' }, false)
    },
    abortAll() {
      for (const round of [...rounds.values()]) stop(round, 'aborted')
    },
  }
}

/** 每次 await 之后都要看一眼：等的时候可能已经被停掉。写成函数，TypeScript 才不会沿用等之前的判断。 */
function isEnded(round: Round): boolean {
  return round.ended
}

/** 到目前为止的全文；几次模型请求之间空一行（中间调了工具）。 */
function fullText(round: Round): string {
  return [...round.said, round.saying].filter(part => part !== '').join('\n\n')
}

/** 一轮里几次模型请求的用量相加；合计有一次没报就不报。一次请求都没有时为 null。 */
function sumUsage(list: readonly TokenUsage[]): TokenUsage | null {
  if (list.length === 0) return null
  return list.reduce((sum, one) => ({
    inputTokens: sum.inputTokens + one.inputTokens,
    cacheReadTokens: sum.cacheReadTokens + one.cacheReadTokens,
    cacheWriteTokens: sum.cacheWriteTokens + one.cacheWriteTokens,
    outputTokens: sum.outputTokens + one.outputTokens,
    totalTokens: sum.totalTokens === null || one.totalTokens === null ? null : sum.totalTokens + one.totalTokens,
  }))
}

/** 没发出去时回给小程序的错误。用的是自己选的模型、dsh 说没有它时，说成选的用不了了；daybook 自己定的错误照原样。 */
function refusal(error: unknown, pick: ModelRequest | undefined): DaybookError {
  if (error instanceof DaybookError) return error
  const tag = errorTag(error)
  const { code } = pickedError(classifyFailure(tag, false), pick)
  return code === 'daybook/llm/model-gone' ? new DaybookError(code) : new DaybookError('daybook/host/unavailable', tag)
}

/**
 * 会话里有这个 dsh 不认的事件：在更新的 dsh 上说过话，又退回了旧版（0.4 会多记一种事件，0.3 打不开）。再试也打不开。
 * dsh 没有专门的错误码，gateway/internal 是兜底的，临时读不了也用它，只能看说明；说明不进日志。
 */
function isFromNewerDsh(error: unknown): boolean {
  return isRecord(error) && error.code === 'gateway/internal' && typeof error.message === 'string' && error.message.includes('unknown to this harness')
}

/** 换行压成空格，截到 dsh 允许的字节数，不切开一个字。 */
function clipTitle(title: string): string {
  let clipped = ''
  let bytes = 0
  for (const char of title.replace(/\s+/g, ' ').trim()) {
    bytes += Buffer.byteLength(char)
    if (bytes > MAX_TITLE_BYTES) break
    clipped += char
  }
  return clipped
}
