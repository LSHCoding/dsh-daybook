// 日历上还没确认的：把预览里有时段的条目变成和真实块、真实专注一样的数据，进同一套切天、并排的计算（V0.1.9 talk-spec 3、7）。
// 只有正展开的那一段带编号；放着的只留虚线边。过夜没确认的不画。

import { useMemo, useRef } from 'react'
import type { Talk, TalkItem } from '../../../../shared/talk.ts'
import { tTalk } from '../../../../shared/i18n/talk.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { localDateOf } from '../../../../shared/time.ts'
import type { CalendarBlock, CalendarFocusInterval, Id, LocalDate } from '../../../../shared/types.ts'
import { BLOCK_MIN_TEXT_PX, HOUR_PX, layoutWeekDay, type DaySegment, type FocusSegment, type PlanSlice, type WeekDayLayout } from '../../calendar.ts'
import { useAgent, type AgentState } from '../client.ts'
import type { Pointed } from '../types.ts'
import { dayWord, isArchive, isComplete, isPlaced, lastPreview } from '../words.ts'

/** 没说多久的先画这么长，下边敞开。 */
const ROUGH_MS = 60 * 60_000

export interface Ghost {
  /** 画在日历数据里的 ID；真实的块 ID 不会以它开头。 */
  id: string
  talkId: Id
  item: TalkItem
  startAt: number
  endAt: number
  /** 属于正展开的那一段：带编号、有底色。 */
  open: boolean
  /** 话发出去了，等新的一版。 */
  stale: boolean
}
type GhostBlock = CalendarBlock & { ghost: Ghost }
type GhostFocus = CalendarFocusInterval & { ghost: Ghost }

export const ghostOf = (item: CalendarBlock): Ghost | null => (item as Partial<GhostBlock>).ghost ?? null
export const ghostOfFocus = (interval: CalendarFocusInterval): Ghost | null => (interval as Partial<GhostFocus>).ghost ?? null

/** 写入之后任务会是完成的：改状态，或者改任务时一起勾上。 */
const completes = (item: TalkItem): boolean => isComplete(item) || (item.kind === 'edit_task' && item.done === true)

// 同一个虚线块始终给同一份数据：日列按引用判断要不要重画，每次都新建的话，改一条预览整个格子都要重画。
const blockCache = new WeakMap<Ghost, GhostBlock>()
export function asBlock(ghost: Ghost): GhostBlock {
  const known = blockCache.get(ghost)
  if (known !== undefined) return known
  const { item } = ghost
  const { project } = item
  const block: GhostBlock = {
    ghost,
    block: {
      id: ghost.id, kind: item.kind === 'routine' ? 'routine' : 'task', taskId: null, projectId: project?.id ?? null, title: item.title,
      startAt: ghost.startAt, endAt: ghost.endAt, tz: '', note: '', source: 'user', proposalId: null, createdAt: 0, updatedAt: 0,
    },
    taskTitle: item.title,
    taskStatus: null,
    projectId: project?.id ?? null,
    projectName: project?.name ?? null,
    projectColor: project?.color ?? null,
    overdue: false,
    archived: false,
  }
  blockCache.set(ghost, block)
  return block
}

const focusCache = new WeakMap<Ghost, GhostFocus>()
/** 真实的区间号都是正数，虚线的用负数，不会撞上。 */
let focusSeq = 0
function asFocus(ghost: Ghost): GhostFocus {
  const known = focusCache.get(ghost)
  if (known !== undefined) return known
  const { item } = ghost
  const interval: GhostFocus = {
    ghost,
    intervalId: --focusSeq,
    sessionId: ghost.id,
    taskId: null,
    taskTitle: item.title,
    projectColor: item.project?.color ?? null,
    ...(item.project === null ? {} : { projectName: item.project.name }),
    startAt: ghost.startAt,
    endAt: ghost.endAt,
  }
  focusCache.set(ghost, interval)
  return interval
}

/** 一段话里和日历有关的那部分：别的（来回的话、它在干什么）变了，日历不用重画。 */
interface PendingTalk {
  id: Id
  open: boolean
  stale: boolean
  items: TalkItem[]
  /** 刚写入、日历还没读回来的那几条。 */
  rows: Array<{ n: number; objectId: Id | null; removed: boolean }>
}

const ghostId = (talkId: Id, n: number): string => `talk:${talkId}:${n}`

