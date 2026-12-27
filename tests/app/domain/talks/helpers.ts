// 对话服务单测的公共环境：真实的临时库和领域服务，规则文件在内存里，模型换成照剧本交预览的替身。
// 时间固定在 2026-12-23（周三）15:20，和原型自检（Dev-Docs/V0.1.9/prototype-box/smoke.mjs）同一刻，方便对照。

import { createTalkService, type TalkAgentRequest, type TalkService } from '../../../../src/app/main/domain/talks/index.ts'
import { DaybookError } from '../../../../src/shared/errors.ts'
import type { AppEvents } from '../../../../src/shared/app-api.ts'
import type { Talk, TalkContext, TalkPreview } from '../../../../src/shared/talk.ts'
import type { Task } from '../../../../src/shared/types.ts'
import { createAiEnv, type AiEnv } from '../ai/helpers.ts'
import { at as atLocal, SHANGHAI } from '../helpers.ts'

export const TODAY = '2026-12-23'

/** 本地时间 → 时间点；只给钟点就是今天。 */
export function at(time: string, date = TODAY): number {
  return atLocal(SHANGHAI, date, time)
}

/** 时间点 → HH:mm。 */
export function hm(ms: number | undefined): string {
  return ms === undefined ? '?' : new Date(ms + 8 * 3_600_000).toISOString().slice(11, 16)
}

export interface TalkEnv extends AiEnv {
  talks: TalkService
  /** 交给模型的每一轮。 */
  requests: TalkAgentRequest[]
  cancelled: string[]
  events: Array<AppEvents['talk.event']>
  /** 规则文件夹：文件 → 全文。 */
  files: Map<string, string>
  /** true 时像 dsh 没开一样。 */
  offline: { value: boolean }
  project: { life: string; paper: string }
  /** 换一套服务实例，像重启过一样（库还是那个库）。 */
  restartTalks(): void
  /** 说一句；args 是模型交的预览参数，字符串是只用文字回答。接着上一句说，那段已经结束就是新的一段。 */
  say(text: string, args?: Record<string, unknown> | string, context?: TalkContext): Talk
  /** 另起一段说。没确认的预览只有一份：前一段还没定的先算了。 */
  fresh(text: string, args?: Record<string, unknown> | string, context?: TalkContext): Talk
  /** 前一段还放着、又有一段没定：撤回、重新提出来早先的一段时才会这样。 */
  beside(text: string, args?: Record<string, unknown> | string, context?: TalkContext): Talk
  current(): Talk
  get(id: string): Talk
  blocks(date?: string): string[]
  task(title: string): Task | undefined
  /** 日历、任务、专注、想法的全貌：撤回之后和原来比。 */
  everything(): string
}

