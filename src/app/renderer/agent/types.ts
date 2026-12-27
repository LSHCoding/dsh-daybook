// 对话界面用的短名字。类型本身在 shared/talk.ts（和主进程的约定），这里只多了 Pointed：界面里「指着」的东西。

import type { Id, LocalDate } from '../../../shared/types.ts'

export type {
  Talk, TalkContext, TalkDay as Day, TalkItem as Item, TalkItemPatch as ItemPatch, TalkItemValues as ItemValues, TalkManual as Manual,
  TalkMessage as Message, TalkOrigin as Origin, TalkPreview as Preview, TalkResult as Result, TalkWrapItem as WrapItem,
} from '../../../shared/talk.ts'

/** 能点了跳过去的对象。 */
export type ObjectKind = 'task' | 'block' | 'session' | 'entry'

/** 用户「指着」的东西：输入框里一枚可去掉的小标签。标签上看得到的才会带进这句话。时段和日子的叫法跟着语言和今天走，画的时候再拼（words.ts 的 pointWord）。 */
export type Pointed =
  | { kind: 'blocks'; ids: Id[]; label: string }
  | { kind: 'task'; id: Id; label: string }
  | { kind: 'project'; id: Id; label: string }
  | { kind: 'range'; startAt: number; endAt: number }
  | { kind: 'day'; date: LocalDate }
  /** 小窗：「只记下」会存到哪（明确选的或默认归属），说给 Agent 时也带上它指的任务或项目。收件箱不放标签。 */
  | { kind: 'save'; label: string; taskId?: Id; projectId?: Id }

/**
 * 现在为什么说不了话，和 ai.ts 的 aiAvailability 同一个口径：dsh 没开、正在连、连接出错、选定的 profile 不在线、还没选发给谁、
 * 没有模型；no-agent 是都好、但 Agent 用不了（插件太旧之类）。说法和办法各不一样，「打开 dsh」只解决得了其中几种。
 */
export type AgentOff = 'offline' | 'connecting' | 'error' | 'profile' | 'no-target' | 'no-model' | 'no-agent'