function pendingOf(talks: readonly Talk[], openId: Id | null, landing: ReadonlyMap<string, Ghost>): PendingTalk[] {
  const out: PendingTalk[] = []
  for (const talk of talks) {
    // 过夜没确认的不画；正商量着过了零点的，还在眼前，照样画
    const live = talk.live && (!talk.expired || talk.id === openId)
    const rows = talk.results
      .filter(row => !row.undone && landing.has(ghostId(talk.id, row.n)))
      .map(row => ({ n: row.n, objectId: row.objectId, removed: row.later.some(change => change.what === 'removed') }))
    if (live || rows.length > 0) {
      const items = live ? lastPreview(talk)?.items ?? [] : []
      out.push({ id: talk.id, open: talk.id === openId, stale: talk.busy !== null, items, rows })
    }
  }
  return out
}

/**
 * 选出和日历有关的部分，写成字符串：talk.event 每次都带整段新对象，按引用比的话，它每换一行「在看今天的日程」日历就要重画一次。
 * 别的状态（草稿、指着哪一条）变了时 talks 还是同一个，直接用上次的结果，打字时不会反复算。
 */
function pendingSelector(landing: ReadonlyMap<string, Ghost>): (state: AgentState) => string {
  let last: { talks: AgentState['talks']; openId: AgentState['openId']; key: string } | null = null
  return ({ talks, openId }) => {
    if (last === null || last.talks !== talks || last.openId !== openId) {
      last = { talks, openId, key: JSON.stringify(pendingOf(talks, openId, landing)) }
    }
    return last.key
  }
}

export interface OpenOnCalendar {
  blocks: GhostBlock[]
  focus: GhostFocus[]
  /** 正展开那一段的，按编号；格子上下沿的提示和自动滚动用。 */
  mine: Ghost[]
  marks: Marks
  /** 只有截止、没有时段的：画在那天的截止栏。 */
  dues: ReadonlyMap<LocalDate, ReadonlyArray<{ talkId: Id; item: TalkItem }>>
}

/** 真实的块上要画的记号，按块或任务的 ID。 */
export interface Marks {
  /** 等着挪走、归档的：在原位置变淡。 */
  leaving: ReadonlySet<Id>
  /** 要归档的：变淡再加虚线框。 */
  archiving: ReadonlySet<Id>
  /** 要标成完成的：打虚线勾。 */
  checking: ReadonlySet<Id>
}
export const NO_MARKS: Marks = { leaving: new Set(), archiving: new Set(), checking: new Set() }

const sameSet = (a: ReadonlySet<Id>, b: ReadonlySet<Id>): boolean => a.size === b.size && [...a].every(id => b.has(id))

/**
 * 日历上要画虚线的。刚写入的那几条多留一会儿，直到日历重读回来：写入的事件比日历的数据先到，不留的话会空一下。
 * blocks、focus 是日历读到的真实数据，还没读到时是 null。
 */
export function useOpenOnCalendar(blocks: readonly CalendarBlock[] | null, focus: readonly CalendarFocusInterval[] | null): OpenOnCalendar {
  const landing = useRef(new Map<string, Ghost>())
  const selector = useRef<((state: AgentState) => string) | null>(null)
  selector.current ??= pendingSelector(landing.current)
  const key = useAgent(selector.current)
  const marks = useRef(NO_MARKS)
  return useMemo(() => {
    const kept = landing.current
    const shown = new Map<string, Ghost>()
    const leaving = new Set<Id>()
    const archiving = new Set<Id>()
    const checking = new Set<Id>()
    const dues = new Map<LocalDate, Array<{ talkId: Id; item: TalkItem }>>()
    const talks = JSON.parse(key) as PendingTalk[]
    for (const { id: talkId, open, stale, items } of talks) {
      for (const item of items) {
        if (isPlaced(item) && item.startAt !== undefined) {
          const endAt = item.endAt ?? item.startAt + ROUGH_MS
          const next: Ghost = { id: ghostId(talkId, item.n), talkId, item, startAt: item.startAt, endAt, open, stale }
          // 没变的那几块沿用原来的对象，它们所在的日列就不用重画
          const before = kept.get(next.id)
          const ghost = before !== undefined && JSON.stringify(before) === JSON.stringify(next) ? before : next
          kept.set(ghost.id, ghost)
          shown.set(ghost.id, ghost)
        }
        const target = item.blockId ?? item.taskId
        if (item.kind === 'move' && target !== undefined) leaving.add(target)
        if (isArchive(item) && target !== undefined) {
          leaving.add(target)
          archiving.add(target)
        }
        if (completes(item) && target !== undefined) checking.add(target)
        if (item.kind === 'task' && item.startAt === undefined && item.due != null) {
          dues.set(item.due.date, [...dues.get(item.due.date) ?? [], { talkId, item }])
        }
      }
    }
    for (const [id, ghost] of kept) {
      if (shown.has(id)) continue
      const row = talks.find(talk => talk.id === ghost.talkId)?.rows.find(one => one.n === ghost.item.n)
      if (row === undefined || row.objectId === null || row.removed || landed(ghost, row.objectId, blocks, focus)) {
        kept.delete(id)
        continue
      }
      shown.set(id, { ...ghost, open: false, stale: false })
      if (ghost.item.kind === 'move') leaving.add(row.objectId)
    }
    const ghosts = [...shown.values()]
    const old = marks.current
    if (!sameSet(old.leaving, leaving) || !sameSet(old.archiving, archiving) || !sameSet(old.checking, checking)) {
      marks.current = { leaving, archiving, checking }
    }
    return {
      blocks: ghosts.filter(ghost => ghost.item.kind !== 'focus').map(asBlock),
      focus: ghosts.filter(ghost => ghost.item.kind === 'focus').map(asFocus),
      mine: ghosts.filter(ghost => ghost.open).sort((a, b) => a.item.n - b.item.n),
      marks: marks.current,
      dues,
    }
  }, [key, blocks, focus])
}

