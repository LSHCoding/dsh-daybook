// 「今天」页里和内置 Agent 的对话：主进程、小窗和主窗口共用的类型（V0.1.9 design-spec 2.1、4）。不 import node:*、DOM、Electron。
//
// 一段对话（Talk）从你说第一句开始，到写入、算了为止；放着没定的一直是同一段。模型只交预览（daybook_preview），
// 写库由程序在你确认之后照预览做（红线 3）。
// 给界面的是结构化的数据：「时间块（新建任务并标为完成）」这类句子由界面按语言拼（i18n/talk.ts），主进程不拼中文。

import type { ErrorInfo } from './errors.ts'
import type { EntryTarget, Id, LocalDate, ModelSource, TaskStatus } from './types.ts'

export interface TalkProject { id: Id; name: string; color: number }

/** 说话时指着的东西；date 是在哪一天的页上说的（补记、排那天的事）。 */
export interface TalkContext {
  date?: LocalDate
  range?: { startAt: number; endAt: number }
  blockIds?: Id[]
  taskId?: Id
  projectId?: Id
}

/**
 * 预览里一条的种类。
 * task 没排时间的新任务；task_block 给任务排时间（新任务或已有的）；routine 日常块；focus 补记专注；move 挪已有的块；
 * edit_task 改任务；edit_routine 改日常块的标题、项目；status 改任务状态；note 存想法；rule 改协作规则文件。
 */
export const TALK_ITEM_KINDS = ['task', 'task_block', 'routine', 'focus', 'move', 'edit_task', 'edit_routine', 'status', 'note', 'rule'] as const
export type TalkItemKind = typeof TALK_ITEM_KINDS[number]

export interface TalkDue { date: LocalDate; time: string | null }

/** 能比较、能手改的那几个字段：上一版的旧值（changed）、对象现在的值（was）都用它。 */
export interface TalkItemValues {
  kind?: TalkItemKind
  startAt?: number | null
  endAt?: number | null
  title?: string
  project?: TalkProject | null
  due?: TalkDue | null
  done?: boolean
  body?: string
  target?: TalkTarget
  status?: TaskStatus
}
export type TalkField = keyof TalkItemValues

export interface TalkTarget { kind: 'inbox' | 'project' | 'task'; id: Id | null; title: string }

export interface TalkItem {
  /** 编号。第一版从上往下排，之后不变；去掉的空着，新加的往后排。 */
  n: number
  kind: TalkItemKind
  title: string
  project: TalkProject | null
  startAt?: number
  /** 没说多久时没有它（preview.missing 里有这一条）。 */
  endAt?: number
  /** 已有的任务、时间块；新建的没有。 */
  taskId?: Id
  blockId?: Id
  /** 和第几条是同一个新任务（一件事排了几段）。 */
  sameAs?: number
  /** 写入后把任务标为完成（时段已经过去的新任务默认是）。 */
  done?: boolean
  /** 任务已经完成过，写入时改回未完成。 */
  reopen?: boolean
  /** 写入之后任务的截止；undefined 是这一条不动截止，null 是去掉截止。 */
  due?: TalkDue | null
  /** 截止是跟着这一段一起挪的（原截止正好等于这一段的结束）。 */
  dueFollows?: boolean
  /** edit_task 归档 / 取消归档。 */
  archived?: boolean
  estimateMinutes?: number | null
  /** status 的目标状态。 */
  status?: TaskStatus
  /** 放不进标题的要求、地点。 */
  note?: string
  /** 想法的全文（你的原话）。 */
  body?: string
  target?: TalkTarget
  /** rule：规则文件的相对路径，和加了、去掉了哪几行。 */
  file?: string
  lines?: Array<{ type: 'add' | 'del' | 'same'; text: string }>
  /** 对象现在的值：「原 14:00–15:00」「截止 周四（原 周五）」。只有这一条会改到的字段。 */
  was?: TalkItemValues
  /** 和上一版比变了的字段，值是上一版的。 */
  changed?: TalkItemValues
  /** 你手改过的字段。 */
  byUser?: TalkField[]
  /** 还没结束的专注：到这个时刻才能写。 */
  waitUntil?: number
  /** 上一次写这一条时没写成。 */
  failed?: ErrorInfo
}

/** 重叠：和同一份预览里的第几条，或者日历上已有的、别的段里还没确认的那一段。startAt、endAt 是真正重叠的那段。 */
export interface TalkOverlap {
  /** 写在哪一条下面。 */
  n: number
  startAt: number
  endAt: number
  with: { n: number } | { title: string; pending: boolean }
}

/** 写之前重查发现和你看到的不一样：每条一个原因。 */
export interface TalkDiffer {
  n: number
  reason: 'moved' | 'removed' | 'archived' | 'done' | 'changed' | 'now-past' | 'overlap' | 'rule-changed'
  startAt?: number
  endAt?: number
}

export type TalkGap = { n: number; what: 'duration' | 'title' }

