// 日历的时间格（V0.1.2 spec 5.1；V0.1.9 从 WeekPage 拆出来，「今天」页也用）：给几天就画几天，可以不相邻。
// 计划是日历的主角（浅项目色底 + 左边一条实线），实际专注是每天右侧的窄轨道。
// 同类计划重叠时并排（calendar.ts 按日列的实际宽度算最多几列，放不下的收成「+N」）；打开时滚到「现在」，没有今天时滚到最早的块。
// 单击或拖选空白处、「安排时间」、⌘N、把待办拖进格子都打开贴着选区的快速新建浮层（QuickNew）；块可以拖动改时间、拖下边改时长
// （15 分钟吸附，重叠时弹冲突浮层）；点块开贴着块的详情浮层（BlockDetailPopover）。有浮层或选区时，第一次点空白只关闭，不新建。
// V0.1.9 加的：还没确认的虚线块（Ghost.tsx，拖动是改预览）、上下沿的提示、⌘点多选和一起拖、点日期翻到那天的页。
// 每个日列单独 memo：正在商量的一段每动一下都会来事件，只重画变了的那几列，所以给日列的东西引用要稳（open-ops.ts 的 useSteady*、下面的 actions）。

import {
  Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement,
} from 'react'
import { sessionName, taskStatusName, weekdayName } from '../../../../shared/i18n/common.ts'
import { pluralTalkKey } from '../../../../shared/i18n/talk.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'
import { addDays, formatLocalTime, localDateOf, localDateMinutesToEpoch, localParts, weekdayOf } from '../../../../shared/time.ts'
import type {
  BlockDraft, CalendarBlock, CalendarFocusInterval, CurrentSession, DueMarker, Id, LocalDate, ReconcileInfo, TaskListItem,
} from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import {
  DAY_MINUTES, EARLY_HOURS_END, HOUR_PX, groupDues, maxBlockColumns, minuteLabel, rangeOfDays,
  slotMinute, slotSelection, splitByDay, splitFocusByDay, weekScrollTop, type ActualSlice,
  type DaySegment, type FocusSegment, type MoreSlice, type PlanSlice, type WeekDayLayout,
} from '../../calendar.ts'
import { fitColumn } from '../../fit-text.ts'
import { colorClass, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, useTalkT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Popover, type PopoverRect } from '../../ui/Popover.tsx'
import { AiMark, Sparkle } from '../../ui/AiMark.tsx'
import { fieldsFromInitial, initialFromBlock, nextWholeHour, selectionDraft } from '../../main/block-form-model.ts'
import { BlockDetailPopover } from '../../main/dialogs/BlockDialog.tsx'
import { blockWhen, issueText } from '../../main/dialogs/BlockForm.tsx'
import { QuickNew, type QuickMore, type QuickSelection } from '../../main/dialogs/QuickNew.tsx'
import { useController, useMain, useMinute, useQuery, useToday } from '../../main/hooks.ts'
import { SessionDetailDialog } from '../../main/task/FocusSessions.tsx'
import { edit, hold, openDay, setHot, useAgent, useHint, useSaidIds, useSpokenDays } from '../client.ts'
import { ROOM_EVENT } from '../float-room.ts'
import { capital, nth } from '../words.ts'
import { DueGhost, GhostChip } from './Ghost.tsx'
import {
  asBlock, blocksPointed, dayOfGhost, ghostOf, ghostOfFocus, layoutWithOpen, listed, marksOf, useOpenOnCalendar, useSteadyDays,
  useSteadySet, type Ghost, type Marks, type OpenOnCalendar,
} from './open-ops.ts'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** 鼠标移动不到这个距离算点击，不算拖。 */
const DRAG_THRESHOLD_PX = 4
const BLOCK_DRAG_THRESHOLD_PX = 5
const STEP_MIN = 15
// 空的也用同一个：每次新建一个空数组，日列的 memo 就白做了
const NOTHING: ReadonlySet<Id> = new Set()
const NO_DRAGS: readonly DragState[] = []
const NO_SEGMENTS: readonly DaySegment[] = []
const NO_FOCUS: readonly FocusSegment[] = []
const NO_DRAG_ITEMS: ReadonlyMap<Id, CalendarBlock> = new Map()
const DEFAULT_COLUMN_WIDTH = { wide: 125, narrow: 94 } as const

type Pop =
  | { kind: 'quick'; selection: QuickSelection; taskId: Id | null; returnTo: HTMLElement | null }
  | { kind: 'more'; day: LocalDate; key: string; focus: Id | null }
  | { kind: 'moreDetail'; day: LocalDate; key: string; id: Id }
  | { kind: 'trace'; intervalId: number }
  | { kind: 'conflict' }
  | { kind: 'dueMore'; day: LocalDate }

/** 拖动、改时长中（或等冲突确认）的目标位置。 */
interface DragState {
  id: Id
  day: LocalDate
  startMin: number
  endMin: number
}

interface Move {
  item: CalendarBlock
  target: DragState
  draft: BlockDraft
}

/** 等确认的移动；多选后一起拖时有几块。 */
interface PendingMove {
  moves: Move[]
  overlaps: CalendarBlock[]
  resize: boolean
}

function hourOffset(minute: number, visibleStart: number): number {
  return ((minute - visibleStart) / 60) * HOUR_PX
}

/** 块的实际时长（分钟）。移动按它排，不按墙上起止相减：块跨过夏令时切换的那一小时时两者不同。 */
function blockLength(item: CalendarBlock): number {
  return Math.max(1, Math.round((item.block.endAt - item.block.startAt) / 60_000))
}

function blockTitle(item: CalendarBlock): string {
  return item.block.kind === 'routine' ? item.block.title : item.taskTitle ?? ''
}

/** 块在这一天里写出来的起止：连着前一天的从 00:00 起，连到后一天的写到 24:00。 */
function segmentTimes(segment: DaySegment, tz: string): { from: string; to: string } {
  const { block } = segment.item
  return {
    from: segment.continuesBefore ? '00:00' : formatLocalTime(block.startAt, tz),
    to: segment.continuesAfter || segment.endMin >= DAY_MINUTES ? '24:00' : formatLocalTime(block.endAt, tz),
  }
}

/** 一天里有几个「+N」（每簇一个），用日期加簇的 key 找到那一个。 */
function moreSelector(day: LocalDate, key: string): string {
  return `[data-more="${day}"][data-more-key="${key}"]`
}

function anchorOf(selector: string): () => PopoverRect | null {
  return () => document.querySelector(selector)?.getBoundingClientRect() ?? null
}

export interface DayGridHandle {
  /** 「安排时间」：从下一个整点开快速新建。 */
  schedule: () => void
  /** 滚到这天最早的一块虚线（点了预览里的日期）；那天还没换出来就等它。 */
  reveal: (day: LocalDate) => void
}

export interface DayGridProps {
  /** 几天，从左到右；可以不相邻，中间画一道粗分隔。 */
  days: readonly LocalDate[]
  /** 从外面调「安排时间」用；⌘N 已经接好。 */
  handle?: { current: DayGridHandle | null }
  /** 「安排时间」落在看不见的那一天（周日 23 点以后）：翻过去，翻到以后会接着开快速新建。不给就放在第一天。 */
  onShowDay?: (day: LocalDate) => void
  /** 点日期数字；不给时翻到那天的页（openDay）。 */
  onDay?: (day: LocalDate) => void
  /** 被抽屉盖住时。 */
  inert?: boolean
  /** 待办（快速新建里的候选）：页面已经读过就传进来，不传时快速新建自己读。 */
  tasks?: readonly TaskListItem[]
  /** 列头上方的一行说明（「加了周四、周五来对照　收起」）。 */
  lead?: ReactElement | null
  /** 快速新建开着时过了午夜：先不换天，等它关掉（不带日期的视图用）。 */
  onBusy?: (busy: boolean) => void
}

