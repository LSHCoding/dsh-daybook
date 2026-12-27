// daybook_preview 的参数和内部条目之间的换算（V0.1.9 design-spec 2.1、2.4）。参数的定稿在工具定义里（mcp/），
// 这里按它校验、规范化：不合格的逐条说清楚让模型重交，说得清的小毛病（多余的字段、重了的编号）由程序改好并记下来。
//
// 几条不能省的规矩：
// - 编号由程序定：第一版按日子和钟点从上往下排，之后不变，去掉的空着，新加的往后排。模型重排了编号要认回来，
//   不然「第 2 条改成休息」就改到别的事上去了。
// - 用户手改过、模型这次没带的字段，沿用用户的（红线 1）。
// - 跨零点的任务块、日常块拆成两条；专注可以跨。

import { DaybookError } from '../../../../shared/errors.ts'
import { addDays, isLocalClock, isLocalDate, localDateMinutesToEpoch, parseHhMm } from '../../../../shared/time.ts'
import { TALK_ITEM_KINDS, type TalkItemKind } from '../../../../shared/talk.ts'
import type { Id, Task } from '../../../../shared/types.ts'
import { v, validate } from '../../../../shared/validate.ts'
import { PROPOSAL_LIMITS } from '../proposals.ts'
import { dropNul, LIMITS } from '../params.ts'
import { dueOf, dueWhenMoved, isTimed, pointsElsewhere, ruleLines, taskIdOf } from './items.ts'
import type { PreviewItemArgs, TalkRulesPort } from './ports.ts'
import type { DraftItem, GoneItem, ItemChanges, ItemDue, TalkRecord } from './record.ts'
import { MINUTE, type World } from './world.ts'

const MAX_ITEMS = 50
const ESTIMATE = v.number({ integer: true, min: 1, max: 1_000_000 })
const DAY_MS = 24 * 60 * MINUTE

/** 每种条目认哪些字段；别的丢掉，回话里说一声。 */
const FIELDS: Readonly<Record<TalkItemKind, readonly string[]>> = {
  task: ['title', 'projectId', 'dueDate', 'dueTime', 'estimateMinutes', 'note'],
  task_block: ['title', 'taskId', 'projectId', 'start', 'end', 'sameTaskAs', 'done', 'dueDate', 'dueTime', 'estimateMinutes', 'note'],
  routine: ['title', 'projectId', 'start', 'end', 'note'],
  focus: ['title', 'taskId', 'projectId', 'start', 'end', 'note'],
  move: ['blockId', 'start', 'end', 'dueDate'],
  edit_routine: ['blockId', 'title', 'projectId'],
  edit_task: ['taskId', 'title', 'dueDate', 'dueTime', 'projectId', 'estimateMinutes', 'archived'],
  status: ['taskId', 'status'],
  note: ['body', 'target'],
  rule: ['file', 'edits'],
}
/** 这几种条目里 null 有意思：清掉。别处的 null 当没给。 */
const CLEARS: Partial<Record<TalkItemKind, readonly string[]>> = {
  edit_task: ['dueDate', 'dueTime', 'projectId', 'estimateMinutes'],
  edit_routine: ['projectId'],
  // 「不要截止」：说过的截止去掉，已有任务原来的不动（keptDue）。「不要项目」：手选过的也去掉
  task: ['dueDate', 'projectId'],
  task_block: ['dueDate', 'projectId'],
  routine: ['projectId'],
  focus: ['projectId'],
  move: ['dueDate'],
}

type Raw = Record<string, unknown>

export type OfferArgs = { do: 'remove_block'; blockId: Id } | { do: 'start_focus'; taskId: Id | null; title: string }

export interface PreviewArgs {
  /** 没给是 null：预览不动，只是问一句、给个按钮。 */
  items: DraftItem[] | null
  question: { text: string; options: Array<{ label: string; detail?: string }> } | null
  remarks: Array<{ text: string; items: number[] }>
  offers: OfferArgs[]
  approved: boolean
  only: number[] | null
  notes: string[]
}

export type PreviewArgsResult = { ok: true; value: PreviewArgs } | { ok: false; errors: string[] }

/** 现在这份没确认的预览；没有时 items、trash 都是空的、top 是 0。 */
export type PreviousPreview = Pick<TalkRecord, 'items' | 'trash' | 'top'> & Partial<Pick<TalkRecord, 'notWritten'>>

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? dropNul(value).trim() : ''
}

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/

/** 本地时间 → 时间点；T24:00 是那天结束。 */
function epochOf(value: unknown, tz: string): number | null {
  const match = typeof value === 'string' ? DATE_TIME.exec(value) : null
  const date = match?.[1]
  const minutes = parseHhMm(match?.[2] ?? '')
  return date === undefined || !isLocalDate(date) || minutes === null ? null : localDateMinutesToEpoch(date, minutes, tz)
}