export interface TalkPreview {
  version: number
  items: TalkItem[]
  /** 这一版刚去掉的，可以恢复；下一版就不留了。 */
  removed: Array<{ n: number; title: string }>
  /** 和上一版比：改了、加了、去掉了哪几条；第一版是 null。 */
  delta: { changed: number[]; added: number[]; removed: number[] } | null
  overlaps: TalkOverlap[]
  /** 晚于截止的那几条和它们的截止。 */
  late: Array<{ n: number; due: TalkDue }>
  missing: TalkGap[]
  /** 模型写的说明：项目拿不准、选这个空档的理由、没看懂的部分。 */
  remarks: Array<{ text: string; items: number[] }>
  differs?: TalkDiffer[]
}

/** 程序自己回的一句，没经过模型；字由界面拼，这时 text 是空串。 */
export type TalkNotice =
  /** 「先别写」：什么都没动。 */
  | { kind: 'held' }
  /** 说了「确认」，可没有等着确认的内容。 */
  | { kind: 'nothing-pending' }
  /** 说了「撤回」，可前面没有可以撤回的。 */
  | { kind: 'nothing-to-undo' }
  /** 说了「确认」，可还有缺项（preview.missing），补上才能写。 */
  | { kind: 'missing' }
  /** 说了「撤回第 2 条」，撤掉了写进去的这一条。 */
  | { kind: 'undone'; title: string }
  /** 说了「撤回」，有几条对象后来变了、撤不了，留着没动（那几行还在）。 */
  | { kind: 'undo-left' }

export interface TalkMessage {
  id: string
  role: 'user' | 'agent'
  at: number
  text: string
  notice?: TalkNotice
  /** 引出了第几版预览（写在你的那句话上）。 */
  previewVersion?: number
  /** 这句话带来了新条目：折起后「原话」里列它。 */
  addedItems?: boolean
}

/**
 * 等你回答的一句。model 是模型问的（text 是它的话）；duration、title、late 由程序问，界面按语言拼句子。
 * options 的 id 是 a、b、c、d；程序问的选项只给 value，字由界面拼。
 */
export type TalkQuestion =
  | { kind: 'model'; text: string; options: Array<{ id: string; label: string; detail?: string }> }
  | { kind: 'duration'; items: [number]; options: Array<{ id: string; minutes: number }> }
  | { kind: 'title'; items: [number]; options: [] }
  | { kind: 'late'; items: number[]; options: Array<{ id: string; move: boolean }> }
  | { kind: 'which-talk'; options: Array<{ id: string; talkId: string; label: string }> }
  /** 打字说了「撤回」，可写进去以后手改过：列出来，问还要不要撤（同 talk.undo 的 refused）。 */
  | { kind: 'undo'; refused: TalkUndone['refused']; options: Array<{ id: string; force: boolean }> }

/** 只能由你点的：删掉一个日常块或时间块、开始专注。 */
export interface TalkOffer {
  id: string
  action: 'remove-block' | 'start-focus'
  title: string
  startAt?: number
  endAt?: number
  done: boolean
}

/** 写入后的一行。后来的变化（挪走、删了、归档、勾完成）现算，当时的值不改。 */
export interface TalkResult {
  n: number
  kind: TalkItemKind
  objectKind: 'task' | 'block' | 'session' | 'entry' | 'rule'
  objectId: Id | null
  title: string
  project: TalkProject | null
  startAt?: number
  endAt?: number
  due?: TalkDue | null
  body?: string
  target?: TalkTarget
  file?: string
  done: boolean
  later: Array<{ what: 'moved'; startAt: number; endAt: number } | { what: 'removed' } | { what: 'archived' }>
  /** 写入时改掉的旧值，标到你下一次开口为止。 */
  editedFrom?: TalkItemValues
  undone: boolean
}

/** 它在干什么：由工具名翻译成一行灰字。 */
export type TalkStep = 'thinking' | 'reading-schedule' | 'reading-tasks' | 'reading-projects' | 'reading-entries' | 'searching' | 'previewing' | 'retrying'

export type TalkProblem =
  /** dsh 没开，或者没有能用的 Agent。 */
  | { kind: 'offline' }
  /** source 是发给了哪一家：鉴权失败时要说清是哪一家不认。 */
  | { kind: 'failed'; error: ErrorInfo; source?: ModelSource }
  | { kind: 'stopped' }

/** 当天的对话：模型记得的就是这里面说过的。和页面上的一段一段无关。 */
export interface TalkChat {
  /** 说过话了，可以开新的。 */
  started: boolean
  /** 刚开了新的、还没说话：能接回刚才那个。 */
  back: boolean
}