export function DayGrid({
  days: given, handle, onShowDay, onDay = openDay, inert = false, tasks, onBusy, lead = null,
}: DayGridProps): ReactElement {
  const controller = useController()
  const t = useT()
  const talkT = useTalkT()
  const platform = useMain(state => state.platform)
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  // 选中的待办只在有待办栏的页面（传了 tasks）拿来预填：别的页面看不出选着哪一条，也取消不掉
  const picking = tasks !== undefined
  const selected = useMain(state => (picking ? state.selectedTodo : null))
  const detailOpen = useMain(state => state.blockDialog?.mode === 'detail' ? state.blockDialog.id : null)
  const current = useMain(state => state.current)
  const reconcile = usePendingReconcile()
  // now 只给当前时间线用（整分走一次，和输入框左边的时刻同一个）；今天读总控里的 state.today。
  const now = useMinute()
  const [pop, setPopState] = useState<Pop | null>(null)
  const today = useToday()
  const quickOpen = pop?.kind === 'quick'
  useEffect(() => {
    onBusy?.(quickOpen)
  }, [quickOpen])
  // 调用方每次渲染给一个新数组也没关系
  const days = useMemo(() => given, [given.join()])
  // 补记昨天时今天仍在最左，不能按首尾取：按最早和最晚的那天
  const range = useMemo(() => rangeOfDays(days.toSorted(), tz), [days, tz])
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const focus = useQuery('sessions.range', range, ['sessions', 'tasks', 'projects'])
  // 待核对的会话：计时的那一段只画到最后活动，之后到现在是一段空心。
  const intervals = useMemo<CalendarFocusInterval[]>(() => (focus.data ?? []).map(interval => (
    reconcile !== null && interval.endAt === null && interval.sessionId === reconcile.session.id
      ? { ...interval, endAt: Math.max(interval.startAt + 60_000, reconcile.lastActivityAt) }
      : interval
  )), [focus.data, reconcile])
  // 「未结束」的区间：计时中的 endAt 是 null，但待核对的会话在 sessions.range 里已经被截到最后活动时间（endAt 不是 null），
  // 只认 endAt === null 的话待核对的轨道会画成普通的已结束区间。这里用会话自己的区间表找出它还没结束的那一段，按开始时间对上。
  const openIntervals = useMemo(() => {
    const pendingStart = reconcile?.session.intervals.find(interval => interval.endAt === null)?.startAt ?? null
    const isPending = (interval: CalendarFocusInterval): boolean => (
      reconcile !== null && pendingStart === interval.startAt && interval.sessionId === reconcile.session.id
    )
    return new Set((focus.data ?? [])
      .filter(interval => interval.endAt === null || isPending(interval))
      .map(interval => interval.intervalId))
  }, [focus.data, reconcile])
  // 还没确认的虚线块；商量出来、已经写入的不挂 AI 标记
  const open = useOpenOnCalendar(calendar.data?.blocks ?? null, focus.data)
  const said = useSaidIds()
  const segments = useMemo(() => splitByDay(calendar.data?.blocks ?? [], days, tz), [calendar.data, days, tz])
  const openSegments = useSteadyDays(useMemo(() => splitByDay(open.blocks, days, tz), [open.blocks, days, tz]))
  const actuals = useSteadyDays(useMemo(
    () => splitFocusByDay([...intervals, ...open.focus], days, tz, now),
    [intervals, open.focus, days, tz, now],
  ))
  const dues = useMemo(() => groupDues(calendar.data?.dueTasks ?? []), [calendar.data])

  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const savedScroll = useRef<number | null>(null)
  const openedFor = useRef<string | null>(null)
  const dragRef = useRef<DragState[] | null>(null)
  const suppressBlockClick = useRef(false)
  const openedOnDown = useRef<Id | null>(null)
  const escaped = useRef(false)
  // 正在进行的块拖动的收尾函数（移除 window 上的监听）：翻周、卸载时要结束这次手势，不然松手后照样按新一周的列移动。
  const pendingQuick = useRef<{ day: LocalDate; startMin: number } | null>(null)
  const gestureCleanup = useRef<(() => void) | null>(null)
  // 键盘 ⌥↑↓ 连按时，每个块最近一次提交的目标：写入和重读之间 props 里的块还是旧位置，后一次要接着前一次算。
  const nudged = useRef(new Map<Id, DragState>())
  // 按下「+N」「+N 项」时它的浮层是不是开着：「点外面」在 mousedown 里已经把浮层关了，随后的 click 要知道这一下只是关闭。
  const downMore = useRef<{ more: string | null; due: LocalDate | null } | null>(null)
  const [earlyExpanded, setEarlyExpanded] = useState(false)
  const [sessionDetail, setSessionDetail] = useState<Id | null>(null)
  const [drag, setDragState] = useState<DragState[] | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<Id>>(NOTHING)
  const [pending, setPending] = useState<PendingMove | null>(null)
  const [columnWidth, setColumnWidth] = useState<number>(
    () => (window.innerWidth < 1080 ? DEFAULT_COLUMN_WIDTH.narrow : DEFAULT_COLUMN_WIDTH.wide),
  )
  const visibleStart = earlyExpanded ? 0 : EARLY_HOURS_END
  const loadError = calendar.error ?? focus.error
  const loading = calendar.data === null && loadError === null
  const isCurrentWeek = days.includes(today)

  const setPop = (next: Pop | null): void => {
    setPopState(next)
  }
  const setDrag = (next: DragState[] | null): void => {
    dragRef.current = next
    setDragState(next)
  }

  const hiddenCount = useMemo(() => days.reduce((count, day) => count
    + [...segments.get(day) ?? [], ...openSegments.get(day) ?? []].filter(segment => segment.startMin < EARLY_HOURS_END).length
    + (actuals.get(day) ?? []).filter(segment => segment.startMin < EARLY_HOURS_END).length, 0), [days, segments, openSegments, actuals])

  // 上一次提交时开着的块详情。清理函数先于这一轮的 effect 跑，读到的正好是换周之前的那个。
  const shownDetail = useRef<Id | null>(null)
  // 翻周、换到别的周时，上一周留下的浮层、选区和块详情关掉。
  useEffect(() => () => {
    gestureCleanup.current?.()
    nudged.current.clear()
    setPopState(null)
    setDragState(null)
    dragRef.current = null
    setPending(null)
    setPicked(NOTHING)
    // 只关详情浮层：不带日期的 3 天视图每过午夜就换一次第一天，正在填的表单不能跟着没了。
    // 「在日历中查看」跳过来的同时打开了新的详情，那个要留着，所以只关换周之前就开着的。
    const dialog = controller.state.blockDialog
    if (dialog?.mode === 'detail' && dialog.id === shownDetail.current) controller.closeBlockDialog()
  }, [days[0]])
  useEffect(() => {
    shownDetail.current = detailOpen
  }, [detailOpen])

  // 「今天」页换旁边那几天时第一天不变，上面的清理不跑：正在拖的手势按旧的几列算，要停；浮层贴着的那天没了，也收起来。
  useEffect(() => {
    gestureCleanup.current?.()
    if (dragRef.current?.some(target => !days.includes(target.day)) === true) cancelMove()
    setPopState((prev) => {
      const at = prev === null ? null : prev.kind === 'quick' ? prev.selection.day : 'day' in prev ? prev.day : null
      return at !== null && !days.includes(at) ? null : prev
    })
  }, [days])

  // 读回新的块以后，键盘连按记下的目标作废（以读回的位置为准）。
  useEffect(() => {
    nudged.current.clear()
  }, [calendar.data])

  // 日列的实际宽度决定并排几列；量到的宽度变了（窗口缩放、开关待办栏）就重排。
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return undefined
    const measure = (): void => {
      const width = canvas.querySelector('.db-week-col')?.getBoundingClientRect().width ?? 0
      if (width > 0) setColumnWidth(prev => (Math.abs(prev - width) > 0.5 ? width : prev))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(canvas)
    return () => {
      observer.disconnect()
    }
    // 周和 3 天之间切换时画布宽度不变，ResizeObserver 不会回调，按列数重新量。
  }, [days.length])

  // 打开时的滚动位置（spec 5.1）：当前周让「现在」落在可见区上三分之一，别的周滚到最早的块或轨道；展开凌晨后回到顶，收起后回到展开前。
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element === null) return
    const key = days[0] ?? ''
    // 跳过来时已经打开了某个块的详情（任务详情、时间线的「在日历中查看」）：打开时就滚到这个块，不按「现在」算；
    // 它在凌晨折叠区里就先展开凌晨。
    const revealing = openedFor.current !== key && calendar.data !== null && detailOpen !== null
      ? days.flatMap(day => segments.get(day) ?? []).find(segment => segment.item.block.id === detailOpen)
      : undefined
    if (earlyExpanded && revealing === undefined) {
      element.scrollTop = 0
      return
    }
    if (savedScroll.current !== null) {
      element.scrollTop = savedScroll.current
      savedScroll.current = null
      return
    }
    // 别的周要等块和轨道读回来才知道最早的在哪；当前周也要等块读回来：截止行读回来前只有一行高，
    // 读回来后变高、可滚动的最大值变小，读回来之前算的位置会比「滚到底」少一截。用户已经滚过之后不再动。
    const ready = calendar.data !== null && (isCurrentWeek || focus.data !== null) || loadError !== null
    if (openedFor.current === key || !ready) return
    if (revealing !== undefined && revealing.startMin < EARLY_HOURS_END && !earlyExpanded) {
      setEarlyExpanded(true)
      return
    }
    openedFor.current = key
    const starts: number[] = []
    for (const day of days) {
      for (const segment of segments.get(day) ?? []) starts.push(segment.startMin)
      for (const segment of actuals.get(day) ?? []) starts.push(segment.startMin)
    }
    const parts = localParts(controller.now(), tz)
    element.scrollTop = weekScrollTop({
      visibleStart,
      viewHeight: element.clientHeight,
      maxTop: Math.max(0, element.scrollHeight - element.clientHeight),
      nowMinute: isCurrentWeek && revealing === undefined ? parts.hour * 60 + parts.minute : null,
      earliestMinute: revealing !== undefined ? revealing.startMin : starts.length === 0 ? null : Math.min(...starts),
    })
  }, [earlyExpanded, days[0], calendar.data, focus.data, loadError])

  const first = days[0] ?? today
  const nowMinute = (() => {
    const parts = localParts(now, tz)
    return parts.hour * 60 + parts.minute
  })()

  // ───────────── 快速新建 ─────────────

  const openQuick = (selection: QuickSelection, taskId: Id | null = selected, returnTo?: HTMLElement | null): void => {
    const active = document.activeElement
    if (selection.startMin < visibleStart) setEarlyExpanded(true)
    setPop({ kind: 'quick', selection, taskId, returnTo: returnTo ?? (active instanceof HTMLElement ? active : null) })
  }
  const schedule = (): void => {
    // 点击时才取当前时间（now 只给时间线用，每分钟刷新）。
    const next = nextWholeHour(controller.now(), tz)
    let day = next.date
    let startMin = next.startMin
    if (onShowDay !== undefined && isCurrentWeek && day > (days.at(-1) ?? day)) {
      // 周日 23 点以后，下一个整点是下周一 00:00：翻到那一周再开快速新建，不预填这一周第一天已经过去的时段。
      // 翻周时上一周的浮层会被清掉，所以等 days 换成新一周以后再开（见下面的 effect）。
      pendingQuick.current = { day, startMin }
      onShowDay(day)
      return
    }
    if (!days.includes(day)) {
      // 这一周没有那一天：放在这一周第一天的同一时刻。这个时刻可能落在那天夏令时的空档里（哈瓦那的午夜、纽约的 02:00），
      // 保存时会被往后推，可能和结束推到同一刻，表单一打开就是「结束时间必须晚于开始时间」，所以取切换后实际的日期和时刻。
      const startAt = localDateMinutesToEpoch(first, next.startMin, tz)
      const parts = localParts(startAt, tz)
      day = localDateOf(startAt, tz)
      startMin = parts.hour * 60 + parts.minute
    }
    openQuick({ day, startMin, endMin: Math.min(DAY_MINUTES, startMin + 60) })
  }
  // 「安排时间」翻到下一周以后接着开快速新建。这个 effect 排在翻周清理的后面，清理先关掉旧浮层，这里再开新的。
  useEffect(() => {
    const request = pendingQuick.current
    if (request === null || !days.includes(request.day)) return
    pendingQuick.current = null
    openQuick({ day: request.day, startMin: request.startMin, endMin: Math.min(DAY_MINUTES, request.startMin + 60) })
  }, [days[0]])
  const scheduleRef = useRef(schedule)
  scheduleRef.current = schedule
  useEffect(() => {
    const start = (): void => {
      scheduleRef.current()
    }
    controller.setQuickNew(start)
    if (handle !== undefined) {
      handle.current = {
        schedule: start,
        reveal: (day) => {
          setWanted({ day })
        },
      }
    }
    return () => {
      controller.setQuickNew(null)
      if (handle !== undefined) handle.current = null
    }
  }, [controller])

  const handleMore = (request: QuickMore, returnTo: HTMLElement | null): void => {
    setPop(null)
    // 浮层里的按钮换成对话框并关掉浮层：焦点先还给打开浮层的控件，对话框关掉时才回得去。
    returnTo?.focus({ preventScroll: true })
    if (request.kind === 'block') {
      controller.openBlockForm(request.initial, null, request.taskTitle)
      return
    }
    const { schedule: slot } = request
    controller.openTaskForm({
      projectId: null,
      selectAfterCreate: false,
      title: request.title,
      schedule: { date: slot.day, startMin: slot.startMin, endMin: slot.endMin },
    })
  }

  // ───────────── 块的拖动、改时长 ─────────────

  const dayAt = (x: number): LocalDate | null => {
    for (const column of canvasRef.current?.querySelectorAll<HTMLElement>('.db-week-col') ?? []) {
      const rect = column.getBoundingClientRect()
      if (x >= rect.left && x < rect.right) return column.dataset.day ?? null
    }
    return null
  }
  const draftOf = (item: CalendarBlock, target: DragState, resize: boolean): BlockDraft | null => {
    const draft = selectionDraft(fieldsFromInitial({
      kind: item.block.kind,
      taskId: item.block.taskId,
      title: item.block.title,
      date: target.day,
      startMin: target.startMin,
      endMin: target.endMin,
      note: item.block.note,
    }), tz)
    // 移动不改时长：块跨过夏令时切换的那一小时时，墙上分钟数算出的长度和实际毫秒时长不同，结束要按实际时长从新的开始往后推。
    // 改时长（resize）才按墙上的结束时刻换算。
    if (draft === null || resize) return draft
    return { ...draft, endAt: draft.startAt + (item.block.endAt - item.block.startAt) }
  }
  // committed：移动已经写入。键盘连按记下的目标要留到块重读回来（上面的 calendar.data 的 effect 清掉），
  // 写入后立刻清会让紧接着的下一次按键又从旧位置算；没写成（出错、被取消）时一并清掉。
  const cancelMove = (committed = false): void => {
    if (!committed) nudged.current.clear()
    setDrag(null)
    setPending(null)
    setPop(null)
  }
  const commitMove = async ({ moves, resize }: Pick<PendingMove, 'moves' | 'resize'>, acceptOverlap: boolean): Promise<void> => {
    // 移动只写起止，撤销也只把起止改回去：标题、备注等其余字段用块现在的值。
    // 以前撤销时把移动前的整块交回去，气泡还在的几秒里改过的标题、备注会被静默改回（红线 1）。
    const timesOf = ({ draft }: Move): { startAt: number; endAt: number } => ({ startAt: draft.startAt, endAt: draft.endAt })
    // 块的起止已经不是这次移动写入的值（又被挪过）时，主进程报 daybook/block/changed，不撤销，气泡说明原因
    const back = async (list: readonly Move[]): Promise<void> => {
      for (const move of list) {
        const { block } = move.item
        await controller.api.call('blocks.update', {
          id: block.id, draft: { startAt: block.startAt, endAt: block.endAt }, acceptOverlap: true, expectedTimes: timesOf(move),
        })
      }
    }
    const done: Move[] = []
    try {
      for (const move of moves) {
        // 一起拖的几块写到一半会和同伴的旧位置重叠，撞没撞上已经在 applyMove 里查过
        await controller.api.call('blocks.update', { id: move.item.block.id, draft: timesOf(move), acceptOverlap: acceptOverlap || moves.length > 1 })
        done.push(move)
      }
    } catch (error: unknown) {
      // 一起拖的写到一半没成：写进去的放回原处。放不回去的（又被别处改过）留在新位置，日历重读后看得到
      if (done.length > 0) {
        await back(done).catch(() => {})
        controller.bump(['blocks'])
      }
      cancelMove()
      controller.toastError(error)
      return
    }
    controller.bump(['blocks'])
    cancelMove(true)
    const only = moves.length === 1 ? moves[0] : undefined
    const text = only === undefined ? talkT('talk.grid.moved', { count: moves.length }) : t(resize ? 'week.resized' : 'week.moved', { when: blockWhen(locale, only.draft, tz, today) })
    controller.toast(text, 'info', {
      label: t('block.undo'),
      undo: true,
      run: () => {
        run(back(moves).finally(() => {
          controller.bump(['blocks'])
        }), (error: unknown) => {
          controller.toastError(error)
        })
      },
    })
  }
  /** 目标位置没有冲突就直接移动；和已有安排重叠时停下，贴着目标位置弹冲突浮层。 */
  const applyMove = async (items: ReadonlyArray<{ item: CalendarBlock; target: DragState }>, resize: boolean): Promise<void> => {
    const moves: Move[] = []
    const overlaps = new Map<Id, CalendarBlock>()
    const together = new Set(items.map(({ item }) => item.block.id))
    try {
      for (const { item, target } of items) {
        const draft = draftOf(item, target, resize)
        if (draft === null) {
          cancelMove()
          return
        }
        moves.push({ item, target, draft })
        const result = await controller.api.call('blocks.check', { draft, ignoreBlockId: item.block.id })
        if (result.errors[0] !== undefined) {
          cancelMove()
          controller.toast(issueText(t, result.errors[0]), 'error')
          return
        }
        if (!result.warnings.some(issue => issue.code === 'overlap')) continue
        for (const other of result.overlaps) if (!together.has(other.block.id)) overlaps.set(other.block.id, other)
      }
    } catch (error: unknown) {
      cancelMove()
      controller.toastError(error)
      return
    }
    if (overlaps.size > 0) {
      setPending({ moves, overlaps: [...overlaps.values()], resize })
      setDrag(moves.map(move => move.target))
      setPop({ kind: 'conflict' })
      return
    }
    await commitMove({ moves, resize }, false)
  }
  /** 虚线块拖到哪，预览里那一条就改成哪。拖着的时候到了新预览，先放进来再改：以你动手的为准。 */
  const settle = async (ghost: Ghost, target: DragState, resize: boolean): Promise<void> => {
    hold(false)
    const startAt = localDateMinutesToEpoch(target.day, target.startMin, tz)
    const endAt = resize ? localDateMinutesToEpoch(target.day, target.endMin, tz) : startAt + ghost.endAt - ghost.startAt
    // 还没说多久的，只挪开始不算答了时长
    await edit(ghost.talkId, ghost.item.n, resize ? { endAt } : ghost.item.endAt === undefined ? { startAt } : { startAt, endAt })
    setDrag(null)
  }
  // ⌘点多选：描边表示选中，按 ⌘J 带进输入框，也可以一起拖
  const pickedItems = useMemo(() => (calendar.data?.blocks ?? []).filter(item => picked.has(item.block.id)), [calendar.data, picked])
  const movable = (item: CalendarBlock): boolean => days.some(day => (segments.get(day) ?? []).some(segment => (
    segment.item === item && !segment.crossDay && !segment.continuesBefore && !segment.continuesAfter
  )))
  const togglePick = (id: Id): void => {
    setPop(null)
    controller.closeBlockDialog()
    setPicked((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next.size === 0 ? NOTHING : next
    })
  }
  useHint('blocks', blocksPointed(locale, pickedItems, tz, today))
  // 「+N」里打开的详情不在 blockDialog 里，⌘J 也要能把它带进去
  useHint('more-detail', pop?.kind === 'moreDetail' ? blocksPointed(locale, (calendar.data?.blocks ?? []).filter(item => item.block.id === pop.id), tz, today) : null)
  useEffect(() => {
    if (picked.size === 0) return undefined
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('.db-popover, [role="menu"], [aria-modal="true"]') !== null) return
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]') !== null) return
      event.preventDefault()
      event.stopPropagation()
      setPicked(NOTHING)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
    }
  }, [picked])
  // 带进输入框的块交出去、或去掉了标签：选中也跟着没
  const pointing = useAgent(state => state.focus.some(item => item.kind === 'blocks'))
  const wasPointing = useRef(false)
  useEffect(() => {
    if (wasPointing.current && !pointing) setPicked(NOTHING)
    wasPointing.current = pointing
  }, [pointing])

  // 新的一版到了、虚线块全在看不见的地方：滚到最早的一块。只有一部分在外面时不动，上下沿有提示。
  // 浮窗挡着时露出来的不多：滚到能装下最多虚线块的地方；重新浮出来、翻到别的几天也再算一次
  const version = useAgent((state) => {
    const talk = state.talks.find(one => one.id === state.openId)
    return talk === undefined || !talk.live || talk.busy !== null ? null : `${talk.id}:${talk.previews.at(-1)?.version ?? 0}`
  })
  const floating = useAgent(state => state.floatOpen)
  const revealed = useRef<string | null>(null)
  useEffect(() => () => {
    revealed.current = null
  }, [floating])
  const shownGhosts = useMemo(() => open.mine.filter(ghost => days.includes(dayOfGhost(ghost, tz))).map((ghost): PlacedGhost => {
    const parts = localParts(ghost.startAt, tz)
    const startMin = parts.hour * 60 + parts.minute
    return { ghost, startMin, endMin: Math.min(DAY_MINUTES, startMin + (ghost.endAt - ghost.startAt) / 60_000) }
  }), [open.mine, days, tz])
  const reach = (startMin: number): void => {
    if (startMin < visibleStart) setEarlyExpanded(true)
    // 浮窗挡着的时候露出来的不多，少留一点
    const above = scrollRef.current !== null && covered(scrollRef.current) > 0 ? 12 : 60
    // 在凌晨折叠区里：等展开画出来再滚
    const early = startMin < visibleStart
    setTimeout(() => {
      if (scrollRef.current !== null) glide(scrollRef.current, hourOffset(startMin, early ? 0 : visibleStart) - above)
    }, early ? 60 : 0)
  }
  useEffect(() => {
    const key = floating ? `${version ?? ''}:${days[0] ?? ''}` : version
    if (version === null || revealed.current === key || shownGhosts.length === 0 || calendar.data === null) return undefined
    // 等页面先把涉及的几天换出来再看
    const timer = setTimeout(() => {
      const scroller = scrollRef.current
      if (scroller === null || dragRef.current !== null) return
      // 换了几天、打开时的滚动位置还没定下来：等它，不然会被它盖掉
      if (floating && openedFor.current !== days[0] && !earlyExpanded) return
      revealed.current = key
      const top = scroller.scrollTop
      const over = covered(scroller)
      const bottom = top + scroller.clientHeight - over
      if (over > 0) {
        const best = mostInView(shownGhosts, visibleStart, top, bottom - top, scroller.scrollHeight - scroller.clientHeight)
        if (best !== null) {
          if (Math.abs(best - top) > 1) glide(scroller, best)
          return
        }
      }
      if (shownGhosts.some(one => outside(one, visibleStart, top, bottom) === null)) return
      // 最早的一块按日子和钟点算：明天九点的不比今天四点的早
      const first = shownGhosts.toSorted((a, b) => a.ghost.startAt - b.ghost.startAt)[0]
      if (first !== undefined) reach(first.startMin)
    }, 40)
    return () => {
      clearTimeout(timer)
    }
  }, [version, shownGhosts, calendar.data, focus.data, floating])

  // 点了预览里的日期：换到那天，再滚到那天的虚线块
  const [wanted, setWanted] = useState<{ day: LocalDate } | null>(null)
  useEffect(() => {
    if (wanted === null || !days.includes(wanted.day) || calendar.data === null) return undefined
    const timer = setTimeout(() => {
      const scroller = scrollRef.current
      const first = shownGhosts.filter(one => dayOfGhost(one.ghost, tz) === wanted.day).toSorted((a, b) => a.startMin - b.startMin)[0]
      setWanted(null)
      if (scroller === null || first === undefined) return
      const top = scroller.scrollTop
      if (outside(first, visibleStart, top + 20, top + scroller.clientHeight - covered(scroller)) !== null) reach(first.startMin)
    }, 60)
    return () => {
      clearTimeout(timer)
    }
  }, [wanted, shownGhosts, calendar.data])

  const beginBlockGesture = (event: ReactPointerEvent<HTMLElement>, segment: DaySegment): void => {
    openedOnDown.current = detailOpen
    if (event.pointerType !== 'mouse' || event.button !== 0 || segment.crossDay || segment.continuesBefore || segment.continuesAfter) return
    const { item } = segment
    const ghost = ghostOf(item)
    const resize = event.target instanceof Element && event.target.closest('.db-block-resize') !== null
    const origin = initialFromBlock(item, tz)
    const length = blockLength(item)
    // 凌晨折叠时拖不进看不见的 00:00–07:00：块本来就在更早的位置（只露出一截）时以它为下限（下面的 byMin）。
    // 按住选中的块拖：选中的一起走，隔几天、差几分钟都不变
    const others = resize || !picked.has(item.block.id)
      ? []
      : pickedItems
        .filter(other => other !== item && movable(other))
        .map(other => ({ item: other, ...initialFromBlock(other, tz), length: blockLength(other) }))
    const startX = event.clientX
    const startY = event.clientY
    let moved = false
    let canceled = false
    const targetAt = (e: PointerEvent): DragState[] => {
      const dy = Math.round(((e.clientY - startY) / HOUR_PX) * 60 / STEP_MIN) * STEP_MIN
      if (resize) {
        const endMin = Math.min(DAY_MINUTES, Math.max(origin.startMin + STEP_MIN, origin.endMin + dy))
        return [{ id: item.block.id, day: origin.date, startMin: origin.startMin, endMin }]
      }
      const all = [{ item, ...origin, length }, ...others]
      // 几天可以不相邻，按第几列算
      const at = (date: LocalDate): number => days.indexOf(date)
      const byDay = Math.max(
        -Math.min(...all.map(one => at(one.date))),
        Math.min(days.length - 1 - Math.max(...all.map(one => at(one.date))), at(dayAt(e.clientX) ?? origin.date) - at(origin.date)),
      )
      const byMin = Math.max(
        Math.max(...all.map(one => Math.min(one.startMin, visibleStart) - one.startMin)),
        Math.min(Math.min(...all.map(one => DAY_MINUTES - one.length - one.startMin)), dy),
      )
      return all.map(one => ({
        id: one.item.block.id,
        day: days[at(one.date) + byDay] ?? one.date,
        startMin: one.startMin + byMin,
        endMin: one.startMin + byMin + one.length,
      }))
    }
    const onMove = (e: PointerEvent): void => {
      if (canceled) return
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < BLOCK_DRAG_THRESHOLD_PX) return
      if (!moved) {
        moved = true
        if (ghost !== null) hold(true)
        setPop(null)
        if (!picked.has(item.block.id)) setPicked(NOTHING)
        controller.closeBlockDialog()
      }
      setDrag(targetAt(e))
    }
    const armSuppress = (): void => {
      suppressBlockClick.current = true
      setTimeout(() => {
        suppressBlockClick.current = false
      }, 50)
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('keydown', onKey, true)
      gestureCleanup.current = null
    }
    // 拖动中按 Esc：取消这次拖动，虚影消失、块留在原处；pointerup 还要等到松手，用来挡掉随后的 click。
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape' || !moved || canceled) return
      e.preventDefault()
      e.stopPropagation()
      canceled = true
      window.removeEventListener('keydown', onKey, true)
      setDrag(null)
      if (ghost !== null) hold(false)
    }
    function onUp(): void {
      stop()
      if (!moved) return
      armSuppress()
      if (canceled) return
      const targets = dragRef.current
      const target = targets?.[0]
      const unchanged = target !== undefined && target.day === origin.date && target.startMin === origin.startMin
        && (!resize || target.endMin === origin.endMin)
      if (targets === null || target === undefined || unchanged) {
        setDrag(null)
        if (ghost !== null) hold(false)
        return
      }
      if (ghost !== null) {
        run(settle(ghost, target, resize))
        return
      }
      const items = [item, ...others.map(other => other.item)]
      run(applyMove(items.map((one, index) => ({ item: one, target: targets[index] ?? target })), resize))
    }
    gestureCleanup.current?.()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('keydown', onKey, true)
    gestureCleanup.current = () => {
      stop()
      // 拖着虚线块时翻走了：先留着的新预览要放进来，不然它一直不更新
      if (moved && ghost !== null) hold(false)
    }
  }
  /** 键盘：⌥↑↓ 移 15 分钟，⌥⇧↑↓ 改时长。 */
  const nudge = (event: KeyboardEvent<HTMLButtonElement>, slice: PlanSlice): void => {
    const { segment } = slice
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || segment.crossDay || segment.continuesBefore || segment.continuesAfter) return
    event.preventDefault()
    const { item } = segment
    // 上一次按键的移动还在写入、块没有重读时，接着它的目标算，不从 props 里的旧位置算（连按、按住自动重复）。
    const initial = initialFromBlock(item, tz)
    const origin = nudged.current.get(item.block.id) ?? { day: initial.date, startMin: initial.startMin, endMin: initial.endMin }
    const delta = event.key === 'ArrowDown' ? STEP_MIN : -STEP_MIN
    const resize = event.shiftKey
    const length = blockLength(item)
    const floor = Math.min(origin.startMin, visibleStart)
    const startMin = resize ? origin.startMin : Math.max(floor, Math.min(DAY_MINUTES - length, origin.startMin + delta))
    const endMin = resize ? Math.min(DAY_MINUTES, Math.max(origin.startMin + STEP_MIN, origin.endMin + delta)) : startMin + length
    if (startMin === origin.startMin && endMin === origin.endMin) return
    const target: DragState = { id: item.block.id, day: origin.day, startMin, endMin }
    nudged.current.set(item.block.id, target)
    setDrag([target])
    run(applyMove([{ item, target }], resize))
  }

  // ───────────── 格子上的选区、拖放 ─────────────

  const overlayOpen = pop !== null || detailOpen !== null || picked.size > 0
  const selectionOf = (day: LocalDate): { startMin: number; endMin: number } | null => (
    pop?.kind === 'quick' && pop.selection.day === day ? pop.selection : null
  )

  const dragsOf = (day: LocalDate): readonly DragState[] => {
    const mine = drag?.filter(target => target.day === day) ?? []
    return mine.length === 0 ? NO_DRAGS : mine
  }

  const retry = (): void => {
    calendar.reload()
    focus.reload()
  }

  const dueDay = (day: LocalDate) => dues.get(day) ?? []
  // 幽灵块画在拖到的那一天，被拖的块不一定属于那一天：按 id 从整周的块里取，别让日列只在自己的布局里找。
  const dragItems = useMemo(() => {
    const all = [...calendar.data?.blocks ?? [], ...open.blocks, ...open.focus.map(item => asBlock(item.ghost))]
    return new Map(all.map(item => [item.block.id, item]))
  }, [calendar.data, open.blocks, open.focus])
  const dragIds = useSteadySet(useMemo(() => (drag === null ? NOTHING : new Set(drag.map(target => target.id))), [drag]))
  const viewDate = useAgent(state => state.viewDate)
  const moreDay = pop?.kind === 'more' || pop?.kind === 'moreDetail' ? pop.day : null
  const moreKey = pop?.kind === 'more' || pop?.kind === 'moreDetail' ? pop.key : null
  const moreSlice = moreDay === null
    ? null
    : dayLayout({
      segments: segments.get(moreDay) ?? NO_SEGMENTS, ghosts: openSegments.get(moreDay) ?? NO_SEGMENTS, leaving: open.marks.leaving,
      actuals: actuals.get(moreDay) ?? NO_FOCUS, visibleStart, columnWidth, future: moreDay > today,
    }).more.find(slice => slice.key === moreKey) ?? null
  const traceInterval = pop?.kind === 'trace' ? (focus.data ?? []).find(interval => interval.intervalId === pop.intervalId) ?? null : null

  // 日列只认这一份：里面的函数读最新的状态，引用一直不变，日列的 memo 才拦得住。
  const latest = useRef<ColumnActions | null>(null)
  latest.current = {
    onSelect: (day, startMin, endMin, taskId) => {
      setPop(null)
      // 从待办栏拖进来的就是选中它；「今天」页拖进来的只给这一次的快速新建，取消了就忘掉
      if (taskId !== undefined && picking) controller.selectTodo(taskId)
      openQuick({ day, startMin, endMin }, taskId, document.querySelector<HTMLElement>('.db-week-scroll'))
    },
    onBlock: (id, many) => {
      if (many) {
        togglePick(id)
        return
      }
      setPop(null)
      setPicked(NOTHING)
      controller.openBlockDetail(id)
    },
    onBlockDown: beginBlockGesture,
    onBlockKey: nudge,
    onMore: (day, key) => {
      const justClosed = downMore.current?.more === `${day}:${key}`
      downMore.current = null
      if (justClosed) return
      setPop(pop?.kind === 'more' && pop.day === day && pop.key === key ? null : { kind: 'more', day, key, focus: null })
    },
    onTrace: (intervalId) => {
      controller.closeBlockDialog()
      setPop({ kind: 'trace', intervalId })
    },
  }
  const actions = useMemo<ColumnActions>(() => ({
    onSelect: (...args) => latest.current?.onSelect(...args),
    onBlock: (...args) => latest.current?.onBlock(...args),
    onBlockDown: (...args) => latest.current?.onBlockDown(...args),
    onBlockKey: (...args) => latest.current?.onBlockKey(...args),
    onMore: (...args) => latest.current?.onMore(...args),
    onTrace: (...args) => latest.current?.onTrace(...args),
  }), [])

  return (
    <>
      <div
        className="db-week-grid"
        aria-busy={loading}
        style={{ '--db-week-days': days.length } as CSSProperties}
        {...(inert ? { inert: '' } : {})}
        onMouseDown={(event) => {
          if (picked.size > 0 && !isMultiClick(event, platform) && event.target instanceof Element && event.target.closest('[data-picked]') === null) setPicked(NOTHING)
        }}
        onPointerDownCapture={() => {
          downMore.current = {
            more: pop?.kind === 'more' || pop?.kind === 'moreDetail' ? `${pop.day}:${pop.key}` : null,
            due: pop?.kind === 'dueMore' ? pop.day : null,
          }
        }}
        onKeyDownCapture={() => {
          downMore.current = null
        }}
      >
        {loadError === null
          ? null
          : (
            <div className="db-inline-error db-week-error" role="alert">
              <Icon name="warning" />
              <span>{t('common.loadFailed', { reason: describeError(locale, loadError) })}</span>
              <Button size="sm" label={t('week.retry')} onClick={retry} />
            </div>
          )}
        {lead}
        <div className="db-week-row db-week-head">
          <div />
          {days.map((day, index) => (
            <div
              key={day}
              data-gap={apart(days, index)}
              className={`db-week-day${day === today ? ' db-today' : ''}`}
              {...(weekdayOf(day) === 0 || weekdayOf(day) === 6 ? { 'data-weekend': '' } : {})}
              aria-current={day === today ? 'date' : undefined}
            >
              <span>{weekdayName(locale, weekdayOf(day))}</span>
              <button
                type="button"
                className="db-week-date db-ag-date"
                aria-label={talkT('talk.grid.openDayAria', { date: dayLabel(locale, day, today) })}
                title={talkT('talk.grid.openDay')}
                data-viewing={viewDate === day ? '' : undefined}
                onClick={() => {
                  onDay(day)
                }}
              >
                {Number(day.slice(8))}
              </button>
              <SaidDot day={day} />
            </div>
          ))}
        </div>
        <div className="db-week-row db-week-dues">
          <div className="db-week-gutter-label">{t('calendar.dueRow')}</div>
          {days.map(day => (
            <DueCell
              key={day}
              day={day}
              today={today}
              dues={loading ? [] : dueDay(day)}
              ghosts={open.dues.get(day)}
              moreOpen={pop?.kind === 'dueMore' && pop.day === day}
              onMore={() => {
                // 按下时它的浮层开着：mousedown 里已经关了，这一下只是关，不再开。
                const justClosed = downMore.current?.due === day
                downMore.current = null
                if (justClosed) return
                setPop(pop?.kind === 'dueMore' && pop.day === day ? null : { kind: 'dueMore', day })
              }}
            />
          ))}
        </div>
        <button
          type="button"
          className="db-week-fold"
          aria-expanded={earlyExpanded}
          onClick={() => {
            if (!earlyExpanded) savedScroll.current = scrollRef.current?.scrollTop ?? 0
            setEarlyExpanded(!earlyExpanded)
          }}
        >
          <span><Icon name={earlyExpanded ? 'chevron-down' : 'chevron-right'} className="db-icon-12" /></span>
          <span>
            {t(earlyExpanded ? 'calendar.hideEarlyHours' : 'calendar.showEarlyHours')}
            {earlyExpanded ? '' : ` · ${hiddenCount > 0 ? t(pluralUiKey(locale, 'calendar.earlyHidden', hiddenCount), { count: hiddenCount }) : t('calendar.earlyNone')}`}
          </span>
        </button>
        <div className="db-week-scroll" data-fk="weekgrid" tabIndex={-1} aria-label={t('week.grid')} ref={scrollRef}>
          <Edges scroller={scrollRef} days={days} columnWidth={columnWidth} ghosts={shownGhosts} visibleStart={visibleStart} at="top" onGo={reach} />
          <div className="db-week-canvas" ref={canvasRef} style={{ height: hourOffset(DAY_MINUTES, visibleStart) }}>
            <div className="db-hours">
              {HOURS.slice(visibleStart / 60 + 1).map(hour => (
                // 今天是第一列时当前时间的小牌落在刻度栏里：离它不到 15px 的整点刻度不画，免得叠字。
                first === today && nowMinute >= visibleStart && Math.abs(hourOffset(hour * 60, nowMinute)) < 15
                  ? null
                  : <span key={hour} className="db-hour-label" style={{ top: hourOffset(hour * 60, visibleStart) }}>{minuteLabel(hour * 60)}</span>
              ))}
            </div>
            {days.map((day, index) => (
              <WeekDayColumn
                key={day}
                day={day}
                today={today}
                visibleStart={visibleStart}
                segments={segments.get(day) ?? NO_SEGMENTS}
                ghosts={openSegments.get(day) ?? NO_SEGMENTS}
                actuals={actuals.get(day) ?? NO_FOCUS}
                marks={marksOf(open.marks, segments.get(day) ?? NO_SEGMENTS)}
                columnWidth={columnWidth}
                maxFont={days.length <= 3 ? 13 : 12}
                nowMinute={day === today ? nowMinute : null}
                loading={loading}
                selection={selectionOf(day)}
                drags={dragsOf(day)}
                dragIds={dragIds}
                dragItems={dragsOf(day).length === 0 ? NO_DRAG_ITEMS : dragItems}
                gap={apart(days, index)}
                picked={picked}
                said={said}
                detailOpen={detailOpen}
                moreOpen={moreDay === day ? moreKey : null}
                tracePop={pop?.kind === 'trace' ? pop.intervalId : null}
                openIntervals={openIntervals}
                reconcile={reconcile}
                current={current}
                overlayOpen={overlayOpen}
                suppressBlockClick={suppressBlockClick}
                openedOnDown={openedOnDown}
                actions={actions}
              />
            ))}
          </div>
          <Edges scroller={scrollRef} days={days} columnWidth={columnWidth} ghosts={shownGhosts} visibleStart={visibleStart} at="bottom" onGo={reach} />
        </div>
      </div>
      {pop?.kind === 'quick'
        ? (
          <QuickNew
            key={`${pop.selection.day}:${pop.selection.startMin}:${pop.selection.endMin}`}
            selection={pop.selection}
            blocks={calendar.data?.blocks ?? []}
            {...(tasks === undefined ? {} : { tasks })}
            anchorRect={anchorOf('.db-week-selection')}
            taskId={pop.taskId}
            onCreated={({ taskId }) => {
              if (taskId !== null && taskId === selected) controller.selectTodo(null)
            }}
            onClose={() => {
              setPop(null)
            }}
            onMore={(request) => {
              handleMore(request, pop.returnTo)
            }}
          />
        )
        : null}
      {pop?.kind === 'more' && moreDay !== null && moreKey !== null
        ? (
          <Popover
            open
            onClose={() => {
              const wasEscape = escaped.current
              escaped.current = false
              setPop(null)
              if (wasEscape) {
                setTimeout(() => document.querySelector<HTMLElement>(moreSelector(moreDay, moreKey))?.focus({ preventScroll: true }), 0)
              }
            }}
            anchorRect={anchorOf(moreSelector(moreDay, moreKey))}
            floating="right"
            label={t(pluralUiKey(locale, 'week.moreLabel', moreSlice?.hidden.length ?? 0), { date: dayLabel(locale, moreDay, today), count: moreSlice?.hidden.length ?? 0 })}
            className="db-more-pop"
          >
            <MoreList
              layout={moreSlice}
              day={moreDay}
              today={today}
              focusId={pop.focus}
              onEscape={() => {
                escaped.current = true
              }}
              onOpen={(id) => {
                setPop({ kind: 'moreDetail', day: moreDay, key: moreKey, id })
              }}
            />
          </Popover>
        )
        : null}
      {pop?.kind === 'moreDetail'
        ? (
          <BlockDetailPopover
            key={pop.id}
            id={pop.id}
            anchorRect={anchorOf(moreSelector(pop.day, pop.key))}
            back={{
              label: t('blockDetail.backLabel', { date: dayLabel(locale, pop.day, today) }),
              tip: t('blockDetail.backTip', { date: dayLabel(locale, pop.day, today) }),
              onBack: () => {
                setPop({ kind: 'more', day: pop.day, key: pop.key, focus: pop.id })
              },
            }}
            onClose={() => {
              setPop(null)
            }}
          />
        )
        : null}
      {pop?.kind === 'trace' && traceInterval !== null
        ? (
          <TracePopover
            interval={traceInterval}
            running={openIntervals.has(traceInterval.intervalId)}
            onClose={() => {
              setPop(null)
            }}
            onOpenRecord={() => {
              setPop(null)
              setSessionDetail(traceInterval.sessionId)
            }}
          />
        )
        : null}
      {pop?.kind === 'conflict' && pending !== null
        ? (
          <ConflictPopover
            pending={pending}
            onCancel={() => {
              cancelMove()
              controller.toast(t('week.moveCanceled'))
            }}
            onClose={cancelMove}
            onConfirm={() => {
              run(commitMove(pending, true))
            }}
          />
        )
        : null}
      {pop?.kind === 'dueMore'
        ? (
          <DueListPopover
            day={pop.day}
            dues={dueDay(pop.day)}
            today={today}
            onClose={() => {
              setPop(null)
            }}
          />
        )
        : null}
      {sessionDetail === null
        ? null
        : (
          <SessionDetailDialog
            id={sessionDetail}
            title={sessionName(locale, null, focus.data?.find(item => item.sessionId === sessionDetail)?.focusTitle)}
            onClose={() => {
              setSessionDetail(null)
            }}
          />
        )}
    </>
  )
}