/** ownNumbers：编号是调用方自己的（外部 Agent 核对），照原样留着，不重排。 */
export function readPreviewArgs(
  world: World, rules: TalkRulesPort, previous: PreviousPreview, args: unknown, options: { ownNumbers?: boolean } = {},
): PreviewArgsResult {
  const errors: string[] = []
  const notes: string[] = []
  if (!isRecord(args)) return { ok: false, errors: ['The arguments must be an object.'] }
  if (args.items !== undefined && args.items !== null && !Array.isArray(args.items)) return { ok: false, errors: ['items must be an array of objects.'] }
  const given: unknown[] | null = Array.isArray(args.items) ? args.items : null
  if (given !== null && given.length > MAX_ITEMS) return { ok: false, errors: [`At most ${MAX_ITEMS} items.`] }
  if (given?.some(item => !isRecord(item)) === true) return { ok: false, errors: ['items must be an array of objects.'] }

  // 空清单当没给：预览是整份交的，全都不要了要由用户点「算了」，不能因为模型漏填就清空
  let items: DraftItem[] | null = null
  let renumber = (n: number): number => n
  if (given !== null && given.length > 0) {
    const read = readItems(world, rules, previous, given as Raw[], errors, notes, options.ownNumbers === true)
    items = read.items
    renumber = read.renumber
  } else if (given !== null && previous.items.length > 0) {
    notes.push('items was empty, so the preview was kept as it was.')
  }

  const question = readQuestion(args.question, errors)
  const offers = readOffers(world, args.offers, errors)
  const known = new Set((items ?? previous.items).map(x => x.n))
  const remarks = (Array.isArray(args.remarks) ? args.remarks : []).flatMap((raw: unknown) => {
    const text = isRecord(raw) ? textOf(raw.text) : textOf(raw)
    if (text === '') return []
    const about = isRecord(raw) && Array.isArray(raw.items) ? raw.items.filter((n): n is number => typeof n === 'number').map(renumber) : []
    return [{ text: text.slice(0, PROPOSAL_LIMITS.reason), items: [...new Set(about.filter(n => known.has(n)))] }]
  })
  let only: number[] | null = null
  if (Array.isArray(args.only) && args.only.length > 0) {
    only = [...new Set(args.only.filter((n): n is number => typeof n === 'number').map(renumber))]
    if (only.length === 0 || only.some(n => !known.has(n))) errors.push(`only: use numbers of this preview (${[...known].join(', ')}).`)
  }
  if (errors.length === 0 && known.size === 0 && question === null && offers.length === 0 && remarks.length === 0) {
    errors.push('Nothing to show: give items, a question or an offer. When there is nothing to record, answer in text without this tool.')
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] }
  return { ok: true, value: { items, question, remarks, offers, approved: args.approved === true, only, notes } }
}

function readQuestion(raw: unknown, errors: string[]): PreviewArgs['question'] {
  if (raw === undefined || raw === null) return null
  const text = isRecord(raw) ? textOf(raw.text) : ''
  if (!isRecord(raw) || text === '') {
    errors.push('question needs text.')
    return null
  }
  const options = (Array.isArray(raw.options) ? raw.options : []).flatMap((option: unknown) => {
    const label = isRecord(option) ? textOf(option.label) : textOf(option)
    const detail = isRecord(option) ? textOf(option.detail) : ''
    return label === '' ? [] : [{ label, ...(detail === '' ? {} : { detail }) }]
  })
  return { text, options: options.slice(0, 4) }
}

function readOffers(world: World, raw: unknown, errors: string[]): OfferArgs[] {
  return (Array.isArray(raw) ? raw : []).flatMap((offer: unknown): OfferArgs[] => {
    if (!isRecord(offer)) return []
    const id = (value: unknown): Id | null => (typeof value === 'string' && value !== '' ? value : null)
    if (offer.do === 'remove_block') {
      const block = world.block(id(offer.blockId))
      if (block === null) errors.push('offers: remove_block needs blockId of an existing block.')
      return block === null ? [] : [{ do: 'remove_block', blockId: block.id }]
    }
    if (offer.do === 'start_focus') {
      const taskId = id(offer.taskId)
      if (taskId !== null && world.task(taskId) === null) errors.push('offers: taskId was not found.')
      return [{ do: 'start_focus', taskId, title: textOf(offer.title).slice(0, LIMITS.title) }]
    }
    errors.push('offers: do must be remove_block or start_focus.')
    return []
  })
}

// ───────────────────────────── 条目 ─────────────────────────────

/** 一条的内容指纹：模型把没变的条目换了编号时，靠它认回来。 */
function fingerprint(x: PreviewItemArgs | Raw): string {
  return JSON.stringify([x.kind, x.title, x.taskId, x.blockId, x.start, x.end, x.body, x.status, x.file].map(value => value ?? null))
}

/** 说的是不是同一件：指着已有的任务、块的看 ID，新的看标题。 */
function sameThing(x: DraftItem, raw: Raw): boolean {
  if (typeof raw.blockId === 'string') return raw.blockId === x.blockId
  if (typeof raw.taskId === 'string') return raw.taskId === x.taskId
  // 同一个新任务的后几段不写标题
  if (raw.title === undefined && typeof raw.sameTaskAs === 'number') return x.group !== undefined
  return textOf(raw.title) === x.title
}

/** 去掉这种条目不认的、空着的字段。 */
function clean(raw: Raw, kind: TalkItemKind, at: string, notes: string[]): Raw {
  const out: Raw = { kind }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'n' || key === 'kind' || value === undefined || value === '') continue
    if (value === null && CLEARS[kind]?.includes(key) !== true) continue
    // 挪动时截止只有「别跟着动」一种说法，新的截止要用 edit_task
    if (FIELDS[kind].includes(key) && (kind !== 'move' || key !== 'dueDate' || value === null)) out[key] = value
    // 顺手填的 false 不值得说
    else if (value !== false) notes.push(`${at}: ${key} is not used for ${kind} and was ignored.`)
  }
  return out
}

