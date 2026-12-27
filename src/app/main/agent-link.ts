// 小程序和 dsh 的 Agent 之间的一轮（V0.1.9 design-spec 2.5）：收到 TalkService 要模型说的一句 → 拼系统提示词和这一轮的话 →
// 经 HostHub 发 agent.send → 把 agent.event 翻成对话服务认识的动静。不碰 Electron、数据库和 socket 细节。
// - run 马上返回；发不出去当场抛 daybook/host/offline，之后的一切都经 TalkAgentPort 说，每一轮一定有个结果：
//   说完、出错、连接断了、60 秒没有任何动静（没有回应，顺手取消）。
// - 一天一个对话（domain/talks/chat.ts）：当天的几段共用一个 dsh 会话、一个 MCP 地址，都按 chatId 记；同时只有一轮在跑。
// - 什么时候带 <daybook_data>：和这个对话上次给过的那份不一样就整份再给一次。第一句、中途日程变了、
//   换了 dsh 会话、小程序重启之后，都归到这一条里，不用分别判断；没变就不带，历史里不会越攒越多。
//   这一轮有了动静才算给过：刚发出去就取消的话，dsh 不会把它放进历史（reference/dsh-trial-2.md 第 5 节）。
// - dsh 的会话各 profile 共用，由先打开它的那个 dsh 占着。换了发送目标就不带旧的会话 ID，由那边另建一个。
//   会话没了、被另一个 dsh 占着时 Host 也会另建，交回来的 ID 和发过去的不一样，据此把日程当作没给过。
// 日志只记错误码和第几轮，不记正文、提示词、口令。

import { randomUUID } from 'node:crypto'
import { DaybookError, isErrorCode, type ErrorCode } from '../../shared/errors.ts'
import { buildAgentSystem } from '../../shared/prompts/agent.ts'
import type { AgentEvent, AgentSendParams } from '../../shared/protocol.ts'
import { RpcError } from '../../shared/rpc.ts'
import type { TalkStep } from '../../shared/talk.ts'
import type { AgentPrefs, Id, ModelSource } from '../../shared/types.ts'
import { toLocalDateTime } from '../../shared/time.ts'
import { dataText, stateText, turnText } from './agent-text.ts'
import type { TalkAgentPort, TalkAgentRequest } from './domain/talks/ports.ts'
import type { HostHub } from './host-hub.ts'
import { errorCode, type CompanionLogger } from './logger.ts'
import type { McpServices } from './mcp/tool-kit.ts'
import { PREVIEW_TOOL } from './mcp/tools-preview.ts'
import type { RulesStore } from './rules.ts'
import { runTask } from './tasks.ts'

/**
 * 用户没自己选强度时用「低」，模型没有这一档就用它最少的那档（Host 按模型声明的档位定）。
 * 原来是能不思考就不思考；2026-12-27 用真实模型试过，那样每句快一两秒，但错得明显多（Dev-Docs/V0.1.9/reference/model-trial.md 第 A 节）。
 */
export const AGENT_REASONING: AgentSendParams['reasoning'] = 'low'

/** 这么久没有任何动静（事件、工具调用）就算没有回应。 */
export const AGENT_SILENCE_MS = 60_000

/**
 * 一轮里最多调这么多次工具。平常查几样、交一次预览，用不到十次；dsh 的循环自己没有上限，
 * 模型打转时会一直花用户的钱，到了就停下。
 */
export const AGENT_MAX_CALLS = 30

/**
 * dsh 退出时先收掉会话、再断开：这一轮先以 daybook/host/unavailable 失败，连接过一会儿才没。
 * 等这么久再看 dsh 还在不在，才说得清是「dsh 没开」还是「dsh 处理不了」。
 */
export const AGENT_GONE_MS = 2_000