/** 和左边那一天不相邻。 */
const apart = (days: readonly LocalDate[], index: number): '' | undefined => (index > 0 && days[index] !== addDays(days[index - 1] ?? '', 1) ? '' : undefined)

/** 当前画着的几天里、正展开那一段的一块，和它在那一天里的分钟数。 */
interface PlacedGhost {
  ghost: Ghost
  startMin: number
  endMin: number
}

/** 在看得见的范围上面还是下面；露出大半截（或 40px）就算看得见，是 null。 */
function outside(one: PlacedGhost, visibleStart: number, top: number, bottom: number): 'top' | 'bottom' | null {
  const from = hourOffset(one.startMin, visibleStart)
  const to = hourOffset(one.endMin, visibleStart)
  const need = Math.min(40, (to - from) * 0.6)
  return to - top < need ? 'top' : bottom - from < need ? 'bottom' : null
}

/**
 * 滚到哪里，露出来的虚线块最多：先比整块露出的有几块，再比一共露出多少，一样多时要最早的那块在内。
 * 现在的位置已经是最多的就不动；全在折起来的凌晨里返回 null。
 */
function mostInView(ghosts: readonly PlacedGhost[], visibleStart: number, top: number, viewHeight: number, maxTop: number): number | null {
  const blocks = ghosts
    .filter(one => one.endMin > visibleStart)
    .toSorted((a, b) => a.ghost.startAt - b.ghost.startAt)
    .map(one => ({ from: Math.max(0, hourOffset(one.startMin, visibleStart)), to: hourOffset(one.endMin, visibleStart) }))
  if (blocks.length === 0) return null
  const score = (at: number): number[] => {
    const shares = blocks.map(({ from, to }) => Math.max(0, Math.min(to, at + viewHeight) - Math.max(from, at)) / (to - from))
    return [shares.filter(share => share > 0.99).length, shares.reduce((sum, share) => sum + share, 0), shares[0] ?? 0]
  }
  const beats = (a: readonly number[], b: readonly number[]): boolean => {
    const at = a.findIndex((value, index) => Math.abs(value - (b[index] ?? 0)) > 0.01)
    return at !== -1 && (a[at] ?? 0) > (b[at] ?? 0)
  }
  // 候选：从某一块的上沿到某一块的下沿，装得下就居中，上下各留最多 36px（上下沿的提示不压着块）
  let best = top
  let bestScore = score(top)
  for (const { from } of blocks) {
    for (const { to } of blocks) {
      if (to <= from) continue
      const at = Math.min(maxTop, Math.max(0, from - Math.min(36, Math.max(0, viewHeight - (to - from)) / 2)))
      const next = score(at)
      if (beats(next, bestScore)) {
        best = at
        bestScore = next
      }
    }
  }
  return best
}