function readItems(
  world: World, rules: TalkRulesPort, previous: PreviousPreview, given: readonly Raw[], errors: string[], notes: string[],
  ownNumbers: boolean,
): { items: DraftItem[]; renumber: (n: number) => number } {
  const kinds: readonly string[] = TALK_ITEM_KINDS
  const said = given.map((raw, index) => (typeof raw.n === 'number' && Number.isInteger(raw.n) && raw.n >= 1 ? raw.n : -(index + 1)))
  const at = (index: number): string => `Item ${(said[index] ?? 0) > 0 ? said[index] : `#${index + 1}`}`
  given.forEach((raw, index) => {
    if (typeof raw.kind !== 'string' || !kinds.includes(raw.kind)) errors.push(`${at(index)}: unknown kind.`)
    if (said.indexOf(said[index] ?? 0) !== index) errors.push(`${at(index)}: the number is used twice. Every item needs its own number.`)
  })
  if (errors.length > 0) return { items: [], renumber: n => n }

  const cleaned = given.map((raw, index) => clean(raw, raw.kind as TalkItemKind, at(index), notes))
  let last = Math.max(0, ...said)
  const numbers = ownNumbers ? said.map(n => (n > 0 ? n : ++last)) : assignNumbers(world, previous, cleaned, said, notes)
  let items = cleaned.map((raw, index) => readItem(world, rules, previous, raw, numbers[index] ?? 0, at(index), errors, notes))
  joinSlots(items, cleaned, said, previous, errors, at)
  if (errors.length > 0) return { items: [], renumber: n => n }
  settleDues(world, items)
  // 外部 Agent 核对时不比：告诉它「和现在一样」等于让它猜日常块的标题
  if (!ownNumbers) for (const x of items) dropUnchanged(world, x)
  if (!ownNumbers && previous.top === 0) {
    // 之后的版本由对话服务去掉：那时要看用户有没有手改过
    const idle = items.filter(changesNothing)
    if (idle.length > 0 && idle.length === items.length) errors.push(NOTHING_CHANGES)
    else notes.push(...idle.map(x => leftOut(x.n)))
    items = items.filter(x => !idle.includes(x))
  }

  let top = Math.max(previous.top, ...numbers)
  items = items.flatMap((x) => {
    const second = secondHalf(world, x, () => ++top)
    return second === null ? [x] : [x, second]
  })
  const byWhen = new Map(said.map((n, index) => [n, numbers[index] ?? n]))
  if (ownNumbers || previous.top > 0) return { items: items.sort((a, b) => a.n - b.n), renumber: n => byWhen.get(n) ?? n }

  // 第一版：先按显示的样子排好（日子、钟点，没时段的在后）再编号
  const sorted = [...items].sort((a, b) => (a.startAt ?? Infinity) - (b.startAt ?? Infinity) || a.n - b.n)
  const first = new Map(sorted.map((x, index) => [x.n, index + 1]))
  for (const x of sorted) x.n = first.get(x.n) ?? x.n
  return { items: sorted, renumber: n => first.get(byWhen.get(n) ?? n) ?? n }
}

/**
 * 每一条真正的编号。已有的编号照旧；内容和上一版的另一条一模一样、只是号变了的，认回原来的号；
 * 去掉过的内容对得上算恢复；其余都是新加的，从用过的最大编号往后排。
 */
function assignNumbers(
  world: World, previous: PreviousPreview, cleaned: readonly Raw[], said: readonly number[], notes: string[],
): number[] {
  const old = new Map(previous.items.map(x => [x.n, x]))
  const prints = new Map(previous.items.map(x => [x.n, fingerprint(toArgs(world, x, previous.items))]))
  // 它给的号在上一版里就是这件事：照旧。几段首尾相接、整体推迟一段时，内容会和别的号一字不差，不能先按内容认
  const claimed = new Map<number, number>()
  cleaned.forEach((raw, index) => {
    const x = old.get(said[index] ?? 0)
    if (x !== undefined && x.kind === raw.kind && sameThing(x, raw) && ![...claimed.values()].includes(x.n)) claimed.set(index, x.n)
  })
  // 剩下的里，一字不差的拿回原来的号
  cleaned.forEach((raw, index) => {
    if (claimed.has(index)) return
    const print = fingerprint(raw)
    const same = [...prints].filter(([, other]) => other === print).map(([number]) => number)
    const n = same.includes(said[index] ?? 0) ? said[index] : same.length === 1 ? same[0] : undefined
    if (n !== undefined && ![...claimed.values()].includes(n)) claimed.set(index, n)
  })
  // 剩下的照模型给的号；那个号被认走了，说明它按时间重排过：用空出来的、说的是同一件事的那个号，不然手改过的东西会跑到别的条目上
  const settled = said.map((n, index) => {
    const mine = claimed.get(index)
    if (mine !== undefined) return mine
    if (![...claimed.values()].includes(n)) return n
    const raw = cleaned[index] ?? {}
    const free = previous.items.filter(x => ![...claimed.values()].includes(x.n) && x.kind === raw.kind && sameThing(x, raw))
    const [only] = free
    if (only === undefined || free.length > 1) return n
    claimed.set(index, only.n)
    return only.n
  })
  let top = Math.max(previous.top, 0)
  const used = new Set<number>()
  const out = settled.map((n, index) => {
    const raw = cleaned[index] ?? {}
    if (old.has(n) && !used.has(n)) {
      used.add(n)
      return n
    }
    const gone = previous.trash.find(x => x.n === n)
    if (gone !== undefined && gone.kind === raw.kind && (raw.title === undefined || sameThing(gone, raw)) && !used.has(n)) {
      used.add(n)
      return n
    }
    return ++top
  })
  const moved = out.flatMap((n, index) => ((said[index] ?? 0) > 0 && said[index] !== n ? [`${said[index]} is now ${n}`] : []))
  if (moved.length > 0 && previous.top > 0) notes.push(`Numbers were corrected: ${moved.join(', ')}.`)
  return out
}