export function createTalkEnv(): TalkEnv {
  const env = createAiEnv({ now: at('15:20') }) as TalkEnv
  env.s.projects.ensureRoutineProject('zh')
  env.project = {
    life: env.s.projects.routineDefault().projectId ?? '',
    paper: env.s.projects.create({ name: '综述论文', intent: '' }).project.id,
  }
  env.requests = []
  env.cancelled = []
  env.events = []
  env.files = new Map([['AGENTS.md', '# 总则\n\n先确认再写入。\n'], ['PRIORITIES.md', '# 顺序\n\n1. 标注工具\n2. 综述论文\n']])
  env.offline = { value: false }
  let id: string | null = null
  env.restartTalks = () => {
    env.talks = createTalkService({
      ctx: { db: env.db, now: () => env.clock.now, tz: () => env.clock.tz, emit: kinds => env.emitted.push(kinds), log: logOf(env) },
      services: env.s,
      ai: () => env.ai,
      rules: {
        read: (file) => {
          const text = env.files.get(file)
          if (text === undefined) throw new DaybookError('daybook/not-found', 'file')
          return { text }
        },
        replace: (file, expected, next) => {
          if (env.files.get(file) !== expected) throw new DaybookError('daybook/rules/changed')
          env.files.set(file, next)
        },
      },
      runAgent: (request) => {
        if (env.offline.value) throw new DaybookError('daybook/host/offline')
        env.requests.push(request)
      },
      cancelAgent: talkId => env.cancelled.push(talkId),
      emit: event => env.events.push(event),
    })
  }
  env.restartTalks()
  env.get = talkId => env.talks.get({ id: talkId })
  env.current = () => env.get(id ?? '')
  env.say = (text, args, context) => {
    const open = id !== null && env.current().state === 'talking' && env.current().mergedInto === undefined
    const before = env.requests.length
    ;({ talkId: id } = env.talks.send({ talkId: open ? id : null, text, ...(context === undefined ? {} : { context }) }))
    const request = env.requests[before]
    if (request === undefined) return env.current()
    if (args === undefined) throw new Error(`「${text}」交给了模型，用例没写它怎么答`)
    if (typeof args === 'string') {
      env.talks.agentDone(request.talkId, request.round, args)
    } else {
      const result = env.talks.submitPreview(request.talkId, request.round, args)
      if (result.errors.length > 0) throw new Error(result.errors.join('\n'))
      env.talks.agentDone(request.talkId, request.round, '')
    }
    return env.current()
  }
  env.fresh = (text, args, context) => {
    if (id !== null && env.current().live) env.talks.drop({ talkId: id })
    id = null
    return env.say(text, args, context)
  }
  env.beside = (text, args, context) => {
    const first = id ?? ''
    env.fresh(text, args, context)
    env.talks.reopen({ talkId: first })
    return env.current()
  }
  env.blocks = (date = TODAY) => env.s.blocks.range({ from: at('00:00', date), to: at('00:00', date) + 86_400_000 }).blocks
    .map(b => `${hm(b.block.startAt)}-${hm(b.block.endAt)} ${b.taskTitle ?? b.block.title}`)
  env.task = title => env.s.tasks.list({ includeDone: true, includeArchived: true }).map(x => x.task).findLast(x => x.title === title)
  env.everything = () => JSON.stringify([
    env.s.blocks.range({ from: at('00:00', '2026-12-01'), to: at('00:00', '2027-02-01') }).blocks
      .map(b => [b.block.id, b.block.startAt, b.block.endAt, b.taskTitle ?? b.block.title, b.projectId]).sort(),
    env.s.sessions.range({ from: at('00:00', '2026-12-01'), to: at('00:00', '2027-02-01') }).map(x => [x.sessionId, x.startAt, x.endAt]).sort(),
    env.s.tasks.list({ includeDone: true, includeArchived: true })
      .map(({ task: t }) => [t.id, t.title, t.status, t.completedAt, t.dueDate, t.dueTime, t.projectId, t.archivedAt]).sort(),
    env.s.entries.inboxCount(),
    [...env.files],
  ])
  return env
}

function logOf(env: AiEnv) {
  const at = (level: string) => (message: string, fields?: unknown): void => {
    env.logs.push({ level, message, fields })
  }
  return { info: at('info'), warn: at('warn'), error: at('error') }
}

/** 当前的（最后一版）预览。 */
export function now(talk: Talk): TalkPreview {
  const preview = talk.previews.at(-1)
  if (preview === undefined) throw new Error('没有预览')
  return preview
}

/** 预览写成短行：「1 task_block 13:00-14:30 改图」。 */
export function rows(talk: Talk): string[] {
  return now(talk).items.map(x => `${x.n} ${x.kind} ${x.startAt === undefined ? '未安排' : `${hm(x.startAt)}-${hm(x.endAt)}`} ${x.title}`)
}

/** 一条带时段的参数；日期默认今天。 */
export function slot(
  n: number, kind: string, title: string, start: string, end?: string, extra: Record<string, unknown> = {}, date = TODAY,
): Record<string, unknown> {
  return {
    n, kind, ...(title === '' ? {} : { title }), start: `${date}T${start}`, ...(end === undefined ? {} : { end: `${date}T${end}` }), ...extra,
  }
}

type SlotOf = (n: number, title: string, start: string, end?: string, extra?: Record<string, unknown>, date?: string) =>
Record<string, unknown>
export const block: SlotOf = (n, title, ...rest) => slot(n, 'task_block', title, ...rest)
export const routine: SlotOf = (n, title, ...rest) => slot(n, 'routine', title, ...rest)