/** 滚过去；减少动态效果时直接到。 */
function glide(element: HTMLElement, top: number): void {
  const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  // jsdom 没有 scrollTo
  if (typeof element.scrollTo === 'function' && !still) element.scrollTo({ top, behavior: 'smooth' })
  else element.scrollTop = top
}

/** 浮窗挡住滚动区底部多高。 */
const covered = (box: HTMLElement): number => Math.max(0, box.getBoundingClientRect().bottom - (document.querySelector('.db-tk-float')?.getBoundingClientRect().top ?? Infinity))

interface EdgesProps {
  scroller: { current: HTMLDivElement | null }
  days: readonly LocalDate[]
  columnWidth: number
  ghosts: readonly PlacedGhost[]
  visibleStart: number
  at: 'top' | 'bottom'
  onGo: (startMin: number) => void
}

/** 列比这窄就只写编号。 */
const EDGE_TEXT_PX = 120

/**
 * 有虚线块在看不见的地方：上下沿一条细栏，在那条所在的列里写「↑ 第 1 条 08:30」（列窄时只写「↑ 1」），点了滚过去。
 * 细栏有底色，不和块上的字叠在一起。滚动位置只存在这里，滚的时候不带着整个格子重画。
 */
function Edges({ scroller, days, columnWidth, ghosts, visibleStart, at, onGo }: EdgesProps): ReactElement {
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const [view, setView] = useState({ top: 0, bottom: 0 })
  const some = ghosts.length > 0
  // 滚动区是外层，它的 ref 在这里的 layout effect 之后才挂上，所以用 useEffect
  useEffect(() => {
    const box = scroller.current
    if (box === null || !some) return undefined
    const read = (): void => {
      const next = { top: box.scrollTop, bottom: box.scrollTop + box.clientHeight - covered(box) }
      setView(prev => (prev.top === next.top && prev.bottom === next.bottom ? prev : next))
    }
    read()
    box.addEventListener('scroll', read, { passive: true })
    window.addEventListener(ROOM_EVENT, read)
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read)
    sizes?.observe(box)
    return () => {
      box.removeEventListener('scroll', read)
      window.removeEventListener(ROOM_EVENT, read)
      sizes?.disconnect()
    }
  }, [some])
  const out = view.bottom === 0 ? [] : ghosts.filter(one => outside(one, visibleStart, view.top, view.bottom) === at)
  return (
    <div className="db-tk-edge" data-at={at}>
      {out.length === 0
        ? null
        : (
          <div className="db-tk-edge-bar">
            <span />
            {days.map((day) => {
              // 离边最近的在前
              const mine = out.filter(one => dayOfGhost(one.ghost, tz) === day).toSorted((a, b) => (at === 'top' ? b.startMin - a.startMin : a.startMin - b.startMin))
              const near = mine[0]
              if (near === undefined) return <span key={day} />
              const ns = mine.map(one => one.ghost.item.n).sort((a, b) => a - b)
              const words = `${capital(nth(locale, ns))}${mine.length === 1 ? ` ${minuteLabel(near.startMin)}` : ''}`
              return (
                <span key={day}>
                  <button
                    type="button"
                    aria-label={words}
                    title={mine.map(one => `${capital(nth(locale, [one.ghost.item.n]))} ${minuteLabel(one.startMin)} ${one.ghost.item.title}`).join('\n')}
                    onMouseEnter={() => {
                      setHot(near.ghost.talkId, near.ghost.item.n)
                    }}
                    onMouseLeave={() => {
                      setHot(null)
                    }}
                    onClick={() => {
                      onGo(near.startMin)
                    }}
                  >
                    {`${at === 'top' ? '↑' : '↓'} ${columnWidth < EDGE_TEXT_PX ? ns.join(locale === 'zh' ? '、' : ', ') : words}`}
                  </button>
                </span>
              )
            })}
          </div>
        )}
    </div>
  )
}