function readItem(
  world: World, rules: TalkRulesPort, previous: PreviousPreview, raw: Raw, n: number, at: string, errors: string[], notes: string[],
): DraftItem {
  const kind = raw.kind as TalkItemKind
  const fail = (message: string): void => {
    errors.push(`${at}: ${message}`)
  }
  const before = [...previous.items, ...previous.trash].find(x => x.n === n)
  // 换了种类（没定时间的任务定了时间）时，除了手改过的，别的都按新的来
  const old = before !== undefined && before.kind === kind ? before : undefined
  const swapped = before !== undefined && pointsElsewhere(before, {
    ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}), ...(typeof raw.blockId === 'string' ? { blockId: raw.blockId } : {}),
  })
  const x: DraftItem = { n, kind, title: textOf(raw.title), projectId: null, due: { mode: 'none' } }
  if (x.title.length > PROPOSAL_LIMITS.title) fail(`title is longer than ${PROPOSAL_LIMITS.title} characters.`)

  // 任务
  const taskId = typeof raw.taskId === 'string' ? raw.taskId : null
  const task = world.task(taskId)
  if (raw.taskId !== undefined && task === null) {
    fail('taskId was not found. Use an id you were given or from daybook_list_tasks; for a new task leave taskId out and give title.')
  } else if (task !== null) {
    if (task.archivedAt !== null && raw.archived !== false) fail('that task is archived and read-only.')
    x.taskId = task.id
    if (kind !== 'edit_task') x.title = task.title
    x.projectId = task.projectId
    if (kind === 'task_block') x.due = keptDue(old?.taskId === task.id ? old : undefined, raw.dueDate === null)
    if (old?.taskId === task.id && old.joined === true) Object.assign(x, { joined: true, group: old.group })
  } else if (kind === 'edit_task' || kind === 'status') {
    fail(`${kind} needs taskId of an existing task.`)
  }

  // 项目
  const projectId = typeof raw.projectId === 'string' ? raw.projectId : null
  if (projectId !== null && !world.projectUsable(projectId)) fail('projectId was not found. Use an id from daybook_list_projects, or leave it out.')
  if (task === null) {
    if (projectId !== null) x.projectId = projectId
    else if (before?.edited?.project !== undefined && raw.projectId === undefined) x.projectId = before.projectId
    else if (kind === 'routine' && raw.projectId === undefined) x.projectId = world.routineProject()
  }

  if (isTimed(x)) readTimes(world, raw, x, at, errors)
  if (kind === 'move') {
    if (raw.dueDate === null) x.due = REFUSED
    else if (x.blockId !== undefined) x.due = old?.blockId === x.blockId && !(old.due.mode === 'user' && old.due.shared === true) ? old.due : dueWhenMoved(world, x.blockId)
  }

  // 截止和预计
  const { dueDate, dueTime } = raw
  if (dueDate !== undefined && dueDate !== null && !isLocalDate(dueDate)) fail('dueDate must be written as YYYY-MM-DD.')
  if (dueTime !== undefined && dueTime !== null && !isLocalClock(dueTime)) fail('dueTime must be written as HH:mm.')
  const hasDate = typeof dueDate === 'string' || (kind === 'edit_task' && dueDate === undefined && task?.dueDate !== null)
  if (typeof dueTime === 'string' && !hasDate) fail('dueTime needs dueDate.')
  const estimate = raw.estimateMinutes
  if (estimate !== undefined && estimate !== null && validate(ESTIMATE, estimate) !== null) {
    fail('estimateMinutes must be a whole number of minutes.')
  }
  if (kind === 'task' || kind === 'task_block') {
    if (typeof dueDate === 'string') {
      const time = typeof dueTime === 'string' ? dueTime : null
      // 照抄回来的「一起改到……」还是那一个，时段再变时要重新算
      x.due = old?.due.mode === 'user' && old.due.date === dueDate && old.due.time === time ? old.due : { mode: 'user', date: dueDate, time }
    } else if (before?.edited?.due !== undefined && !swapped && (dueDate === undefined || (before.due.mode === 'user' && before.due.date === null))) {
      // 用户自己填的截止，模型没提就留着；明说 null 才去掉。用户自己去掉的，null 就是照抄
      x.due = before.due
    } else if (dueDate === null && kind === 'task_block' && task !== null && task.dueDate !== null) {
      notes.push(`${at}: the task keeps its own due date ${task.dueDate}. dueDate null in a task_block only drops a new due date.`)
    }
    if (typeof estimate === 'number') x.estimateMinutes = estimate
  }
  if (kind === 'task_block' && task === null && typeof raw.done === 'boolean') x.done = raw.done

  // 放不进标题的
  if (raw.note !== undefined) {
    const note = textOf(raw.note)
    if (note.length > PROPOSAL_LIMITS.note) fail(`note is longer than ${PROPOSAL_LIMITS.note} characters.`)
    // 专注记录自己没有地方放备注，只有补建任务时能写进任务说明
    if (kind === 'focus' && (x.taskId !== undefined || x.projectId === null)) {
      notes.push(`${at}: a focus record has no place for a note, so note was ignored.`)
    } else if (note !== '') {
      x.note = note
    }
  }

  switch (kind) {
    case 'task':
      if (x.title === '') fail('title is required.')
      break
    case 'edit_task':
    case 'edit_routine': {
      const changes: ItemChanges = {}
      if (x.title !== '') changes.title = x.title
      if (raw.projectId !== undefined) changes.projectId = projectId
      if (kind === 'edit_task') {
        if (dueDate !== undefined) Object.assign(changes, { dueDate, dueTime: typeof dueTime === 'string' ? dueTime : null })
        else if (dueTime !== undefined) Object.assign(changes, { dueDate: task?.dueDate ?? null, dueTime })
        if (estimate !== undefined) changes.estimateMinutes = estimate as number | null
        if (typeof raw.archived === 'boolean') changes.archived = raw.archived
      } else {
        const block = world.block(typeof raw.blockId === 'string' ? raw.blockId : null)
        if (block === null) fail('edit_routine needs blockId of an existing block.')
        else if (block.kind !== 'routine') fail(`that block belongs to a task. Use edit_task with taskId ${block.taskId ?? ''}.`)
        else Object.assign(x, { blockId: block.id, projectId: block.projectId, title: block.title })
      }
      if (Object.keys(changes).length === 0) {
        fail(kind === 'edit_task' ? 'edit_task changes nothing.' : 'edit_routine needs title or projectId. To change its time use move.')
      }
      if (task !== null) x.title = task.title
      x.changes = { ...userChanges(swapped ? undefined : old), ...changes }
      break
    }
    case 'status':
      if (raw.status !== 'todo' && raw.status !== 'doing' && raw.status !== 'done') fail('status must be todo, doing or done.')
      else x.status = raw.status
      if (task !== null) Object.assign(x, slotOf(world, task.id))
      break
    case 'note': {
      const body = typeof raw.body === 'string' ? dropNul(raw.body).trim() : ''
      if (body === '') fail('body is required.')
      if (body.length > LIMITS.body) fail('body is too long.')
      x.body = body
      x.title = body.split('\n', 1)[0] ?? body
      x.target = readTarget(world, raw.target, fail)
      if (raw.target === undefined && old?.edited?.target !== undefined && old.target !== undefined) x.target = old.target
      break
    }
    case 'rule':
      readRule(rules, raw, x, fail)
      break
    case 'task_block':
    case 'routine':
    case 'focus':
    case 'move':
      break
  }
  if (before?.edited !== undefined) {
    x.edited = swapped && x.changes !== undefined ? {} : { ...before.edited }
    if (swapped) delete x.edited.due
  }
  return x
}