/** 写进去的那一条，日历已经读到了。 */
function landed(
  ghost: Ghost, objectId: Id, blocks: readonly CalendarBlock[] | null, focus: readonly CalendarFocusInterval[] | null,
): boolean {
  if (ghost.item.kind === 'focus') return focus === null || focus.some(one => one.sessionId === objectId)
  if (blocks === null) return true
  // 挪的块一直都在，读到的不是原来的时间才算；新的块读到就算，不要求时间对得上：你可能已经又把它挪走了，等着对时间虚线就再也收不掉
  const found = blocks.find(({ block }) => block.id === objectId)?.block
  if (found === undefined || ghost.item.kind !== 'move') return found !== undefined
  return found.startAt === ghost.startAt || (ghost.item.was?.startAt != null && found.startAt !== ghost.item.was.startAt)
}

/** 块或它的任务在名单里。 */
export const listed = (set: ReadonlySet<Id>, { block }: CalendarBlock): boolean => (
  set.has(block.id) || (block.taskId !== null && set.has(block.taskId))
)

/** 这一天有没有要画记号的块；没有就给同一个空的，别的日子的预览变了，这一列不用重画。 */
export const marksOf = (marks: Marks, segments: readonly DaySegment[]): Marks => (
  // 要归档的都在 leaving 里，不用另外看
  segments.some(({ item }) => listed(marks.leaving, item) || listed(marks.checking, item)) ? marks : NO_MARKS
)

/** 选中的块带进输入框的标签：「明天的「写引言」」「周四的 2 个块」。 */
export function blocksPointed(locale: Locale, items: readonly CalendarBlock[], tz: string, today: LocalDate): Pointed | null {
  const [first] = items
  if (first === undefined) return null
  const days = new Set(items.map(item => localDateOf(item.block.startAt, tz)))
  const day = dayWord(locale, localDateOf(first.block.startAt, tz), today)
  const label = items.length === 1
    ? tTalk(locale, 'talk.grid.pointBlock', { day, title: first.block.kind === 'routine' ? first.block.title : first.taskTitle ?? '' })
    : tTalk(locale, days.size === 1 ? 'talk.grid.pointBlocks' : 'talk.grid.pointBlocksMixed', { day, count: items.length })
  return { kind: 'blocks', ids: items.map(item => item.block.id), label }
}

// ───────────────────────────── 按天沿用 ─────────────────────────────

const sameFields = (a: object, b: object): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.is(Reflect.get(a, key), Reflect.get(b, key)))
}

/** 两个列表逐项的字段都一样。 */
export const sameList = (a: readonly object[], b: readonly object[]): boolean => (
  a.length === b.length && a.every((one, index) => sameFields(one, b[index] ?? {}))
)