/** 用 Map：工具名是模型给的，叫 constructor、toString 时查普通对象会取到原型上的函数。 */
const STEPS: ReadonlyMap<string, TalkStep> = new Map([
  ['daybook_get_schedule', 'reading-schedule'],
  ['daybook_list_tasks', 'reading-tasks'],
  ['daybook_get_task', 'reading-tasks'],
  ['daybook_list_projects', 'reading-projects'],
  ['daybook_list_entries', 'reading-entries'],
  ['daybook_search', 'searching'],
  [PREVIEW_TOOL, 'previewing'],
])

export interface AgentLinkDeps {
  hub: Pick<HostHub, 'agentAvailable' | 'activeHost' | 'sendAgent' | 'cancelAgent'>
  rules: Pick<RulesStore, 'readAll'>
  /** 对话服务的口子；数据库不可用时抛 daybook/db/unavailable。 */
  port: () => TalkAgentPort
  services: () => Pick<McpServices, 'projects' | 'tasks' | 'blocks' | 'sessions'>
  visibility: () => AgentPrefs['visibility']
  /** 内置 Agent 的 MCP 监听（mcp-wiring.ts），一个对话一个地址；没监听成时抛错。 */
  endpoint: (chatId: Id) => Promise<{ url: string; token: string }>
  logger: CompanionLogger
  silenceMs?: number
}

interface Flight {
  readonly round: number
  readonly chatId: Id
  /** 这一轮带上的日程；没带是 null。 */
  data: string | null
  /** dsh 那边已经接下这一轮。 */
  running: boolean
  retrying: boolean
  /** 调过几次工具。 */
  calls: number
  timer: ReturnType<typeof setTimeout> | undefined
  /** 发给了哪一家；dsh 接下之前不知道。 */
  source: ModelSource | null
}

/** 一个对话的 dsh 会话，小程序这次运行里知道的。 */
interface Chat {
  sessionId: string | null
  /** 会话建在哪个 profile 里；重启之后第一次发之前不知道，是 null。 */
  profile: string | null
  /** 最近一次说话时的 dsh 连接。换了就是 dsh 重启过，会话可能打不开、要另建，日程得再给一次。 */
  hostId: string | null
  /** 这个会话里最近给过的日程；没给过是 null。 */
  data: string | null
}

export interface AgentLink {
  run: (request: TalkAgentRequest) => void
  cancel: (talkId: Id) => void
  /** 这次运行里说过话的对话：别的地址连过来（清空过数据）拿不到任何内容。 */
  knows: (chatId: Id) => boolean
  /**
   * 内置 Agent 调工具时，这个对话在等哪一段的第几轮。没有在等的，或者新一轮还没被 dsh 接下（来的是上一轮迟到的调用）时是 null。
   * 调一次也算一次动静。
   */
  roundOf: (chatId: Id) => { talkId: Id; round: number } | null
  /** 换库、退出：在途的都不等了，也不再往对话服务里写。 */
  reset: () => void
}

/** 一轮要说的全部内容。 */
interface Turn {
  system: string
  state: string
  data: string
  now: number
  tz: string
}

/** 会话标题（dsh 侧栏里看得到）：一天一个，写日子；时刻分得开同一天里的几个。 */
function titleOf(now: number, tz: string): string {
  return toLocalDateTime(now, tz).slice(5, 16).replace('T', ' ')
}

/** 只留错误码：detail 里可能有不该进对话记录的东西。认不出的按 fallback。 */
function codeOf(code: string, fallback: ErrorCode): ErrorCode {
  return isErrorCode(code) ? code : fallback
}

function sendFailure(error: unknown): ErrorCode {
  const code = error instanceof RpcError ? error.info.code : error instanceof DaybookError ? error.code : ''
  return codeOf(code, 'daybook/host/unavailable')
}