/** 说过话的日子，日期旁边一个小点。单独一个组件：说一句话只重画它，不带着格子。 */
function SaidDot({ day }: { day: LocalDate }): ReactElement | null {
  const talkT = useTalkT()
  const locale = useLocale()
  const count = useSpokenDays().get(day) ?? 0
  return count === 0 ? null : <span className="db-ag-said-dot" title={talkT(pluralTalkKey(locale, 'talk.grid.said', count), { count })} />
}

// ───────────────────────────── 日列 ─────────────────────────────

interface ColumnActions {
  /** 单击、拖选（15 分钟格）或把待办拖进来：打开快速新建。 */
  onSelect: (day: LocalDate, startMin: number, endMin: number, taskId?: Id | null) => void
  /** many：⌘点，加进选中。 */
  onBlock: (id: Id, many: boolean) => void
  onBlockDown: (event: ReactPointerEvent<HTMLElement>, segment: DaySegment) => void
  onBlockKey: (event: KeyboardEvent<HTMLButtonElement>, slice: PlanSlice) => void
  onMore: (day: LocalDate, key: string) => void
  onTrace: (intervalId: number) => void
}

interface LayoutInput {
  segments: readonly DaySegment[]
  ghosts: readonly DaySegment[]
  leaving: ReadonlySet<Id>
  actuals: readonly FocusSegment[]
  visibleStart: number
  columnWidth: number
  future: boolean
}
const dayLayout = ({ segments, ghosts, leaving, actuals, visibleStart, columnWidth, future }: LayoutInput): WeekDayLayout => (
  layoutWithOpen(segments, ghosts, leaving, actuals, visibleStart, full => maxBlockColumns(columnWidth, future || full))
)