/** 内容没变的那几天沿用上一次的数组：一条预览、一段计时中的专注变了，只有它那一列重画。 */
export function useSteadyDays<T extends object>(next: ReadonlyMap<LocalDate, readonly T[]>): ReadonlyMap<LocalDate, readonly T[]> {
  const kept = useRef(next)
  return useMemo(() => {
    const before = kept.current
    kept.current = new Map([...next].map(([day, list]) => {
      const old = before.get(day)
      return [day, old !== undefined && sameList(old, list) ? old : list]
    }))
    return kept.current
  }, [next])
}

/** 内容一样就沿用上一次的那个集合（正在拖的那几块：拖一路，它们一直是同几个）。 */
export function useSteadySet(next: ReadonlySet<Id>): ReadonlySet<Id> {
  const kept = useRef(next)
  if (!sameSet(kept.current, next)) kept.current = next
  return kept.current
}

// ───────────────────────────── 布局 ─────────────────────────────

interface Minutes {
  startMin: number
  endMin: number
}
const meets = (a: Minutes, b: Minutes): boolean => a.startMin < b.endMin && b.startMin < a.endMin

/**
 * 一天的布局。没定的块和别的计划一起并排，但不收进「+N」：收进去就看不见、点不到了，所以放不下时先给它们排列，收起的是已有的块。
 * 等着挪走的块留在原来的位置，不参加并排：不然只往后推半小时的一段，新旧两块会各占半边。
 */
export function layoutWithOpen(
  plan: readonly DaySegment[], open: readonly DaySegment[], leaving: ReadonlySet<Id>, focus: readonly FocusSegment[],
  visibleStart: number, maxColsOf: (full: boolean) => number,
): WeekDayLayout {
  const stays = plan.filter(segment => !listed(leaving, segment.item))
  if (open.length === 0 && stays.length === plan.length) return layoutWeekDay(plan, focus, visibleStart, maxColsOf)
  const layout = layoutWeekDay([...stays, ...open], focus, visibleStart, maxColsOf)
  const isOpen = (segment: DaySegment): boolean => ghostOf(segment.item) !== null
  const byStart = (a: DaySegment, b: DaySegment): number => a.startMin - b.startMin
  for (const more of layout.more.filter(item => item.hidden.some(isOpen))) {
    // 和它连着重叠的一整簇
    const cluster = [...more.hidden]
    for (let grown = true; grown;) {
      const next = layout.plans.filter(slice => !cluster.includes(slice.segment) && cluster.some(segment => meets(segment, slice)))
      grown = next.length > 0
      cluster.push(...next.map(slice => slice.segment))
    }
    const columns: DaySegment[][] = []
    const place = (segment: DaySegment): void => {
      const free = columns.find(list => !list.some(other => meets(other, segment)))
      if (free === undefined) columns.push([segment])
      else free.push(segment)
    }
    cluster.filter(isOpen).sort(byStart).forEach(place)
    const needed = columns.length + 1
    cluster.filter(segment => !isOpen(segment)).sort(byStart).forEach(place)
    const cols = Math.min(columns.length, Math.max(more.cols, needed))
    const hidden = columns.length > cols ? columns.slice(cols - 1).flat().sort(byStart) : []
    const shown = columns.slice(0, hidden.length > 0 ? cols - 1 : cols)
    layout.plans = [
      ...layout.plans.filter(slice => !cluster.includes(slice.segment)),
      ...shown.flatMap((list, col) => list.map((segment): PlanSlice => ({
        key: segment.key,
        segment,
        startMin: segment.startMin,
        endMin: segment.endMin,
        col,
        cols,
        tiny: (segment.endMin - segment.startMin) / 60 * HOUR_PX < BLOCK_MIN_TEXT_PX,
        full: more.full,
      }))),
    ]
    layout.more = layout.more.flatMap((item) => {
      if (item !== more) return [item]
      if (hidden.length === 0) return []
      const startMin = Math.min(...hidden.map(segment => segment.startMin))
      const endMin = Math.max(...hidden.map(segment => segment.endMin))
      return [{ ...more, startMin, endMin, col: cols - 1, cols, hidden }]
    })
  }
  const before = layoutWeekDay(plan, focus, visibleStart, maxColsOf).plans.filter(slice => listed(leaving, slice.segment.item))
  // 先画旧的，虚线盖在上面
  return { ...layout, plans: [...before, ...layout.plans] }
}

/** 虚线块落在哪天。 */
export const dayOfGhost = (ghost: Ghost, tz: string): LocalDate => localDateOf(ghost.startAt, tz)