export function createAgentLink(deps: AgentLinkDeps): AgentLink {
  const { hub, logger } = deps
  const silenceMs = deps.silenceMs ?? AGENT_SILENCE_MS
  const flights = new Map<Id, Flight>()
  const chats = new Map<Id, Chat>()

  /** 对话服务那边可能已经没有这一段了（收走了、正在换库）：在这里接住，不让它变成没人管的异常。 */
  function tell(action: (port: TalkAgentPort) => void): void {
    try {
      action(deps.port())
    } catch (error) {
      logger.warn('agent.port-failed', { error: errorCode(error) })
    }
  }

  function current(talkId: Id, flight: Flight): boolean {
    return flights.get(talkId) === flight
  }

  function drop(talkId: Id): void {
    clearTimeout(flights.get(talkId)?.timer)
    flights.delete(talkId)
  }

  function fail(talkId: Id, flight: Flight, code: ErrorCode): void {
    if (!current(talkId, flight)) return
    if (code === 'daybook/host/unavailable' && hub.agentAvailable()) {
      // 这时已经没有在跑的一轮了，迟到的工具调用不算
      flight.running = false
      clearTimeout(flight.timer)
      flight.timer = setTimeout(() => {
        end(talkId, flight, hub.agentAvailable() ? code : 'daybook/host/offline')
      }, AGENT_GONE_MS)
      return
    }
    // 连接断了和「没开 dsh 时说话」是同一种状态：界面写 dsh 没开、这句还没看，dsh 回来后能再说给它
    end(talkId, flight, code === 'daybook/host/unavailable' || code === 'daybook/channel/closed' ? 'daybook/host/offline' : code)
  }

  function end(talkId: Id, flight: Flight, code: ErrorCode): void {
    if (!current(talkId, flight)) return
    drop(talkId)
    logger.warn('agent.failed', { round: flight.round, code })
    tell((port) => {
      port.agentFailed(talkId, flight.round, { code }, flight.source ?? undefined)
    })
  }

  /** 有动静了：重新开始数。 */
  function watch(talkId: Id, flight: Flight): void {
    clearTimeout(flight.timer)
    flight.timer = setTimeout(() => {
      runTask(logger, 'agent.cancel', hub.cancelAgent(talkId))
      fail(talkId, flight, 'daybook/talk/no-response')
    }, silenceMs)
  }

  /** 模型已经在答这一轮：带去的日程在 dsh 的历史里了。 */
  function answered(flight: Flight): void {
    flight.running = true
    const chat = chats.get(flight.chatId)
    if (chat !== undefined && flight.data !== null) chat.data = flight.data
  }

  function onEvent(talkId: Id, flight: Flight, event: AgentEvent): void {
    if (!current(talkId, flight)) return
    const { round } = flight
    if (event.type === 'error') {
      fail(talkId, flight, codeOf(event.error.code, 'daybook/llm/failed'))
      return
    }
    watch(talkId, flight)
    answered(flight)
    const wasRetrying = flight.retrying
    flight.retrying = event.type === 'retry'
    switch (event.type) {
      case 'tool':
        flight.calls += 1
        if (flight.calls > AGENT_MAX_CALLS) {
          runTask(logger, 'agent.cancel', hub.cancelAgent(talkId))
          fail(talkId, flight, 'daybook/talk/too-many-steps')
          return
        }
        tell((port) => {
          port.agentStep(talkId, round, STEPS.get(event.name) ?? 'thinking')
        })
        return
      case 'retry':
        tell((port) => {
          port.agentStep(talkId, round, 'retrying')
        })
        return
      case 'text':
        tell((port) => {
          // 重试成了，把「正在重试」换回来
          if (wasRetrying) port.agentStep(talkId, round, 'thinking')
          port.agentText(talkId, round, event.text)
        })
        return
      case 'done':
        drop(talkId)
        tell((port) => {
          port.agentDone(talkId, round, event.text)
        })
    }
  }

  async function send(request: TalkAgentRequest, flight: Flight, chat: Chat, turn: Turn): Promise<void> {
    const { talkId, round } = request
    const mcp = await deps.endpoint(request.chatId)
    // 等监听的这一会儿，用户可能已经按了停
    if (!current(talkId, flight)) return
    const host = hub.activeHost(), profile = host?.profile ?? null
    if (chat.profile !== null && chat.profile !== profile) Object.assign(chat, { sessionId: null, data: null })
    else chat.sessionId ??= request.sessionId
    if (chat.hostId !== (host?.id ?? null)) chat.data = null
    chat.profile = profile
    chat.hostId = host?.id ?? null
    const { sessionId } = chat
    flight.data = chat.data === turn.data ? null : turn.data
    const accepted = await hub.sendAgent({
      talkId,
      chatId: request.chatId,
      round,
      requestId: randomUUID(),
      ...(sessionId === null ? {} : { sessionId }),
      title: titleOf(turn.now, turn.tz),
      system: turn.system,
      text: turnText({ data: flight.data, replaces: sessionId !== null, state: turn.state, text: request.text }),
      clientTimeZone: turn.tz,
      reasoning: AGENT_REASONING,
      mcp,
    }, (event) => {
      onEvent(talkId, flight, event)
    })
    // 就算这期间按了停，会话也已经建好了，下一句接着用
    if (chat.profile === accepted.profile) {
      if (sessionId !== null && sessionId !== accepted.sessionId) chat.data = null
      chat.sessionId = accepted.sessionId
    }
    // 按了停也要记：这个对话的会话有了，重启之后下一句还接着它
    tell((port) => {
      port.agentStarted(talkId, round, request.chatId, accepted.sessionId)
    })
    if (!current(talkId, flight)) return
    flight.running = true
    flight.source = accepted.source
    watch(talkId, flight)
  }

  /** 这一轮要说的都在这时定下来：发送途中用户又手改了预览，那是下一轮的事。 */
  function turnOf(talkId: Id): Turn {
    const rules = deps.rules.readAll()
    // 规则文件夹整个读不了时不能装作没有规则：告诉用户，让他去设置里看
    if (rules.files.length === 0 && (rules.problem === 'missing' || rules.problem === 'unreadable')) throw new DaybookError('daybook/rules/unavailable')
    const state = deps.port().promptState(talkId)
    return {
      system: buildAgentSystem(rules.files),
      state: stateText(state, deps.visibility()),
      data: dataText({ services: deps.services(), visibility: deps.visibility(), now: state.now, tz: state.tz }),
      now: state.now,
      tz: state.tz,
    }
  }

  return {
    run: (request) => {
      const { talkId, round, chatId } = request
      if (!hub.agentAvailable()) throw new DaybookError('daybook/host/offline')
      const turn = turnOf(talkId)
      drop(talkId)
      const known = chats.get(chatId)
      const chat = known ?? { sessionId: null, profile: null, hostId: null, data: null }
      chats.set(chatId, chat)
      // 这次运行里的第一轮不会有迟到的工具调用（口令每次启动都换），不用等 dsh 接下
      const flight: Flight = {
        round, chatId, data: null, running: known === undefined, retrying: false, calls: 0, timer: undefined, source: null,
      }
      // 一个对话同时只有一轮。坑：照用户说的直接写入以后，上一段那一轮不等了、这里却不知道，留着的话新一段交的预览会算到它头上
      for (const [id, one] of [...flights]) if (one.chatId === chatId && id !== talkId) drop(id)
      flights.set(talkId, flight)
      watch(talkId, flight)
      send(request, flight, chat, turn).catch((error: unknown) => {
        fail(talkId, flight, sendFailure(error))
      })
    },
    cancel: (talkId) => {
      drop(talkId)
      runTask(logger, 'agent.cancel', hub.cancelAgent(talkId))
    },
    knows: chatId => chats.has(chatId),
    roundOf: (chatId) => {
      const [talkId, flight] = [...flights].find(([, one]) => one.chatId === chatId) ?? []
      if (talkId === undefined || flight === undefined || !flight.running) return null
      watch(talkId, flight)
      answered(flight)
      return { talkId, round: flight.round }
    },
    reset: () => {
      for (const talkId of [...flights.keys()]) {
        drop(talkId)
        runTask(logger, 'agent.cancel', hub.cancelAgent(talkId))
      }
      chats.clear()
    },
  }
}