interface WeekDayColumnProps {
  day: LocalDate
  today: LocalDate
  visibleStart: number
  segments: readonly DaySegment[]
  /** 还没确认的虚线块。 */
  ghosts: readonly DaySegment[]
  actuals: readonly FocusSegment[]
  /** 已有的块上要画的：挪走的、要归档的、要打勾的。 */
  marks: Marks
  /** 列宽变了要重算框里的字号。 */
  columnWidth: number
  /** 框里标题的最大字号（px）。 */
  maxFont: number
  nowMinute: number | null
  loading: boolean
  selection: { startMin: number; endMin: number } | null
  /** 拖到这一天的目标位置。 */
  drags: readonly DragState[]
  /** 被拖的块：不管在哪一天都变淡。 */
  dragIds: ReadonlySet<Id>
  /** 幽灵块的颜色取自被拖的块，它不一定属于这一天。 */
  dragItems: ReadonlyMap<Id, CalendarBlock>
  gap: '' | undefined
  /** ⌘点选中的块。 */
  picked: ReadonlySet<Id>
  /** 商量出来的块、专注：那是用户自己说的，不挂 ✦。 */
  said: ReadonlySet<Id>
  detailOpen: Id | null
  /** 这一天里展开着的「+N」的 key；没有为 null。 */
  moreOpen: string | null
  tracePop: number | null
  openIntervals: ReadonlySet<number>
  reconcile: ReconcileInfo | null
  current: CurrentSession | null
  overlayOpen: boolean
  suppressBlockClick: { current: boolean }
  openedOnDown: { current: Id | null }
  actions: ColumnActions
}

const WeekDayColumn = memo(function WeekDayColumn({
  day, today, visibleStart, segments, ghosts, actuals, marks, columnWidth, maxFont, nowMinute, loading, selection, drags, dragIds,
  dragItems, gap, picked, said, detailOpen, moreOpen, tracePop, openIntervals, reconcile, current, overlayOpen, suppressBlockClick,
  openedOnDown, actions,
}: WeekDayColumnProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const root = useRef<HTMLDivElement | null>(null)
  const gesture = useRef<{ id: number; originY: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [dragSelection, setDragSelection] = useState<{ startMin: number; endMin: number } | null>(null)
  const [hoverTrace, setHoverTrace] = useState<number | null>(null)
  const future = day > today
  const shown = dragSelection ?? selection
  const layout = useMemo(
    () => dayLayout({ segments, ghosts, leaving: marks.leaving, actuals, visibleStart, columnWidth, future }),
    [segments, ghosts, marks, actuals, visibleStart, columnWidth, future],
  )

  // 标题都在 layout 里，只有独立专注的默认名字来自文案，跟着语言变
  useLayoutEffect(() => {
    if (root.current !== null) fitColumn(root.current, maxFont)
  }, [layout, columnWidth, maxFont, locale])

  const match = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    return active?.id === event.pointerId ? active : null
  }
  const pointerY = (event: { clientY: number; currentTarget: HTMLElement }): number => (
    event.clientY - event.currentTarget.getBoundingClientRect().top
  )
  const clear = (): void => {
    gesture.current = null
    setDragSelection(null)
  }
  const cancel = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (match(event) === null) return
    suppressClick.current = true
    clear()
  }

  const plan = layout.plans

  return (
    <div
      ref={root}
      className={`db-week-col${day === today ? ' db-today' : ''}`}
      data-day={day}
      data-gap={gap}
      {...(future ? { 'data-future': '' } : {})}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse' || event.button !== 0 || event.target !== event.currentTarget) return
        suppressClick.current = false
        // 有浮层或选区时，第一次点空白只关闭（浮层自己在 mousedown 里关），不新建。
        if (overlayOpen) {
          suppressClick.current = true
          return
        }
        gesture.current = { id: event.pointerId, originY: pointerY(event), moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const active = match(event)
        if (active === null) return
        const y = pointerY(event)
        if (!active.moved && Math.abs(y - active.originY) < DRAG_THRESHOLD_PX) return
        active.moved = true
        const next = slotSelection(active.originY, y, visibleStart)
        setDragSelection(prev => (prev?.startMin === next.startMin && prev.endMin === next.endMin ? prev : next))
      }}
      onPointerUp={(event) => {
        const active = match(event)
        if (active === null) return
        const y = pointerY(event)
        clear()
        if (!active.moved && Math.abs(y - active.originY) < DRAG_THRESHOLD_PX) return
        // pointerup 之后浏览器仍可能派发 click，已完成的拖选只打开快速新建。
        suppressClick.current = true
        const range = slotSelection(active.originY, y, visibleStart)
        actions.onSelect(day, range.startMin, range.endMin)
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        // 双击、三击的后几下不新建：「记一条」这类对话框双击「保存」时，第一下关掉对话框，第二下会落到后面的网格上（月视图同样处理）。
        if (event.detail > 1) return
        // 拖块在同一列的空白处松手：Chromium 把 click 派给 mousedown（块）和 mouseup（日列）的共同祖先，也就是这一列，
        // 块自己的 onClick 收不到。拖动结束时置的标记要在这里也认，不然松手处会冒出快速新建。
        if (suppressBlockClick.current) return
        if (suppressClick.current) {
          suppressClick.current = false
          return
        }
        const y = event.clientY - event.currentTarget.getBoundingClientRect().top
        const startMin = slotMinute(y + hourOffset(visibleStart, 0))
        actions.onSelect(day, startMin, Math.min(DAY_MINUTES, startMin + 60))
      }}
      onDragOver={(event: DragEvent<HTMLDivElement>) => {
        if (!event.dataTransfer.types.includes('text/x-db-task')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        const id = event.dataTransfer.getData('text/x-db-task')
        if (id === '') return
        event.preventDefault()
        // 松手处按 15 分钟吸附当开始、长 1 小时：打开同一个预选好的快速新建，不在松手时直接写入。
        const y = event.clientY - event.currentTarget.getBoundingClientRect().top
        const raw = Math.round((visibleStart + (y / HOUR_PX) * 60) / STEP_MIN) * STEP_MIN
        const startMin = Math.max(visibleStart, Math.min(DAY_MINUTES - 60, raw))
        actions.onSelect(day, startMin, Math.min(DAY_MINUTES, startMin + 60), id)
      }}
    >
      {loading ? <Skeletons day={day} /> : null}
      {plan.map((slice) => {
        const { item } = slice.segment
        const ghost = ghostOf(item)
        if (ghost !== null) {
          return (
            <GhostChip
              key={slice.key}
              ghost={ghost}
              startMin={slice.segment.startMin}
              height={hourOffset(slice.endMin, slice.startMin)}
              tiny={slice.tiny}
              full={slice.full}
              cols={slice.cols}
              style={sliceStyle(slice, visibleStart)}
              dragging={dragIds.has(item.block.id)}
              suppressClick={suppressBlockClick}
              onDown={(event) => {
                actions.onBlockDown(event, slice.segment)
              }}
            />
          )
        }
        return (
          <BlockChip
            key={slice.key}
            slice={slice}
            visibleStart={visibleStart}
            dragging={dragIds.has(item.block.id) || listed(marks.leaving, item)}
            archiving={listed(marks.archiving, item)}
            checking={listed(marks.checking, item)}
            picked={picked.has(item.block.id)}
            said={said.has(item.block.id)}
            expanded={detailOpen === slice.segment.item.block.id}
            suppressClick={suppressBlockClick}
            openedOnDown={openedOnDown}
            onOpen={actions.onBlock}
            onDown={actions.onBlockDown}
            onKey={actions.onBlockKey}
          />
        )
      })}
      {layout.more.map(more => (
        <MoreChip key={more.key} more={more} day={day} visibleStart={visibleStart} open={moreOpen === more.key} onClick={actions.onMore} />
      ))}
      {drags.map((drag, index) => {
        const ghost = dragItems.get(drag.id)
        if (ghost === undefined) return null
        // 虚影按拖到的目标时段判断宽窄（和松手后的布局一致）：目标时段不和这一天的专注重叠时占满整列，否则让出右侧专注轨道
        const ghostFull = !layout.actuals.some(actual => drag.startMin < actual.endMin && actual.startMin < drag.endMin)
        return (
          <Fragment key={drag.id}>
            <div
              className={`db-block-ghost ${colorClass(ghost.projectColor)}`}
              {...(ghostFull ? { 'data-full': '' } : {})}
              {...(ghostOf(ghost)?.item.kind === 'focus' ? { 'data-rail': '' } : {})}
              style={{ top: hourOffset(drag.startMin, visibleStart) + 1, height: hourOffset(drag.endMin, drag.startMin) - 2 }}
            />
            {index > 0
              ? null
              : (
                <span className="db-drag-chip" style={{ top: Math.max(0, hourOffset(drag.startMin, visibleStart) - 24) }}>
                  {`${minuteLabel(drag.startMin)}–${minuteLabel(drag.endMin)}`}
                </span>
              )}
          </Fragment>
        )
      })}
      <Traces
        day={day}
        actuals={layout.actuals}
        visibleStart={visibleStart}
        nowMinute={nowMinute}
        hoverTrace={hoverTrace}
        tracePop={tracePop}
        openIntervals={openIntervals}
        reconcile={reconcile}
        current={current}
        said={said}
        suppressClick={suppressBlockClick}
        dragIds={dragIds}
        onGhostDown={actions.onBlockDown}
        onHover={setHoverTrace}
        onOpen={actions.onTrace}
      />
      {nowMinute !== null && nowMinute >= visibleStart
        ? (
          <div className="db-now" role="img" aria-label={t('calendar.nowLine', { time: minuteLabel(nowMinute) })} style={{ top: hourOffset(nowMinute, visibleStart) }}>
            <span className="db-now-chip">{minuteLabel(nowMinute)}</span>
          </div>
        )
        : null}
      {shown === null
        ? null
        : (
          <div
            className="db-week-selection"
            aria-hidden="true"
            style={{ top: hourOffset(shown.startMin, visibleStart), height: hourOffset(shown.endMin, shown.startMin) }}
          >
            {`${minuteLabel(shown.startMin)} – ${minuteLabel(shown.endMin)}`}
          </div>
        )}
    </div>
  )
})

/** 加载中：每列一两块通用占位，位置固定，不按真实数据排位。 */
function Skeletons({ day }: { day: LocalDate }): ReactElement {
  const index = weekdayOf(day)
  const [top, height] = ([[90, 60], [270, 84], [150, 48], [330, 72]] as const)[index % 4] ?? [90, 60]
  return (
    <>
      <div className="db-skel-block db-skeleton" style={{ top, height }} />
      {index % 2 === 0 ? <div className="db-skel-block db-skeleton" style={{ top: top + 300, height: 40 }} /> : null}
    </>
  )
}

// ───────────────────────────── 计划块 ─────────────────────────────

function sliceStyle(slice: PlanSlice, visibleStart: number): CSSProperties {
  const style: CSSProperties & Record<string, string | number> = {
    top: hourOffset(slice.startMin, visibleStart) + 1,
    height: hourOffset(slice.endMin, slice.startMin) - 2,
  }
  if (slice.cols > 1) {
    style['--col'] = slice.col
    style['--cols'] = slice.cols
  }
  return style
}