/** 用户说了截止不要改：任务原来的不动，晚于它也不再问要不要一起改。 */
const REFUSED: ItemDue = { mode: 'keep', asked: true, refused: true }

/**
 * 已有任务的一段，模型这次没给新的截止（dropped：明说了 null）。old 是上一版的同一条。
 * - 上一版是模型填的（用户说了「截止周五」）：没再给就是不要了，任务原来的截止不动。坑：以前一直留着，说了「不要截止」照样写进去。
 * - 上一版是用户答应「截止一起改到……」来的（forEnd），或者任务是这段对话刚建的（joined，撤回后又成了新任务）：
 *   模型不一定照抄回来，只有明说 null 才去掉。
 */
function keptDue(old: DraftItem | undefined, dropped: boolean): ItemDue {
  if (dropped) return REFUSED
  if (old === undefined || (old.due.mode === 'user' && old.due.forEnd === undefined && old.joined !== true)) return { mode: 'keep' }
  return old.due
}

/**
 * 同一个任务在预览里有几条时，截止只由一条去写，别的跟着它（shared）：不然挪时间块会把刚说的截止又带走，
 * 程序还会拿旧的截止问「晚于截止，要不要一起改」。改了、去掉了哪一条之后都要重算。
 * - 有 edit_task 明说了的，由那条写；写回的就是现在的值，等于说了不要改；
 * - 没有的话，看哪一段带着用户说的新截止，再看哪一段会把截止带着走（follow）；
 * - 哪一条上说了不要改，对整个任务算数。用户答应过「一起改到……」的那几段不动，由 moveDues 管。
 */
