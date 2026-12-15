// AI 链路单测的公共环境：在 createEnv 的临时库上组装 AI 服务（materials、conversations、proposals、tools），
// Host 换成可编程的替身：开对话时照真实 Host 的顺序先请小程序绑定会话、再「发」第一条消息，失败点可以选。

import { RPC_ERROR } from '../../../../src/shared/protocol.ts'
import { RpcError } from '../../../../src/shared/rpc.ts'
import type { Locale } from '../../../../src/shared/i18n/index.ts'
import type { OpenDshResult } from '../../../../src/shared/app-api.ts'
import type { MaterialRequest, ModelInfo, ProposalOrigin, Scope } from '../../../../src/shared/types.ts'
import type { ToolCall } from '../../../../src/shared/tools.ts'
import { DaybookError } from '../../../../src/shared/errors.ts'
import { createAiDomain, type AiDomain } from '../../../../src/app/main/domain/ai/index.ts'
import type { CoachStartParams, CoachStarted, HostCaller } from '../../../../src/app/main/domain/conversations.ts'
import { at as atLocal, createEnv, SHANGHAI, type TestEnv } from '../helpers.ts'

export const MODEL: ModelInfo = { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' }
export const CALLER: HostCaller = { connectionId: 'host-1', profile: 'web' }

/** 替身 Host 在开对话的哪一步失败。 */
export type CoachBehavior =
  | 'ok'
  /** sessionController.create 失败：还没绑定。 */
  | 'create-fails'
  /** 绑定之后第一条消息明确发送失败（Host 回 daybook/coach/prompt-failed）。 */
  | 'prompt-fails'
  /** 绑定之后超时（结果不明）。 */
  | 'timeout'
  /** 绑定之后连接断开（结果不明）。 */
  | 'closed'
  /** 绑定之后挂起，直到测试调用 release()。 */
  | 'hold'
  /** 绑定了一个会话，回复里却报告另一个会话。 */
  | 'mismatch'

export class FakeCoach {
  readonly calls: CoachStartParams[] = []
  behavior: CoachBehavior = 'ok'
  offline: 'none' | 'offline' | 'target-offline' = 'none'
  #sessions = 0
  #release: (() => void) | null = null
  bind: (params: { conversationId: string; sessionId: string; hostProfile: string; model: ModelInfo | null }) => void = () => {
    throw new Error('bind not wired')
  }

  ensureTarget(_hostId: string | undefined): void {
    if (this.offline === 'offline') throw new DaybookError('daybook/host/offline')
    if (this.offline === 'target-offline') throw new DaybookError('daybook/host/target-offline')
  }

  async startCoach(params: CoachStartParams, _options: { hostId?: string }): Promise<CoachStarted> {
    this.calls.push(params)
    await Promise.resolve()
    if (this.behavior === 'create-fails') throw new RpcError(RPC_ERROR.business, { code: 'daybook/coach/create-failed', detail: 'Error' })
    this.#sessions += 1
    const sessionId = params.reuseSessionId ?? `session-${this.#sessions}`
    this.bind({ conversationId: params.conversationId, sessionId, hostProfile: 'web', model: MODEL })
    switch (this.behavior) {
      case 'prompt-fails':
        throw new RpcError(RPC_ERROR.business, { code: 'daybook/coach/prompt-failed', detail: 'Error' })
      case 'timeout':
        throw new RpcError(RPC_ERROR.timeout, { code: 'daybook/channel/timeout', detail: 'coach.start' })
      case 'closed':
        throw new RpcError(RPC_ERROR.channelClosed, { code: 'daybook/channel/closed' })
      case 'hold':
        await new Promise<void>((resolve) => {
          this.#release = resolve
        })
        break
      default:
        break
    }
    return { sessionId: this.behavior === 'mismatch' ? 'session-elsewhere' : sessionId, model: MODEL, hostId: 'host-1', profile: 'web' }
  }

  release(): void {
    this.#release?.()
    this.#release = null
  }

  /** 最近一次开对话发出的第一条消息。 */
  lastMessage(): string {
    return this.calls.at(-1)?.firstMessage ?? ''
  }
}

export class FakeDsh {
  profiles: string[] = ['web']
  readonly opened: Array<{ sessionId: string; profile: string }> = []

  onlineProfiles(): string[] {
    return this.profiles
  }

  async openSession(sessionId: string, profile: string): Promise<OpenDshResult> {
    this.opened.push({ sessionId, profile })
    await Promise.resolve()
    return { opened: true, navigated: true }
  }
}

export interface AiEnv extends TestEnv {
  ai: AiDomain
  coach: FakeCoach
  dsh: FakeDsh
  budget: { value: number }
  locale: { value: Locale }
  arrived: Array<{ count: number; origin: ProposalOrigin }>
  changes: { count: number }
  /** 关闭再打开同一个库，换一套服务实例（「重启后再确认」）。 */
  restart(): void
}

export function createAiEnv(options: { tz?: string; now?: number } = {}): AiEnv {
  const env = createEnv(options) as AiEnv
  env.coach = new FakeCoach()
  env.dsh = new FakeDsh()
  env.budget = { value: 24_000 }
  env.locale = { value: 'zh' }
  env.arrived = []
  env.changes = { count: 0 }
  const build = (): void => {
    env.ai = createAiDomain({
      ctx: contextOf(env),
      services: env.s,
      locale: () => env.locale.value,
      budget: () => env.budget.value,
      coach: env.coach,
      dsh: env.dsh,
      onProposalsArrived: (count, origin) => {
        env.arrived.push({ count, origin })
      },
      onProposalsChanged: () => {
        env.changes.count += 1
      },
    })
    env.coach.bind = (params) => {
      env.ai.conversations.bindSession(params, CALLER)
    }
  }
  build()
  env.restart = () => {
    env.reopen()
    build()
  }
  return env
}

/** createEnv 没有把领域环境交出来：按同样的时钟、时区、通知重新拼一个（同一个库、同一个 emitted 记录）。 */
function contextOf(env: TestEnv): Parameters<typeof createAiDomain>[0]['ctx'] {
  return {
    db: env.db,
    now: () => env.clock.now,
    tz: () => env.clock.tz,
    emit: (kinds) => {
      env.emitted.push(kinds)
    },
    log: {
      info: (message, fields) => env.logs.push({ level: 'info', message, fields }),
      warn: (message, fields) => env.logs.push({ level: 'warn', message, fields }),
      error: (message, fields) => env.logs.push({ level: 'error', message, fields }),
    },
    reconcileNeeded: (info) => {
      env.reconcileEvents.push(info)
    },
  }
}

export function request(scope: Scope, extra: Partial<MaterialRequest> = {}): MaterialRequest {
  return { scope, exclusions: [], excludeTypes: [], truncate: false, ...extra }
}

/** 一次工具调用的参数（Host 转来的形状）。 */
export function call<A>(args: A, chain: string[] = ['session-1'], callId = 'call_0'): ToolCall<A> {
  return { sessionId: chain[0] ?? null, sessionChain: chain, callId, args }
}

/** 开一段对话并返回记录 ID 和会话 ID。 */
export async function startConversation(
  env: AiEnv,
  scope: Scope,
  extra: Partial<MaterialRequest> & { mode?: 'materials' | 'scope-only'; question?: string } = {},
): Promise<{ conversationId: string; sessionId: string }> {
  const { mode = 'materials', question = '', ...rest } = extra
  return await env.ai.conversations.start({ ...request(scope, rest), mode, question })
}

/** 两个项目的一套数据：项目甲是范围，项目乙的每段文字都带 B- 标记（检查载荷里没有范围外的内容，AT-13）。 */
export interface Seed {
  a: {
    project: string
    task: string
    task2: string
    archivedTask: string
    block: string
    session: string
    entry: string
    projectEntry: string
  }
  b: { project: string; task: string; block: string; session: string; entry: string }
  busy: string
  inbox: string
}

/** 乙的全部标记文字（载荷、工具结果里都不该出现）。 */
export const B_MARKERS = ['B-NAME', 'B-INTENT', 'B-TASK', 'B-DESC', 'B-ENTRY', 'B-MEETING']

export function seed(env: AiEnv): Seed {
  const at = (time: string): number => atLocal(SHANGHAI, '2026-11-11', time)
  const a = env.s.projects.create({ name: '项目甲', intent: '甲的意图' }).project.id
  const b = env.s.projects.create({ name: '项目乙 B-NAME', intent: '乙的意图 B-INTENT' }).project.id
  const aTask = env.s.tasks.create({ title: '甲任务一', projectId: a, description: '甲任务的说明' }).id
  const aTask2 = env.s.tasks.create({ title: '甲任务二', projectId: a }).id
  const aArchived = env.s.tasks.create({ title: '甲的旧任务', projectId: a }).id
  env.s.tasks.archive({ id: aArchived })
  const bTask = env.s.tasks.create({ title: '乙任务 B-TASK', projectId: b, description: '乙的说明 B-DESC' }).id
  // 上海 2026-11-11：甲 10:00–11:00，乙 14:00–15:00，忙碌 16:00–17:00
  const aBlock = env.s.blocks.create({ kind: 'task', taskId: aTask, title: '', startAt: at('10:00'), endAt: at('11:00'), note: '' }).id
  const bBlock = env.s.blocks.create({ kind: 'task', taskId: bTask, title: '', startAt: at('14:00'), endAt: at('15:00'), note: '' }).id
  const busy = env.s.blocks.create({ kind: 'routine', taskId: null, title: '周会 B-MEETING', startAt: at('16:00'), endAt: at('17:00'), note: '' }).id
  const aSession = env.s.sessions.start({ taskId: aTask })
  env.clock.now += 5 * 60_000
  env.s.sessions.heartbeat(env.clock.now)
  env.s.sessions.end({ id: aSession.id })
  const bSession = env.s.sessions.start({ taskId: bTask })
  env.clock.now += 5 * 60_000
  env.s.sessions.end({ id: bSession.id })
  const aEntry = env.s.entries.create({ body: '甲的记录：评价标准还没定', target: { kind: 'task', id: aTask } }).id
  const aProjectEntry = env.s.entries.create({ body: '甲项目层面的想法', target: { kind: 'project', id: a } }).id
  const bEntry = env.s.entries.create({ body: '乙的记录 B-ENTRY', target: { kind: 'task', id: bTask } }).id
  const inbox = env.s.entries.create({ body: '收件箱里的一条', target: { kind: 'inbox' } }).id
  return {
    a: {
      project: a,
      task: aTask,
      task2: aTask2,
      archivedTask: aArchived,
      block: aBlock,
      session: aSession.id,
      entry: aEntry,
      projectEntry: aProjectEntry,
    },
    b: { project: b, task: bTask, block: bBlock, session: bSession.id, entry: bEntry },
    busy,
    inbox,
  }
}