/** 多选的点法：macOS 是 ⌘点，Windows、Linux 是 Ctrl 点（macOS 的 Ctrl 点是右键）。 */
export const isMultiClick = (event: { metaKey: boolean; ctrlKey: boolean }, platform: string): boolean => (platform === 'darwin' ? event.metaKey : event.ctrlKey)

function BlockChip({
  slice, visibleStart, dragging, archiving, checking, picked, said, expanded, suppressClick, openedOnDown, onOpen, onDown, onKey,
}: {
  slice: PlanSlice
  visibleStart: number
  dragging: boolean
  archiving: boolean
  checking: boolean
  picked: boolean
  said: boolean
  expanded: boolean
  suppressClick: { current: boolean }
  openedOnDown: { current: Id | null }
  onOpen: (id: Id, many: boolean) => void
  onDown: (event: ReactPointerEvent<HTMLElement>, segment: DaySegment) => void
  onKey: (event: KeyboardEvent<HTMLButtonElement>, slice: PlanSlice) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const talkT = useTalkT()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const { segment } = slice
  const { item } = segment
  const { block } = item
  const ai = block.source === 'ai' && !said
  const routine = block.kind === 'routine'
  // 日常块挂了项目就用项目色（同任务块），没挂项目才用绿色斜纹（V0.1.5）
  const stripes = routine && item.projectColor === null
  const title = blockTitle(item)
  const times = segmentTimes(segment, tz)
  const height = hourOffset(slice.endMin, slice.startMin)
  const markers: string[] = []
  if (routine) markers.push(t('calendar.routine'))
  if (ai) markers.push(t('calendar.aiMarker'))
  if (checking) markers.push(talkT('talk.grid.toComplete'))
  if (archiving) markers.push(talkT('talk.grid.toArchive'))
  if (picked) markers.push(talkT('talk.grid.picked'))
  if (item.overdue) markers.push(t('calendar.overdue'))
  if (item.archived) markers.push(t('calendar.archived'))
  if (segment.crossDay) markers.push(t('calendar.crossDay'))
  // 已完成的任务块用删除线表示，读屏和悬停提示里补一句状态
  if (item.taskStatus === 'done') markers.push(taskStatusName(locale, 'done'))
  // 并排时块很窄、文字会被裁掉：完整的时段、标题、项目和标记放进悬停提示和读屏名。
  const label = [`${times.from}–${times.to}`, title, item.projectName, ...markers].filter(part => part !== null && part !== '').join(' · ')
  return (
    <button
      type="button"
      className={`db-block ${stripes ? 'db-block-routine' : colorClass(item.projectColor)}${item.archived ? ' db-block-archived' : ''}`}
      data-block={block.id}
      data-size={height < 30 ? 'xs' : height < 44 ? 's' : 'm'}
      {...(slice.tiny ? { 'data-tiny': '' } : {})}
      {...(ai ? { 'data-ai': '' } : {})}
      {...(picked ? { 'data-picked': '' } : {})}
      {...(archiving ? { 'data-archiving': '' } : {})}
      {...(checking ? { 'data-checking': '' } : {})}
      {...(item.taskStatus === 'done' ? { 'data-done': '' } : {})}
      {...(dragging ? { 'data-dragging': '' } : {})}
      {...(slice.cols > 1 ? { 'data-cols': '' } : {})}
      {...(slice.full ? { 'data-full': '' } : {})}
      style={sliceStyle(slice, visibleStart)}
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      onPointerDown={(event) => {
        onDown(event, segment)
      }}
      onKeyDown={(event) => {
        onKey(event, slice)
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (suppressClick.current) return
        if (isMultiClick(event, platform)) {
          onOpen(block.id, true)
          return
        }
        // 详情开着时点它自己：按下时浮层已经被「点外面」关掉了，这一下只是关，不再开。
        if (openedOnDown.current === block.id) {
          openedOnDown.current = null
          return
        }
        onOpen(block.id, false)
      }}
    >
      <span className="db-block-title">
        <span className="db-block-name">{title}</span>
        {slice.tiny ? null : <>{' '}<span className="db-block-time">{times.from}</span></>}
        {ai ? <Sparkle className="db-block-ai" /> : null}
      </span>
      {checking ? <span className="db-tk-check" aria-hidden="true"><Icon name="check" /></span> : null}
      <span className="db-block-resize" aria-hidden="true" />
    </button>
  )
}

function MoreChip({ more, day, visibleStart, open, onClick }: {
  more: MoreSlice
  day: LocalDate
  visibleStart: number
  open: boolean
  onClick: (day: LocalDate, key: string) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const count = more.hidden.length
  const height = hourOffset(more.endMin, more.startMin)
  const starts = more.hidden.map(segment => formatLocalTime(segment.item.block.startAt, tz)).join(', ')
  return (
    <button
      type="button"
      className="db-block db-block-more"
      data-cols=""
      {...(more.full ? { 'data-full': '' } : {})}
      data-more={day}
      data-more-key={more.key}
      data-fk={`${more.key}:${day}`}
      style={{ top: hourOffset(more.startMin, visibleStart) + 1, height: height - 2, '--col': more.col, '--cols': more.cols } as CSSProperties}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={t(pluralUiKey(locale, 'week.moreAria', count), { count, starts })}
      title={t('week.moreTip', { count })}
      onClick={() => {
        onClick(day, more.key)
      }}
    >
      {`+${count}`}
    </button>
  )
}

function MoreList({ layout, day, today, focusId, onEscape, onOpen }: {
  layout: MoreSlice | null
  day: LocalDate
  today: LocalDate
  focusId: Id | null
  onEscape: () => void
  onOpen: (id: Id) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const hidden = layout?.hidden ?? []
  const focusAt = hidden.findIndex(segment => segment.item.block.id === focusId)
  const startIndex = focusAt === -1 ? 0 : focusAt
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') onEscape()
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('.db-more-item')]
    const index = items.indexOf(document.activeElement as HTMLElement)
    items[Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus()
  }
  return (
    <div onKeyDown={onKeyDown}>
      <div className="db-more-head">{t(pluralUiKey(locale, 'week.moreHead', hidden.length), { date: dayLabel(locale, day, today), count: hidden.length })}</div>
      {hidden.map((segment, index) => {
        const { item } = segment
        const routine = item.block.kind === 'routine'
        const stripes = routine && item.projectColor === null
        const title = blockTitle(item)
        const range = timeRange(item.block.startAt, item.block.endAt, tz)
        const text = `${range}${routine ? ` · ${t('calendar.routine')}` : ''}`
        return (
          <button
            key={segment.key}
            type="button"
            className={`db-menu-item db-more-item ${stripes ? '' : colorClass(item.projectColor)}`}
            aria-label={`${range} · ${title}${routine ? ` · ${t('calendar.routine')}` : ''}`}
            {...(index === startIndex ? { 'data-autofocus': '' } : {})}
            onClick={() => {
              onOpen(item.block.id)
            }}
          >
            <Glyph kind="plan" routine={stripes} />
            <span className="db-more-text">
              <span className="db-truncate" title={title}>{title}</span>
              <span className="db-more-time">{text}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

// ───────────────────────────── 实际轨道 ─────────────────────────────

function Traces({
  day, actuals, visibleStart, nowMinute, hoverTrace, tracePop, openIntervals, reconcile, current, said, suppressClick, dragIds, onGhostDown,
  onHover, onOpen,
}: {
  day: LocalDate
  actuals: readonly ActualSlice[]
  visibleStart: number
  nowMinute: number | null
  hoverTrace: number | null
  tracePop: number | null
  openIntervals: ReadonlySet<number>
  reconcile: ReconcileInfo | null
  current: CurrentSession | null
  said: ReadonlySet<Id>
  suppressClick: { current: boolean }
  dragIds: ReadonlySet<Id>
  onGhostDown: (event: ReactPointerEvent<HTMLElement>, segment: DaySegment) => void
  onHover: (intervalId: number | null) => void
  onOpen: (intervalId: number) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const y = (minute: number): number => hourOffset(minute, visibleStart)
  // 同一段会话里暂停过的空档：空心。
  const pauses: Array<{ key: string; from: number; to: number; slice: ActualSlice }> = []
  const bySession = new Map<Id, ActualSlice[]>()
  for (const slice of actuals) {
    const list = bySession.get(slice.segment.interval.sessionId)
    if (list === undefined) bySession.set(slice.segment.interval.sessionId, [slice])
    else list.push(slice)
  }
  for (const list of bySession.values()) {
    const sorted = [...list].sort((a, b) => a.startMin - b.startMin)
    for (let i = 1; i < sorted.length; i += 1) {
      const before = sorted[i - 1]
      const after = sorted[i]
      if (before !== undefined && after !== undefined && after.startMin > before.endMin) {
        pauses.push({ key: `${before.key}>${after.key}`, from: before.endMin, to: after.startMin, slice: before })
      }
    }
  }
  return (
    <>
      {actuals.map((slice) => {
        const { interval } = slice.segment
        const waiting = reconcile !== null && openIntervals.has(interval.intervalId) && interval.sessionId === reconcile.session.id
        const running = openIntervals.has(interval.intervalId) && !waiting
        const standalone = interval.taskId === null
        const name = interval.taskTitle ?? interval.focusTitle ?? null
        const stateText = waiting ? t('nav.live.reconcile') : running ? t('nav.live.running') : null
        const start = formatLocalTime(interval.startAt, tz)
        const range = stateText === null ? timeRange(interval.startAt, slice.segment.endAt, tz) : `${start}–${stateText}`
        // 外部 Agent 补记的专注（proposalId）和 AI 建的时间块一样标出来：读屏名、data-ai、轨道上的 ✦
        // 商量出来的是用户自己说的，不标
        const aiAdded = interval.proposalId !== undefined && !said.has(interval.sessionId)
        const label = [range, t('calendar.focus'), name, standalone ? interval.projectName ?? sessionName(locale, null) : null, aiAdded ? t('session.aiAdded') : null]
          .filter(part => part !== null).join(' · ')
        const top = y(slice.startMin)
        const height = Math.max(4, y(slice.endMin) - top)
        // 不用上面两个位置相减的 height 判断：浮点误差会让正好 15 分钟（12px）的算成短框
        const slotHeight = hourOffset(slice.endMin, slice.startMin)
        const tiny = slotHeight < 12
        // 占满整列时，计时中、暂停、待核对的小牌放到框的上方：标题会写满整个框，放在框里就盖住字
        const chipTop = (inside: number): number => (slice.full && top >= 22 ? top - 22 : inside)
        const style: CSSProperties & Record<string, string | number> = { top, height }
        // 占满整列的轨道把车道交给 CSS（按整列宽等分），其余的车道在 40% 轨道里等分。
        const full = slice.full ? { 'data-full': '' } : {}
        if (slice.lanes > 1 && slice.full) {
          style['--lane'] = slice.lane
          style['--lanes'] = slice.lanes
        } else if (slice.lanes > 1) {
          style.width = `calc(var(--db-trace-width) / ${slice.lanes})`
          style.right = `calc(2px + var(--db-trace-width) * ${slice.lanes - 1 - slice.lane} / ${slice.lanes})`
        }
        const ghost = ghostOfFocus(interval)
        if (ghost !== null) {
          return (
            <GhostChip
              key={slice.key}
              rail
              ghost={ghost}
              startMin={slice.startMin}
              height={slotHeight}
              tiny={tiny}
              full={slice.full}
              cols={slice.lanes}
              style={style}
              dragging={dragIds.has(interval.sessionId)}
              suppressClick={suppressClick}
              onDown={(event) => {
                // 跨过零点的专注切成两段画，和跨日的块一样不能拖
                onGhostDown(event, {
                  ...slice.segment,
                  item: asBlock(ghost),
                  day,
                  crossDay: localDateOf(ghost.endAt - 1, tz) !== dayOfGhost(ghost, tz),
                  continuesBefore: false,
                  continuesAfter: false,
                })
              }}
            />
          )
        }
        const pausedHere = current !== null && current.session.status === 'paused' && current.session.id === interval.sessionId
          && slice.endMin === Math.max(...(bySession.get(interval.sessionId) ?? []).map(item => item.endMin))
        return (
          <Fragment key={slice.key}>
            <button
              type="button"
              className={`db-trace ${colorClass(interval.projectColor)}`}
              {...full}
              {...(slice.lanes > 1 ? { 'data-lanes': '' } : {})}
              data-focus={interval.intervalId}
              data-session={interval.sessionId}
              {...(slotHeight < 30 ? { 'data-size': 'xs' } : {})}
              {...(tiny ? { 'data-tiny': '' } : {})}
              // data-standalone 会把颜色盖成中性色，归了项目的独立专注不加，用项目颜色
              {...(standalone && interval.projectName === undefined ? { 'data-standalone': '' } : {})}
              {...(running ? { 'data-running': '' } : {})}
              {...(waiting ? { 'data-reconcile': '' } : {})}
              {...(aiAdded ? { 'data-ai': '' } : {})}
              style={style}
              aria-label={label}
              aria-haspopup="dialog"
              aria-expanded={tracePop === interval.intervalId}
              onPointerEnter={() => {
                onHover(interval.intervalId)
              }}
              onPointerLeave={() => {
                onHover(null)
              }}
              onFocus={() => {
                onHover(interval.intervalId)
              }}
              onBlur={() => {
                onHover(null)
              }}
              onClick={(event) => {
                event.stopPropagation()
                onOpen(interval.intervalId)
              }}
            >
              <span className="db-trace-title">
                {name ?? sessionName(locale, null)}
                {aiAdded ? <Sparkle className="db-trace-ai" /> : null}
                {tiny ? null : <>{' '}<span className="db-block-time">{localDateOf(interval.startAt, tz) === day ? start : '00:00'}</span></>}
              </span>
            </button>
            {hoverTrace === interval.intervalId && !running && !waiting
              ? (
                <span className="db-trace-chip" {...full} style={{ top: top + Math.min(4, height / 2 - 10) }}>
                  <span>{`${name ?? sessionName(locale, null)} · ${timeRange(interval.startAt, slice.segment.endAt, tz)}`}</span>
                </span>
              )
              : null}
            {waiting && nowMinute !== null && day === localDateOf(interval.startAt, tz)
              ? (
                <>
                  <span
                    className="db-trace-gap"
                    {...full}
                    style={{ top: y(slice.endMin), height: Math.max(0, y(nowMinute) - y(slice.endMin)) }}
                  />
                  <span className="db-live-chip" data-state="reconcile" {...full} style={{ top: chipTop(top - 4) }}>
                    <Icon name="warning" className="db-icon-12" />
                    <span>{t('nav.live.reconcile')}</span>
                  </span>
                </>
              )
              : null}
            {running
              ? <span className="db-live-chip" data-state="running" {...full} style={{ top: chipTop(y(slice.endMin) - 28) }}>{t('nav.live.running')}</span>
              : null}
            {pausedHere
              ? <span className="db-live-chip" data-state="paused" {...full} style={{ top: chipTop(y(slice.endMin) - 28) }}>{t('nav.live.paused')}</span>
              : null}
          </Fragment>
        )
      })}
      {pauses.map(pause => (
        <span
          key={pause.key}
          className={`db-trace-pause ${colorClass(pause.slice.segment.interval.projectColor)}`}
          {...(pause.slice.full ? { 'data-full': '' } : {})}
          style={{ top: y(pause.from), height: Math.max(2, y(pause.to) - y(pause.from)) }}
        />
      ))}
    </>
  )
}

function TracePopover({ interval, running, onClose, onOpenRecord }: {
  interval: CalendarFocusInterval
  running: boolean
  onClose: () => void
  onOpenRecord: () => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const reconcile = usePendingReconcile()
  const said = useSaidIds()
  const waiting = reconcile !== null && running && reconcile.session.id === interval.sessionId
  const standalone = interval.taskId === null
  const endAt = waiting ? reconcile.lastActivityAt : interval.endAt
  const date = localDateOf(interval.startAt, tz)
  const name = interval.taskTitle ?? interval.focusTitle ?? sessionName(locale, null)
  const duration = (endAt ?? controller.now()) - interval.startAt
  return (
    <Popover
      open
      onClose={onClose}
      anchorRect={anchorOf(`[data-focus="${interval.intervalId}"]`)}
      floating="right"
      label={t('week.tracePopLabel')}
      className={`db-block-pop ${colorClass(interval.projectColor)}`}
    >
      <div className="db-block-pop-project">
        <Glyph kind="actual" standalone={standalone && interval.projectName === undefined} reconcile={waiting} />
        <span>{t('week.traceKind')}{standalone ? ` · ${interval.projectName ?? sessionName(locale, null)}` : ''}</span>
      </div>
      <div className="db-block-pop-title" tabIndex={-1} data-autofocus="">{name}</div>
      {interval.proposalId === undefined || said.has(interval.sessionId) ? null : <div className="db-block-pop-meta"><AiMark label={t('session.aiAdded')} /></div>}
      <div className="db-block-pop-when">
        {`${dayLabel(locale, date, today)} · ${formatLocalTime(interval.startAt, tz)}–${endAt === null ? t('nav.live.running') : formatLocalTime(endAt, tz)} · ${formatDuration(locale, duration)}`}
      </div>
      {waiting
        ? <div className="db-block-pop-meta"><span style={{ color: 'var(--db-orange)' }}>{t('week.traceIdle', { time: formatLocalTime(reconcile.lastActivityAt, tz) })}</span></div>
        : null}
      <div className="db-block-pop-actions">
        {waiting
          ? (
            <Button
              variant="primary"
              size="sm"
              label={t('session.card.goReconcile')}
              onClick={() => {
                onClose()
                run(controller.openReconcile())
              }}
            />
          )
          : null}
        <Button
          size="sm"
          label={t(standalone ? 'week.traceOpenRecord' : 'blockDetail.openTask')}
          onClick={() => {
            if (standalone) {
              onOpenRecord()
              return
            }
            const taskId = interval.taskId
            if (taskId === null) return
            onClose()
            controller.navigate({ name: 'task', id: taskId })
          }}
        />
      </div>
    </Popover>
  )
}

function ConflictPopover({ pending, onCancel, onClose, onConfirm }: {
  pending: PendingMove
  onCancel: () => void
  onClose: () => void
  onConfirm: () => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const talkT = useTalkT()
  const only = pending.moves.length === 1 ? pending.moves[0] : undefined
  return (
    <Popover
      open
      role="alertdialog"
      onClose={onClose}
      anchorRect={anchorOf('.db-block-ghost')}
      floating="right"
      label={t('week.moveConflictLabel')}
      className={`db-block-pop ${colorClass(pending.moves[0]?.item.projectColor ?? null)}`}
    >
      <div className="db-popover-title" style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--db-orange)' }}>
        <Icon name="warning" />
        <span>{only === undefined ? talkT('talk.grid.moveConflict') : t('week.moveConflictTitle', { range: `${minuteLabel(only.target.startMin)}–${minuteLabel(only.target.endMin)}` })}</span>
      </div>
      <ul className="db-conflict-list">
        {pending.overlaps.map(other => (
          <li key={other.block.id} className={other.block.kind === 'routine' && other.projectColor === null ? '' : colorClass(other.projectColor)}>
            <Glyph kind="plan" routine={other.block.kind === 'routine' && other.projectColor === null} />
            <span className="db-conflict-text">
              <span className="db-truncate" title={blockTitle(other)}>{blockTitle(other)}</span>
              <span className="db-conflict-time">{`${dayLabel(locale, localDateOf(other.block.startAt, tz), today)} · ${timeRange(other.block.startAt, other.block.endAt, tz)}`}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="db-field-hint">
        {t('week.moveConflictHintA')}
        <br />
        {t('week.moveConflictHintB')}
      </p>
      <div className="db-block-pop-actions">
        <Button size="sm" label={t('week.moveUndo')} data-autofocus="" onClick={onCancel} />
        <Button variant="primary" size="sm" label={t('week.moveAnyway')} style={{ marginLeft: 'auto' }} onClick={onConfirm} />
      </div>
    </Popover>
  )
}

// ───────────────────────────── 截止行 ─────────────────────────────

/**
 * 待核对的会话。核对框开着时用框里的信息；框关掉（稍后核对）以后会话仍然待核对，
 * 周视图的实际轨道要继续画成「待核对」，不能退回「计时中」，所以回头读当前会话。
 */
function usePendingReconcile(): ReconcileInfo | null {
  const reconcile = useMain(state => state.reconcile)
  const current = useMain(state => state.current)
  return useMemo(() => {
    if (reconcile !== null) return reconcile
    if (current === null || !current.session.reconcilePending) return null
    return { session: current.session, taskTitle: null, lastActivityAt: current.session.lastActivityAt, gapMs: 0, reason: 'long-gap' as const }
  }, [reconcile, current])
}

function DueCell({ day, today, dues, ghosts = [], moreOpen, onMore }: {
  day: LocalDate
  today: LocalDate
  dues: readonly DueMarker[]
  /** 还没确认的截止。 */
  ghosts?: ReturnType<OpenOnCalendar['dues']['get']>
  moreOpen: boolean
  onMore: () => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const shown = dues.length > 2 ? dues.slice(0, 1) : dues
  return (
    <div className="db-week-due-cell">
      {ghosts.map(ghost => <DueGhost key={`${ghost.talkId}:${ghost.item.n}`} {...ghost} />)}
      {shown.map((due) => {
        const done = due.status === 'done'
        const tone = done ? null : due.overdue ? 'overdue' : day === today ? 'today' : null
        const label = `${due.title}${done ? t('week.dueDone') : tone === 'today' ? t('week.dueToday') : tone === 'overdue' ? t('week.dueOverdue') : ''}`
        return (
          <button
            key={due.taskId}
            type="button"
            className={`db-due ${colorClass(due.projectColor)}`}
            {...(tone === null ? {} : { 'data-tone': tone })}
            {...(done ? { 'data-done': '' } : {})}
            title={label}
            aria-label={label}
            onClick={() => {
              controller.navigate({ name: 'task', id: due.taskId })
            }}
          >
            <Icon name={done ? 'check' : 'flag'} />
            <span className="db-dot" aria-hidden="true" />
            <span className="db-truncate">{due.title}</span>
          </button>
        )
      })}
      {dues.length > 2
        ? (
          <button
            type="button"
            className="db-due db-due-more"
            data-fk={`dueMore:${day}`}
            data-due-more={day}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            onClick={onMore}
          >
            {t('week.dueMore', { count: dues.length - 1 })}
          </button>
        )
        : null}
    </div>
  )
}

function DueListPopover({ day, dues, today, onClose }: {
  day: LocalDate
  dues: readonly DueMarker[]
  today: LocalDate
  onClose: () => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  return (
    <Popover
      open
      onClose={onClose}
      anchorRect={anchorOf(`[data-due-more="${day}"]`)}
      floating="right"
      label={t('week.dueListLabel', { date: dayLabel(locale, day, today) })}
      className="db-more-pop"
    >
      <div className="db-more-head">{t('week.dueListLabel', { date: dayLabel(locale, day, today) })}</div>
      {dues.map((due, index) => (
        <button
          key={due.taskId}
          type="button"
          className={`db-menu-item ${colorClass(due.projectColor)}`}
          {...(index === 0 ? { 'data-autofocus': '' } : {})}
          onClick={() => {
            onClose()
            controller.navigate({ name: 'task', id: due.taskId })
          }}
        >
          <Icon name={due.status === 'done' ? 'check' : 'flag'} />
          <span className="db-dot" aria-hidden="true" />
          <span className="db-truncate">{due.title}</span>
        </button>
      ))}
    </Popover>
  )
}