export function settleDues(world: World, items: readonly DraftItem[]): void {
  for (const x of items) {
    if (x.due.mode === 'user' && x.due.shared === true) x.due = x.kind === 'move' && x.blockId !== undefined ? dueWhenMoved(world, x.blockId) : { mode: 'keep' }
  }
  for (const { kind, taskId, changes } of items) {
    if (kind !== 'edit_task' || taskId === undefined || changes?.dueDate === undefined) continue
    const task = world.task(taskId)
    const isSame = task !== null && changes.dueDate === task.dueDate && (changes.dueTime ?? null) === task.dueTime
    for (const x of items) {
      if (x.taskId !== taskId || (x.kind !== 'move' && x.kind !== 'task_block')) continue
      if (x.due.mode === 'follow' || (x.due.mode === 'keep' && x.due.refused !== true)) {
        x.due = isSame ? REFUSED : { mode: 'user', date: changes.dueDate, time: changes.dueTime ?? null, shared: true }
      }
    }
  }
  const slots = items.filter(x => (x.kind === 'move' || x.kind === 'task_block') && x.taskId !== undefined)
  for (const taskId of new Set(slots.map(x => x.taskId))) {
    if (items.some(x => x.kind === 'edit_task' && x.taskId === taskId && x.changes?.dueDate !== undefined)) continue
    const mine = slots.filter(x => x.taskId === taskId)
    if (mine.length < 2) continue
    const own = mine.findLast(x => x.due.mode === 'user' && x.due.forEnd === undefined)
    const isRefused = own === undefined && mine.some(x => x.due.mode === 'keep' && x.due.refused === true)
    const source = own ?? (isRefused ? undefined : mine.find(x => x.due.mode === 'follow'))
    const due = source === undefined ? undefined : dueOf(world, source)
    if (!isRefused && due === undefined) continue
    for (const x of mine) {
      if (x === source || (x.due.mode !== 'keep' && x.due.mode !== 'follow')) continue
      x.due = due === undefined ? REFUSED : { mode: 'user', date: due?.date ?? null, time: due?.time ?? null, shared: true }
    }
  }
}

/** 交来的全是和现在一样的：没有预览可给，让它直接告诉用户。 */
export const NOTHING_CHANGES = 'Nothing here changes anything: these are the values it already has. Do not call daybook_preview again; tell the user so in one sentence.'
export const leftOut = (n: number): string => `Item ${n} was left out: it changes nothing.`

/** 改任务、改日常块的一条，要改的和现在全都一样。 */
export function changesNothing(x: DraftItem): boolean {
  return x.changes !== undefined && Object.keys(x.changes).length === 0
}

/** 和现在一样的不算改：模型改截止时常把标题、项目照抄一遍，留着的话预览会把同一个标题划掉再写一遍，还说「改标题」。 */
function dropUnchanged(world: World, x: DraftItem): void {
  const { changes } = x
  const now: (Pick<Task, 'title' | 'projectId'> & Partial<Pick<Task, 'dueDate' | 'dueTime' | 'estimateMinutes' | 'archivedAt'>>) | null
    = x.kind === 'edit_task' ? world.task(x.taskId) : world.block(x.blockId)
  if (changes === undefined || now === null) return
  if (changes.title === now.title) delete changes.title
  if (changes.projectId === now.projectId) delete changes.projectId
  if (changes.dueDate !== undefined && changes.dueDate === now.dueDate && (changes.dueTime ?? null) === (now.dueTime ?? null)) {
    delete changes.dueDate
    delete changes.dueTime
  }
  if (changes.estimateMinutes !== undefined && changes.estimateMinutes === now.estimateMinutes) delete changes.estimateMinutes
  if (now.archivedAt !== undefined && changes.archived === (now.archivedAt !== null)) delete changes.archived
}

/** 改任务、改日常块：用户在预览上手改过、模型这次没带的，留着。 */
function userChanges(old: DraftItem | undefined): ItemChanges {
  const { edited, changes } = old ?? {}
  if (edited === undefined || changes === undefined) return {}
  return {
    ...(edited.title === undefined || changes.title === undefined ? {} : { title: changes.title }),
    ...(edited.project === undefined || changes.projectId === undefined ? {} : { projectId: changes.projectId }),
    ...(edited.due === undefined || changes.dueDate === undefined ? {} : { dueDate: changes.dueDate, dueTime: changes.dueTime ?? null }),
  }
}

function readTimes(world: World, raw: Raw, x: DraftItem, at: string, errors: string[]): void {
  const fail = (message: string): void => {
    errors.push(`${at}: ${message}`)
  }
  const startAt = epochOf(raw.start, world.tz())
  let endAt = raw.end === undefined ? undefined : epochOf(raw.end, world.tz())
  if (x.kind === 'move') {
    const block = world.block(typeof raw.blockId === 'string' ? raw.blockId : null)
    if (block === null) {
      fail('move needs blockId of an existing block, from daybook_get_schedule.')
      return
    }
    x.blockId = block.id
    if (block.taskId !== null) x.taskId = block.taskId
    Object.assign(x, world.faceOf(block))
    // 只说了新的开始：长短不变
    if (startAt !== null) endAt ??= raw.end === undefined ? startAt + block.endAt - block.startAt : endAt
  }
  if (startAt === null) {
    fail('start is required, written as YYYY-MM-DDTHH:mm. Without a start time use kind task, or ask the user.')
    return
  }
  x.startAt = startAt
  if (endAt === null) {
    fail('end must be written as YYYY-MM-DDTHH:mm (or T24:00), or left out when the user did not say it.')
    return
  }
  if (endAt === undefined) return
  if (endAt <= startAt) fail('end is not after start. When it runs past midnight, write the end on the next day.')
  else if (endAt - startAt > DAY_MS) fail('longer than 24 hours. Ask the user.')
  else if (x.kind === 'move' && endAt > world.dayStart(addDays(world.dateOf(startAt), 1))) fail('a block cannot run past midnight. Ask the user.')
  x.endAt = endAt
}

