// 对话服务的组装（V0.1.9 design-spec 2.1）：talk.* 的处理函数在这里核对参数，再调 TalkService。
// 不放进 createDomain：它要用 AI 那一层的建议、规则文件和 dsh，由主进程的接线（同 ai-wiring.ts 的写法）建好注入。

import type { AppHandler, AppMethod } from '../../../../shared/app-api.ts'
import { isLocalClock, isLocalDate } from '../../../../shared/time.ts'
import { v } from '../../../../shared/validate.ts'
import { ensure, EPOCH, idOf, LIMITS, TARGET_CHECK } from '../params.ts'
import type { TalkService } from './service.ts'

export type {
  PreviewItemArgs, TalkAgentPort, TalkAgentRequest, TalkDeps, TalkPreviewResult, TalkPromptState, TalkRulesPort,
} from './ports.ts'
export { createTalkService, type TalkService } from './service.ts'

export type TalkMethod = Extract<AppMethod, `talk.${string}`>
export type TalkHandlers = { [M in TalkMethod]: AppHandler<M> }

const TALK = idOf('talk')
const DATE = v.test(isLocalDate)
const N = v.number({ integer: true, min: 1, max: 100_000 })
const TEXT = v.string({ max: LIMITS.body })
const CONTEXT = v.optional(v.object({
  date: v.optional(DATE),
  range: v.optional(v.object({ startAt: EPOCH, endAt: EPOCH })),
  blockIds: v.optional(v.array(idOf('block'), { max: 200 })),
  taskId: v.optional(idOf('task')),
  projectId: v.optional(idOf('project')),
}))
const PATCH = v.object({
  startAt: v.optional(EPOCH),
  endAt: v.optional(EPOCH),
  minutes: v.optional(v.number({ integer: true, min: 1, max: 1440 })),
  title: v.optional(v.string({ max: LIMITS.title })),
  projectId: v.optional(v.nullable(idOf('project'))),
  body: v.optional(TEXT),
  target: v.optional(TARGET_CHECK),
  due: v.optional(v.nullable(v.object({ date: DATE, time: v.nullable(v.test(isLocalClock)) }))),
})
const ONE = v.object({ talkId: TALK })
const ITEM = v.object({ talkId: TALK, n: N })

const CHECKS = {
  send: v.object({ talkId: v.nullable(TALK), text: TEXT, context: CONTEXT }),
  note: v.object({ text: TEXT, context: CONTEXT }),
  write: v.object({ talkId: TALK, only: v.optional(v.array(N, { min: 1, max: 200 })), version: v.optional(N) }),
  edit: v.object({ talkId: TALK, n: N, patch: PATCH }),
  choose: v.object({ talkId: TALK, optionId: v.string({ min: 1, max: 10 }) }),
  offer: v.object({ talkId: TALK, offerId: v.string({ min: 1, max: 20 }) }),
  reopen: v.object({ talkId: TALK, n: v.optional(N) }),
  undo: v.object({ talkId: TALK, n: v.optional(N), offerId: v.optional(v.string({ min: 1, max: 20 })), force: v.optional(v.boolean()) }),
  list: v.object({ date: v.optional(DATE) }),
  get: v.object({ id: TALK }),
  origin: v.object({ objectId: v.string({ min: 1, max: 200 }) }),
  day: v.object({ date: DATE }),
  chat: v.object({ action: v.optional(v.literal('new', 'back')) }),
  wrap: v.object({ date: DATE, itemId: v.string({ min: 1, max: 100 }), action: v.literal('done', 'tomorrow', 'skip', 'undo'), force: v.optional(v.boolean()) }),
}

/** talks 每次调用时现取：库重开之后换的是新的一套服务。 */
export function createTalkHandlers(talks: () => TalkService): TalkHandlers {
  const checked = <P, R>(check: typeof ONE, run: (talks: TalkService, params: P) => R) => (params: P): R => {
    ensure(check, params)
    return run(talks(), params)
  }
  return {
    'talk.send': checked(CHECKS.send, (t, params) => t.send(params)),
    'talk.note': checked(CHECKS.note, (t, params) => t.note(params)),
    'talk.write': checked(CHECKS.write, (t, params) => t.write(params)),
    'talk.edit': checked(CHECKS.edit, (t, params) => t.edit(params)),
    'talk.remove': checked(ITEM, (t, params) => t.remove(params)),
    'talk.restore': checked(ITEM, (t, params) => t.restore(params)),
    'talk.choose': checked(CHECKS.choose, (t, params) => t.choose(params)),
    'talk.offer': checked(CHECKS.offer, (t, params) => t.offer(params)),
    'talk.drop': checked(ONE, (t, params) => t.drop(params)),
    'talk.reopen': checked(CHECKS.reopen, (t, params) => t.reopen(params)),
    'talk.stop': checked(ONE, (t, params) => t.stop(params)),
    'talk.retry': checked(ONE, (t, params) => t.retry(params)),
    'talk.undo': checked(CHECKS.undo, (t, params) => t.undo(params)),
    'talk.list': checked(CHECKS.list, (t, params) => t.list(params)),
    'talk.get': checked(CHECKS.get, (t, params) => t.get(params)),
    'talk.origin': checked(CHECKS.origin, (t, params) => t.origin(params)),
    'talk.chat': checked(CHECKS.chat, (t, params) => t.chat(params)),
    'talk.index': checked(v.object({}), t => t.index()),
    'talk.day': checked(CHECKS.day, (t, params) => t.day(params)),
    'talk.wrap': checked(CHECKS.wrap, (t, params) => t.wrap(params)),
  }
}