export interface Talk {
  id: Id
  /** note 是「只记下」，没给 Agent。 */
  kind: 'say' | 'note'
  /** 从哪天的页开始说的那一天（本地日期，按 startedAt 算）。 */
  date: LocalDate
  startedAt: number
  state: 'talking' | 'written' | 'dropped' | 'undone'
  messages: TalkMessage[]
  /** 最后一个是当前的；写入、算了之后留着只读。 */
  previews: TalkPreview[]
  /** 当前预览还没确认，能改、能写。 */
  live: boolean
  /** 过夜没确认：日历不画虚线，今天的页首合成一行。 */
  expired: boolean
  busy: { since: number; step: TalkStep } | null
  question: TalkQuestion | null
  offers: TalkOffer[]
  results: TalkResult[]
  /** 「只写 1 和 3」之后没写的那几条的编号。 */
  notWritten: number[]
  problem: TalkProblem | null
  /** 刚写入、刚算了，你还没再开口：显示「已写入 2 条　撤回 ⌘Z」。 */
  fresh: boolean
  /** 刚把一次修改并回来：改了几条，撤回也只撤这几条。 */
  changedCount?: number
  /** 并进了哪一段（这一段不再单独显示）。 */
  mergedInto?: Id
  context: TalkContext | null
}

/** 动手改一条；立刻生效，不等模型。 */
export interface TalkItemPatch {
  startAt?: number
  endAt?: number
  minutes?: number
  title?: string
  projectId?: Id | null
  body?: string
  target?: EntryTarget
  due?: TalkDue | null
}

export type TalkWrapAction = 'done' | 'tomorrow' | 'skip'

/** 那天的页上，不是商量出来的一行：手动排的、勾完成的、专注、手动记的想法。startAt、endAt 是排的时候的，后来挪走的在 later。 */
export interface TalkManual {
  id: string
  at: number
  kind: 'block' | 'routine' | 'task' | 'done' | 'focus' | 'note'
  objectKind: 'task' | 'block' | 'session' | 'entry'
  objectId: Id
  title: string
  startAt?: number
  endAt?: number
  project: TalkProject | null
  done: boolean
  later: TalkResult['later']
  target?: TalkTarget
}

/** 收个尾：过去了没完成的块、一小时以上的空白、今天到期没完成的。 */
export interface TalkWrapItem {
  id: string
  kind: 'block' | 'gap' | 'due'
  title: string
  startAt?: number
  endAt?: number
  taskId?: Id
  project: TalkProject | null
  actions: Array<TalkWrapAction | 'write'>
}

export interface TalkDay {
  date: LocalDate
  isToday: boolean
  manual: TalkManual[]
  /** 别的日子说的、落在这天的。 */
  late: Array<{ talkId: Id; at: number; saidOn: LocalDate; results: TalkResult[] }>
  /** 只在今天：过夜没确认的。 */
  stale: Array<{ talkId: Id; date: LocalDate; title: string; count: number }>
  wrap: { ready: boolean; items: TalkWrapItem[]; done: Array<{ itemId: string; action: TalkWrapAction; title: string }> }
}

/** 一个对象是哪一段商量出来的。 */
export interface TalkOrigin { talkId: Id; date: LocalDate; at: number; text: string; n: number }

/** 撤回的结果：有手改过的就一条都不撤，先列出来，带 force 再撤。 */
export interface TalkUndone {
  undone: number[]
  /**
   * n 是第几条；按钮（删掉、开始专注）和收个尾没有编号，写 0。一条改了几样就有几行，撤回会删掉用户东西的（has-more、focused）排在前面。
   * has-more：后来加了时间块、专注或想法；focused：已经记了一段时间的专注。
   */
  refused: Array<{
    n: number
    title: string
    reason: 'moved' | 'done' | 'status' | 'edited' | 'has-more' | 'focused' | 'rule-changed'
    startAt?: number
    endAt?: number
  }>
  /** 真撤的时候撤不了的那几条和原因：留着没动，其余照撤。 */
  failed?: Array<{ n: number; title: string; error: ErrorInfo }>
  /** 整段撤回：这一段重新展开，回到写入前的预览。 */
  reopened: boolean
  /** 实际动的是哪一段（并回来的修改会回到它自己那一段）。 */
  talkId: Id
}

// ───────────────────────────── 协作规则 ─────────────────────────────

export interface RulesFile {
  /** 相对路径，用 / 分隔。 */
  file: string
  /** 是不是初始版本里就有的，和初始版本比改过没有；用户自己加的 initial 为 false。 */
  initial: boolean
  changed: boolean
  bytes: number
  /** 没带进对话：总量超过上限，或者不是 UTF-8 编码。 */
  skipped: boolean
}

export interface RulesInfo {
  dir: string
  isDefault: boolean
  /** 文件夹读不了、没有 AGENTS.md。 */
  problem: 'missing' | 'no-agents-md' | 'unreadable' | null
  files: RulesFile[]
}

export interface RulesFileDetail {
  file: string
  text: string
  /** 初始版本的内容；不是初始版本里的文件是 null。 */
  initial: string | null
}

/** 放进系统提示词的规则总量上限（字节）。 */
export const RULES_MAX_BYTES = 64 * 1024