/** 改状态那一条显示的时段：最近开始过的那一块，没有就是下一块。只为看得清说的是哪一件，不参与写入。 */
function slotOf(world: World, taskId: Id): Partial<DraftItem> {
  const blocks = world.blocksOfTask(taskId)
  const block = blocks.findLast(b => b.startAt <= world.now()) ?? blocks[0]
  return block === undefined ? {} : { blockId: block.id, startAt: block.startAt, endAt: block.endAt }
}

function readTarget(world: World, raw: unknown, fail: (message: string) => void): NonNullable<DraftItem['target']> {
  if (!isRecord(raw) || raw.kind === 'inbox') return { kind: 'inbox' }
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (raw.kind === 'task' && world.task(id) !== null) return { kind: 'task', id }
  if (raw.kind === 'project' && world.project(id) !== null) return { kind: 'project', id }
  fail(`target.id is not a known ${raw.kind === 'project' ? 'project' : 'task'}.`)
  return { kind: 'inbox' }
}

function readRule(rules: TalkRulesPort, raw: Raw, x: DraftItem, fail: (message: string) => void): void {
  const file = textOf(raw.file)
  let before: string
  try {
    before = rules.read(file).text
  } catch (error) {
    // 文件在、只是编码不对：说成没有这个文件，模型会换个名字再试
    fail(error instanceof DaybookError && error.code === 'daybook/rules/not-utf8'
      ? 'this file is not UTF-8 text, so it cannot be changed. Tell the user to save it as UTF-8 first.'
      : 'no such file in the rules folder.')
    return
  }
  const edits = (Array.isArray(raw.edits) ? raw.edits : []).filter(isRecord)
    .map(edit => ({ find: typeof edit.find === 'string' ? edit.find : '', replace: typeof edit.replace === 'string' ? edit.replace : '' }))
  if (edits.length === 0) fail('edits is required.')
  const applied = applyEdits(before, edits)
  if (typeof applied !== 'string') {
    const problem = applied.count === 0 ? 'does not occur in the file' : `occurs ${applied.count} times`
    fail(`find ${problem}: ${JSON.stringify(applied.find.slice(0, 60))}. Copy a longer piece exactly.`)
    return
  }
  if (applied === before) fail('edits change nothing.')
  Object.assign(x, { file, title: file, before, after: applied, edits, lines: ruleLines(before, applied) })
}

const eolIn = (text: string): string | undefined => /\r?\n/.exec(text)?.[0]

/**
 * 每一处 find 必须恰好出现一次：改错地方比不改更糟。返回改后的全文，或者对不上的那一处。
 * 换行两种都认：Windows 上检出的文件常是 CRLF，模型照着抄出来的只有 \n。换上去的跟着原处的换行，原处没有就跟着文件。
 */
export function applyEdits(
  text: string, edits: ReadonlyArray<{ find: string; replace: string }>,
): string | { find: string; count: number } {
  let next = text
  for (const { find, replace } of edits) {
    const pattern = find.split(/\r?\n/).map(line => line.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('\\r?\\n')
    const hits = find === '' ? [] : [...next.matchAll(new RegExp(pattern, 'g'))]
    const [hit] = hits
    if (hit === undefined || hits.length > 1) return { find, count: hits.length }
    const eol = eolIn(hit[0]) ?? eolIn(next) ?? '\n'
    next = `${next.slice(0, hit.index)}${replace.replace(/\r?\n/g, eol)}${next.slice(hit.index + hit[0].length)}`
  }
  return next
}

/** sameTaskAs → 同一个新任务的几段共用一个 group，标题、项目、截止都跟着第一段。 */
function joinSlots(
  items: DraftItem[], cleaned: readonly Raw[], said: readonly number[], previous: PreviousPreview, errors: string[],
  at: (index: number) => string,
): void {
  const past = [...previous.items, ...previous.trash]
  const groups = new Set([...past, ...previous.notWritten ?? []].map(x => x.group))
  items.forEach((x, index) => {
    if (x.kind !== 'task_block' || x.taskId !== undefined) return
    // 顺着 sameTaskAs 找到打头的那条；指自己、绕成一圈时当它自己打头
    let root = index
    const seen = new Set([index])
    for (;;) {
      const next = cleaned[root]?.sameTaskAs
      if (typeof next !== 'number') break
      const found = said.indexOf(next)
      if (found < 0 || items[found]?.kind !== 'task_block') {
        errors.push(`${at(index)}: sameTaskAs must be the number of a task_block in this preview.`)
        return
      }
      if (seen.has(found)) break
      seen.add(found)
      root = found
    }
    const first = items[root]
    if (first === undefined) return
    if (root === index) {
      // 打头的那条被去掉、由后一段接着：沿用原来的组，前一次写入建的任务才对得上
      const old = past.find(y => y.n === x.n && y.kind === 'task_block' && y.taskId === undefined)
      const holder = items.find((y, i) => i < index && y.group !== undefined && y.group === old?.group)
      // 去掉了一段又要回来：给它看的两条都只有标题，看不出原来是同一个任务，照抄回来也还是同一个
      const copied = (y: DraftItem): boolean => past.find(z => z.n === y.n)?.title === y.title
      const back = holder !== undefined && copied(holder) && copied(x) && previous.trash.some(y => y.n === x.n || y.n === holder.n)
      if (back) {
        // 以一直留在预览里的那段为准：去掉别的那段之后，标题、项目可能手改过
        const stays = previous.items.some(y => y.n === x.n) ? x : holder
        const { title, projectId, due } = stays
        Object.assign(stays === x ? holder : x, { title, projectId, due })
      }
      x.group = old?.group !== undefined && (holder === undefined || back) ? old.group : freeGroup(x.n, groups)
      groups.add(x.group)
      return
    }
    if (first.taskId !== undefined) {
      // 这一段的截止用户自己改过：以他的为准
      const due = x.edited?.due === undefined ? first.due : x.due
      Object.assign(x, { taskId: first.taskId, title: first.title, projectId: first.projectId, due })
      delete x.done
      return
    }
    x.group = `after:${root}`
    Object.assign(x, { title: first.title, projectId: first.projectId, due: first.due })
  })
  for (const x of items) {
    const root = /^after:(\d+)$/.exec(x.group ?? '')?.[1]
    if (root === undefined) continue
    const group = items[Number(root)]?.group
    if (group === undefined) delete x.group
    else x.group = group
  }
}

/**
 * 新任务的几段靠组名认作同一个。坑：组名按编号起，可第一版会按时间重新编号，去掉的、没写的那几条也还占着旧名字；
 * 撞上了，两个不相干的任务会并成一个，后一个的标题和截止都没了。所以只用没用过的。
 */
export function freeGroup(n: number, used: ReadonlySet<string | undefined>): string {
  let name = `g${n}`
  for (let i = 2; used.has(name); i++) name = `g${n}.${i}`
  return name
}

/** 跨零点的任务块、日常块：前一条到 24:00，后一条从次日零点起，接着编号。 */
function secondHalf(world: World, x: DraftItem, nextNumber: () => number): DraftItem | null {
  if ((x.kind !== 'task_block' && x.kind !== 'routine') || x.startAt === undefined || x.endAt === undefined) return null
  const midnight = world.dayStart(addDays(world.dateOf(x.startAt), 1))
  if (x.endAt <= midnight) return null
  const second: DraftItem = { ...x, n: nextNumber(), startAt: midnight, endAt: x.endAt }
  delete second.edited
  x.endAt = midnight
  return second
}

// ───────────────────────────── 条目 → 参数 ─────────────────────────────

/** 一条写回工具参数的样子。items 是整份预览：同一个新任务的后几段要写成 sameTaskAs。 */
export function toArgs(world: World, x: DraftItem | GoneItem, items: readonly DraftItem[] = []): PreviewItemArgs {
  const out: PreviewItemArgs = { n: x.n, kind: x.kind }
  const taskId = taskIdOf(world, x)
  const local = (ms: number): string => `${world.dateOf(ms)}T${clockOf(world, ms)}`
  if (isTimed(x)) {
    if (x.startAt !== undefined) out.start = local(x.startAt)
    if (x.endAt !== undefined) {
      const end = world.endOf(x.endAt)
      out.end = `${end.date}T${end.clock}`
    }
  }
  switch (x.kind) {
    case 'move':
      return { ...out, ...(x.blockId === undefined ? {} : { blockId: x.blockId }) }
    case 'edit_task':
    case 'edit_routine': {
      const { dueDate, dueTime, ...rest } = x.changes ?? {}
      return {
        ...out, ...(x.kind === 'edit_routine' ? { blockId: x.blockId ?? '' } : { taskId: x.taskId ?? '' }), ...rest,
        ...(dueDate === undefined ? {} : { dueDate, ...(dueTime === undefined || dueTime === null ? {} : { dueTime }) }),
      }
    }
    case 'status':
      return { ...out, ...(x.taskId === undefined ? {} : { taskId: x.taskId }), ...(x.status === undefined ? {} : { status: x.status }) }
    case 'note':
      return { ...out, body: x.body ?? '', target: x.target ?? { kind: 'inbox' } }
    case 'rule':
      return { ...out, file: x.file ?? '', edits: x.edits ?? [] }
    case 'task':
    case 'task_block':
    case 'routine':
    case 'focus':
      break
  }
  const first = x.kind === 'task_block' && x.group !== undefined && taskId === undefined
    ? items.filter(y => y.kind === 'task_block' && y.group === x.group && taskIdOf(world, y) === undefined).reduce<DraftItem>((a, b) => (b.n < a.n ? b : a), x)
    : x
  if (first !== x) return { ...out, sameTaskAs: first.n, ...(x.note === undefined ? {} : { note: x.note }) }
  if (taskId !== undefined) out.taskId = taskId
  else {
    out.title = x.title
    // 日常不写就进默认的项目，没有项目的要写明
    if (x.projectId !== null || x.kind === 'routine') out.projectId = x.projectId
  }
  if (x.due.mode === 'user' && x.due.shared !== true && x.due.date !== null) Object.assign(out, { dueDate: x.due.date, ...(x.due.time === null ? {} : { dueTime: x.due.time }) })
  if (x.done !== undefined) out.done = x.done
  if (x.estimateMinutes !== undefined) out.estimateMinutes = x.estimateMinutes
  if (x.note !== undefined) out.note = x.note
  return out
}

function clockOf(world: World, ms: number): string {
  const { date, clock } = world.endOf(ms)
  return date === world.dateOf(ms) ? clock : '00:00'
}
