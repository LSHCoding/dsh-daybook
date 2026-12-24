// 周视图（V0.1.2 spec 5.1）：计划是日历的主角（浅项目色底 + 左边一条实线），实际专注是每天右侧 8px 的窄轨道。
// 同类计划重叠时并排（calendar.ts 按日列的实际宽度算最多几列，放不下的收成「+N」）；打开时当前周滚到「现在」，别的周滚到最早的块。
// 单击或拖选空白处、「安排时间」、⌘N、把待办拖进格子都打开贴着选区的快速新建浮层（QuickNew）；块可以拖动改时间、拖下边改时长
// （15 分钟吸附，重叠时弹冲突浮层）；点块开贴着块的详情浮层（BlockDetailPopover）。待办栏默认收起（WeekTodoPanel）。
// 有浮层或选区时，第一次点空白只关闭，不新建。

import {
  Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement,
} from 'react'
import { sessionName, taskStatusName, weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, formatLocalTime, localDateOf, localDateMinutesToEpoch, localParts, weekdayOf } from '../../../../shared/time.ts'
import type { BlockDraft, CalendarBlock, CalendarFocusInterval, CurrentSession, DueMarker, Id, LocalDate, ReconcileInfo } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import {
  DAY_MINUTES, EARLY_HOURS_END, HOUR_PX, enterThreeDays, groupDues, isoWeek, layoutWeekDay, maxBlockColumns, minuteLabel, rangeOfDays,
  slotMinute, slotSelection, splitByDay, splitFocusByDay, threeDayPage, threeDays, weekDays, weekScrollTop, type ActualSlice,
  type DaySegment, type MoreSlice, type PlanSlice, type WeekDayLayout,
} from '../../calendar.ts'
import { fitColumn } from '../../fit-text.ts'
import { colorClass, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover, type PopoverRect } from '../../ui/Popover.tsx'
import { AiMark, Sparkle } from '../../ui/AiMark.tsx'
import { fieldsFromInitial, initialFromBlock, nextWholeHour, selectionDraft } from '../block-form-model.ts'
import { BlockDetailPopover } from '../dialogs/BlockDialog.tsx'
import { blockWhen, issueText } from '../dialogs/BlockForm.tsx'
import { QuickNew, type QuickMore, type QuickSelection } from '../dialogs/QuickNew.tsx'
import { useBack, useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { SessionDetailDialog } from '../task/FocusSessions.tsx'
import { CalendarHeadActions, useNarrowWindow } from './CalendarHeadActions.tsx'
import { WeekTodoPanel } from './WeekTodoPanel.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** 鼠标移动不到这个距离算点击，不算拖。 */
const DRAG_THRESHOLD_PX = 4
const BLOCK_DRAG_THRESHOLD_PX = 5
const STEP_MIN = 15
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

interface PendingMove {
  item: CalendarBlock
  target: DragState
  draft: BlockDraft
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

/** 页头标题：「12 月 7 日 – 13 日」「Dec 7 – 13」；跨月写两个月。 */
function weekTitle(t: Translate, locale: 'zh' | 'en', first: LocalDate, last: LocalDate): string {
  const month = (date: LocalDate): string => (locale === 'zh'
    ? String(Number(date.slice(5, 7)))
    : new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`)))
  const from = Number(first.slice(8))
  const to = Number(last.slice(8))
  return first.slice(5, 7) === last.slice(5, 7)
    ? t('week.rangeSame', { month: month(first), from, to })
    : t('week.rangeCross', { fromMonth: month(first), from, toMonth: month(last), to })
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

/** span 为 3 时是 3 天视图：date（不给是今天）起连续三天，翻页、今天、「安排时间」都留在 3 天视图里。 */
export function WeekPage({ date, span }: { date?: LocalDate | undefined; span?: 3 | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const tz = useMain(state => state.tz)
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const selected = useMain(state => state.selectedTodo)
  const todoOpen = useMain(state => state.todoOpen)
  const detailOpen = useMain(state => state.blockDialog?.mode === 'detail' ? state.blockDialog.id : null)
  const current = useMain(state => state.current)
  const reconcile = usePendingReconcile()
  const narrow = useNarrowWindow()
  // now 只给当前时间线用（每分钟一次）；今天读总控里的 state.today。
  const now = useNow(60_000)
  const [pop, setPopState] = useState<Pop | null>(null)
  // 快速新建开着时过了午夜，等它关掉再换天：不带日期的 3 天视图会往后挪一天，浮层和打了一半的标题就没了。
  const currentDay = useToday()
  const shownDay = useRef(currentDay)
  if (pop?.kind !== 'quick') shownDay.current = currentDay
  const today = shownDay.current
  const anchor = date ?? today
  const days = useMemo(() => (span === 3 ? threeDays(anchor) : weekDays(anchor, weekStart)), [span, anchor, weekStart])
  const range = useMemo(() => rangeOfDays(days, tz), [days, tz])
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const focus = useQuery('sessions.range', range, ['sessions', 'tasks', 'projects'])
  const todos = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const todoItems = useMemo(() => (todos.data ?? []).filter(item => item.task.status !== 'done' && item.task.archivedAt === null && !item.projectArchived), [todos.data])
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
  const segments = useMemo(() => splitByDay(calendar.data?.blocks ?? [], days, tz), [calendar.data, days, tz])
  const actuals = useMemo(() => splitFocusByDay(intervals, days, tz, now), [intervals, days, tz, now])
  const dues = useMemo(() => groupDues(calendar.data?.dueTasks ?? []), [calendar.data])

  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const savedScroll = useRef<number | null>(null)
  const openedFor = useRef<string | null>(null)
  const dragRef = useRef<DragState | null>(null)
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
  const [drag, setDragState] = useState<DragState | null>(null)
  const [pending, setPending] = useState<PendingMove | null>(null)
  const [columnWidth, setColumnWidth] = useState<number>(
    () => (window.innerWidth < 1080 ? DEFAULT_COLUMN_WIDTH.narrow : DEFAULT_COLUMN_WIDTH.wide),
  )
  const visibleStart = earlyExpanded ? 0 : EARLY_HOURS_END
  const loadError = calendar.error ?? focus.error
  const loading = calendar.data === null && loadError === null
  const selectedItem = todoItems.find(item => item.task.id === selected) ?? null
  const isCurrentWeek = days.includes(today)
  const drawer = narrow && todoOpen

  const setPop = (next: Pop | null): void => {
    setPopState(next)
  }
  const setDrag = (next: DragState | null): void => {
    dragRef.current = next
    setDragState(next)
  }

  const hiddenCount = useMemo(() => days.reduce((count, day) => count
    + (segments.get(day) ?? []).filter(segment => segment.startMin < EARLY_HOURS_END).length
    + (actuals.get(day) ?? []).filter(segment => segment.startMin < EARLY_HOURS_END).length, 0), [days, segments, actuals])
  const layouts = useMemo(() => days.map((day): WeekDayLayout => layoutWeekDay(
    segments.get(day) ?? [], actuals.get(day) ?? [], visibleStart, full => maxBlockColumns(columnWidth, day > today || full),
  )), [days, segments, actuals, visibleStart, columnWidth, today])

  useEffect(() => {
    // 选中的任务离开了待办列表（在别处完成、归档）：取消选中，免得点时段时还用它预填。
    // 只在读到新的列表时核对（依赖是列表本身）：刚新建并选中的任务要等列表重新读回来，旧列表里没有它不算离开。
    const items = todos.data
    if (items === null || selected === null || items.some(item => item.task.id === selected)) return
    controller.selectTodo(null)
  }, [todos.data])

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
    // 只关详情浮层：不带日期的 3 天视图每过午夜就换一次第一天，正在填的表单不能跟着没了。
    // 「在日历中查看」跳过来的同时打开了新的详情，那个要留着，所以只关换周之前就开着的。
    const dialog = controller.state.blockDialog
    if (dialog?.mode === 'detail' && dialog.id === shownDetail.current) controller.closeBlockDialog()
  }, [days[0]])
  useEffect(() => {
    shownDetail.current = detailOpen
  }, [detailOpen])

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

  const first = days[0] ?? anchor
  const last = days.at(-1) ?? anchor
  const week = isoWeek((span === 3 ? days[0] : days[3]) ?? anchor)
  const nowMinute = (() => {
    const parts = localParts(now, tz)
    return parts.hour * 60 + parts.minute
  })()

  // 跨过紧凑档断点时，待办栏按窗口宽度收起或回到记下的选择（V0.1.3 起默认显示）。
  useEffect(() => {
    controller.fitTodoToWindow(narrow)
  }, [narrow])

  // 紧凑档的待办抽屉：点抽屉外面关闭，关掉后焦点回到页头的「待办」。
  useEffect(() => {
    if (!drawer) return undefined
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Element) || target.closest('.db-todo, .db-popover, .db-backdrop, [data-fk="todo"]') !== null) return
      controller.toggleTodo(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('mousedown', onDown)
    }
  }, [drawer])
  const closeTodo = (): void => {
    controller.toggleTodo(false)
    setTimeout(() => {
      document.querySelector<HTMLElement>('[data-fk="todo"]')?.focus({ preventScroll: true })
    }, 0)
  }

  // ───────────── 快速新建 ─────────────

  const openQuick = (selection: QuickSelection, taskId: Id | null = selectedItem?.task.id ?? null, returnTo?: HTMLElement | null): void => {
    const active = document.activeElement
    if (selection.startMin < visibleStart) setEarlyExpanded(true)
    setPop({ kind: 'quick', selection, taskId, returnTo: returnTo ?? (active instanceof HTMLElement ? active : null) })
  }
  const schedule = (): void => {
    // 点击时才取当前时间（now 只给时间线用，每分钟刷新）。
    const next = nextWholeHour(controller.now(), tz)
    let day = next.date
    let startMin = next.startMin
    if (isCurrentWeek && day > (days.at(-1) ?? day)) {
      // 周日 23 点以后，下一个整点是下周一 00:00：翻到那一周再开快速新建，不预填这一周第一天已经过去的时段。
      // 翻周时上一周的浮层会被清掉，所以等 days 换成新一周以后再开（见下面的 effect）。
      pendingQuick.current = { day, startMin }
      controller.navigate(span === 3 ? threeDayPage(day, today) : { name: 'week', date: day }, { keepBack: true })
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
    controller.setQuickNew(() => {
      scheduleRef.current()
    })
    return () => {
      controller.setQuickNew(null)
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
    for (const column of document.querySelectorAll<HTMLElement>('.db-week-col')) {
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
  const commitMove = async (move: Pick<PendingMove, 'item' | 'draft' | 'resize'>, acceptOverlap: boolean): Promise<void> => {
    const { item, draft, resize } = move
    const { block } = item
    // 移动只写起止，撤销也只把起止改回去：标题、备注等其余字段用块现在的值。
    // 以前撤销时把移动前的整块交回去，气泡还在的几秒里改过的标题、备注会被静默改回（红线 1）。
    const moved = { startAt: draft.startAt, endAt: draft.endAt }
    try {
      await controller.api.call('blocks.update', { id: block.id, draft: moved, acceptOverlap })
    } catch (error: unknown) {
      cancelMove()
      controller.toastError(error)
      return
    }
    controller.bump(['blocks'])
    cancelMove(true)
    controller.toast(t(resize ? 'week.resized' : 'week.moved', { when: blockWhen(locale, draft, tz, today) }), 'info', {
      label: t('block.undo'),
      undo: true,
      run: () => {
        run((async () => {
          // 块的起止已经不是这次移动写入的值（又被挪过）时，主进程报 daybook/block/changed，不撤销，气泡说明原因
          await controller.api.call('blocks.update', {
            id: block.id, draft: { startAt: block.startAt, endAt: block.endAt }, acceptOverlap: true, expectedTimes: moved,
          })
          controller.bump(['blocks'])
        })(), (error: unknown) => {
          controller.toastError(error)
        })
      },
    })
  }
  /** 目标位置没有冲突就直接移动；和已有安排重叠时停下，贴着目标位置弹冲突浮层。 */
  const applyMove = async (item: CalendarBlock, target: DragState, resize: boolean): Promise<void> => {
    const draft = draftOf(item, target, resize)
    if (draft === null) {
      cancelMove()
      return
    }
    try {
      const result = await controller.api.call('blocks.check', { draft, ignoreBlockId: item.block.id })
      if (result.errors[0] !== undefined) {
        cancelMove()
        controller.toast(issueText(t, result.errors[0]), 'error')
        return
      }
      if (result.warnings.some(issue => issue.code === 'overlap')) {
        setPending({ item, target, draft, overlaps: result.overlaps, resize })
        setDrag(target)
        setPop({ kind: 'conflict' })
        return
      }
    } catch (error: unknown) {
      cancelMove()
      controller.toastError(error)
      return
    }
    await commitMove({ item, draft, resize }, false)
  }
  const beginBlockGesture = (event: ReactPointerEvent<HTMLButtonElement>, slice: PlanSlice): void => {
    const { segment } = slice
    openedOnDown.current = detailOpen
    if (event.pointerType !== 'mouse' || event.button !== 0 || segment.crossDay || segment.continuesBefore || segment.continuesAfter) return
    const { item } = segment
    const resize = event.target instanceof Element && event.target.closest('.db-block-resize') !== null
    const origin = initialFromBlock(item, tz)
    const length = blockLength(item)
    // 凌晨折叠时拖不进看不见的 00:00–07:00：块本来就在更早的位置（只露出一截）时以它为下限。
    const floor = Math.min(origin.startMin, visibleStart)
    const startX = event.clientX
    const startY = event.clientY
    let moved = false
    let canceled = false
    const targetAt = (e: PointerEvent): DragState => {
      const dy = Math.round(((e.clientY - startY) / HOUR_PX) * 60 / STEP_MIN) * STEP_MIN
      if (resize) {
        const endMin = Math.min(DAY_MINUTES, Math.max(origin.startMin + STEP_MIN, origin.endMin + dy))
        return { id: item.block.id, day: origin.date, startMin: origin.startMin, endMin }
      }
      const startMin = Math.max(floor, Math.min(DAY_MINUTES - length, origin.startMin + dy))
      return { id: item.block.id, day: dayAt(e.clientX) ?? origin.date, startMin, endMin: startMin + length }
    }
    const onMove = (e: PointerEvent): void => {
      if (canceled) return
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < BLOCK_DRAG_THRESHOLD_PX) return
      if (!moved) {
        moved = true
        setPop(null)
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
    }
    function onUp(): void {
      stop()
      if (!moved) return
      armSuppress()
      if (canceled) return
      const target = dragRef.current
      const unchanged = target !== null && target.day === origin.date && target.startMin === origin.startMin
        && (!resize || target.endMin === origin.endMin)
      if (target === null || unchanged) {
        setDrag(null)
        return
      }
      run(applyMove(item, target, resize))
    }
    gestureCleanup.current?.()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('keydown', onKey, true)
    gestureCleanup.current = stop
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
    setDrag(target)
    run(applyMove(item, target, resize))
  }

  // ───────────── 格子上的选区、拖放 ─────────────

  const overlayOpen = pop !== null || detailOpen !== null
  const selectionOf = (day: LocalDate): { startMin: number; endMin: number } | null => (
    pop?.kind === 'quick' && pop.selection.day === day ? pop.selection : null
  )

  const retry = (): void => {
    calendar.reload()
    focus.reload()
  }

  const dueDay = (day: LocalDate) => dues.get(day) ?? []
  // 幽灵块画在拖到的那一天，被拖的块不一定属于那一天：按 id 从整周的块里取，别让日列只在自己的布局里找。
  const dragItem = drag === null ? null : (calendar.data?.blocks.find(item => item.block.id === drag.id) ?? null)
  const moreDay = pop?.kind === 'more' || pop?.kind === 'moreDetail' ? pop.day : null
  const moreKey = pop?.kind === 'more' || pop?.kind === 'moreDetail' ? pop.key : null
  const moreSlice = moreDay === null ? null : layouts[days.indexOf(moreDay)]?.more.find(slice => slice.key === moreKey) ?? null
  const traceInterval = pop?.kind === 'trace' ? (focus.data ?? []).find(interval => interval.intervalId === pop.intervalId) ?? null : null

  return (
    <section
      className="db-week"
      aria-label={t(span === 3 ? 'calendar.threeDayView' : 'calendar.weekView')}
      style={{ '--db-week-days': days.length } as CSSProperties}
    >
      <PageHead
        back={back}
        title={weekTitle(t, locale, first, last)}
        sub={t('week.sub', { year: week.year, week: week.week })}
        titleGroup="db-week-title"
        actions={(
          <CalendarHeadActions
            view={span === 3 ? 'three' : 'week'}
            prevLabel={t(span === 3 ? 'calendar.prevDays' : 'calendar.prevWeek')}
            nextLabel={t(span === 3 ? 'calendar.nextDays' : 'calendar.nextWeek')}
            onPrev={() => {
              controller.navigate(
                span === 3 ? threeDayPage(addDays(anchor, -3), today) : { name: 'week', date: addDays(anchor, -7) },
                { keepBack: true },
              )
            }}
            onNext={() => {
              controller.navigate(
                span === 3 ? threeDayPage(addDays(anchor, 3), today) : { name: 'week', date: addDays(anchor, 7) },
                { keepBack: true },
              )
            }}
            onToday={() => {
              controller.navigate(span === 3 ? { name: 'week', days: 3 } : { name: 'week' }, { keepBack: true })
            }}
            onSwitch={(view) => {
              controller.navigate(
                view === 'month' ? { name: 'month', date: anchor } : view === 'three' ? enterThreeDays(anchor, today, weekStart) : { name: 'week', date: anchor },
                { keepBack: true },
              )
            }}
            onSchedule={schedule}
            todo={{
              open: todoOpen,
              count: todoItems.length,
              onToggle: () => {
                controller.toggleTodo()
              },
            }}
          />
        )}
      />
      <div className="db-week-body">
        <div
          className="db-week-grid"
          aria-busy={loading}
          {...(drawer ? { inert: '' } : {})}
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
          <div className="db-week-row db-week-head">
            <div />
            {days.map(day => (
              <div
                key={day}
                className={`db-week-day${day === today ? ' db-today' : ''}`}
                {...(weekdayOf(day) === 0 || weekdayOf(day) === 6 ? { 'data-weekend': '' } : {})}
                aria-current={day === today ? 'date' : undefined}
              >
                <span>{weekdayName(locale, weekdayOf(day))}</span>
                <span className="db-week-date">{Number(day.slice(8))}</span>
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
                  layout={layouts[index] ?? { plans: [], more: [], actuals: [] }}
                  columnWidth={columnWidth}
                  maxFont={days.length === 3 ? 16 : 14}
                  nowMinute={day === today ? nowMinute : null}
                  loading={loading}
                  selection={selectionOf(day)}
                  drag={drag !== null && drag.day === day ? drag : null}
                  dragId={drag?.id ?? null}
                  dragItem={drag !== null && drag.day === day ? dragItem : null}
                  detailOpen={detailOpen}
                  moreOpen={moreDay === day ? moreKey : null}
                  tracePop={pop?.kind === 'trace' ? pop.intervalId : null}
                  openIntervals={openIntervals}
                  reconcile={reconcile}
                  current={current}
                  overlayOpen={overlayOpen}
                  suppressBlockClick={suppressBlockClick}
                  openedOnDown={openedOnDown}
                  onSelect={(startMin, endMin, taskId) => {
                    setPop(null)
                    openQuick({ day, startMin, endMin }, taskId, document.querySelector<HTMLElement>('.db-week-scroll'))
                  }}
                  onBlock={(id) => {
                    setPop(null)
                    controller.openBlockDetail(id)
                  }}
                  onBlockDown={beginBlockGesture}
                  onBlockKey={nudge}
                  onMore={(key) => {
                    const justClosed = downMore.current?.more === `${day}:${key}`
                    downMore.current = null
                    if (justClosed) return
                    setPop(pop?.kind === 'more' && pop.day === day && pop.key === key ? null : { kind: 'more', day, key, focus: null })
                  }}
                  onTrace={(intervalId) => {
                    controller.closeBlockDialog()
                    setPop({ kind: 'trace', intervalId })
                  }}
                />
              ))}
            </div>
          </div>
        </div>
        {todoOpen
          ? (
            <WeekTodoPanel
              items={todoItems}
              loaded={todos.data !== null}
              error={todos.error}
              selected={selected}
              today={today}
              narrow={narrow}
              onClose={closeTodo}
            />
          )
          : null}
      </div>
      {pop?.kind === 'quick'
        ? (
          <QuickNew
            key={`${pop.selection.day}:${pop.selection.startMin}:${pop.selection.endMin}`}
            selection={pop.selection}
            blocks={calendar.data?.blocks ?? []}
            tasks={todoItems}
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
    </section>
  )
}

// ───────────────────────────── 日列 ─────────────────────────────

interface WeekDayColumnProps {
  day: LocalDate
  today: LocalDate
  visibleStart: number
  layout: WeekDayLayout
  /** 列宽变了要重算框里的字号。 */
  columnWidth: number
  /** 框里标题的最大字号（px）。 */
  maxFont: number
  nowMinute: number | null
  loading: boolean
  selection: { startMin: number; endMin: number } | null
  drag: DragState | null
  dragId: Id | null
  /** 被拖的块（只给拖到的那一天）：幽灵块的颜色取自它。 */
  dragItem: CalendarBlock | null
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
  /** 单击、拖选（15 分钟格）或把待办拖进来：打开快速新建。 */
  onSelect: (startMin: number, endMin: number, taskId?: Id | null) => void
  onBlock: (id: Id) => void
  onBlockDown: (event: ReactPointerEvent<HTMLButtonElement>, slice: PlanSlice) => void
  onBlockKey: (event: KeyboardEvent<HTMLButtonElement>, slice: PlanSlice) => void
  onMore: (key: string) => void
  onTrace: (intervalId: number) => void
}

function WeekDayColumn({
  day, today, visibleStart, layout, columnWidth, maxFont, nowMinute, loading, selection, drag, dragId, dragItem, detailOpen, moreOpen,
  tracePop, openIntervals, reconcile, current, overlayOpen, suppressBlockClick, openedOnDown, onSelect, onBlock, onBlockDown, onBlockKey,
  onMore, onTrace,
}: WeekDayColumnProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const root = useRef<HTMLDivElement | null>(null)
  const gesture = useRef<{ id: number; originY: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [dragSelection, setDragSelection] = useState<{ startMin: number; endMin: number } | null>(null)
  const [hoverTrace, setHoverTrace] = useState<number | null>(null)
  const future = day > today
  const shown = dragSelection ?? selection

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
  const ghost = drag === null ? null : dragItem
  // 虚影按拖到的目标时段判断宽窄（和松手后的布局一致）：目标时段不和这一天的专注重叠时占满整列，否则让出右侧专注轨道
  const ghostFull = drag !== null && !layout.actuals.some(actual => drag.startMin < actual.endMin && actual.startMin < drag.endMin)

  return (
    <div
      ref={root}
      className={`db-week-col${day === today ? ' db-today' : ''}`}
      data-day={day}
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
        const picked = slotSelection(active.originY, y, visibleStart)
        onSelect(picked.startMin, picked.endMin)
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
        onSelect(startMin, Math.min(DAY_MINUTES, startMin + 60))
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
        controller.selectTodo(id)
        onSelect(startMin, Math.min(DAY_MINUTES, startMin + 60), id)
      }}
    >
      {loading ? <Skeletons day={day} /> : null}
      {plan.map(slice => (
        <BlockChip
          key={slice.key}
          slice={slice}
          visibleStart={visibleStart}
          dragging={dragId === slice.segment.item.block.id}
          expanded={detailOpen === slice.segment.item.block.id}
          suppressClick={suppressBlockClick}
          openedOnDown={openedOnDown}
          onOpen={onBlock}
          onDown={onBlockDown}
          onKey={onBlockKey}
        />
      ))}
      {layout.more.map(more => (
        <MoreChip key={more.key} more={more} day={day} visibleStart={visibleStart} open={moreOpen === more.key} onClick={onMore} />
      ))}
      {drag !== null && ghost !== null
        ? (
          <>
            <div
              className={`db-block-ghost ${colorClass(ghost.projectColor)}`}
              {...(ghostFull ? { 'data-full': '' } : {})}
              style={{ top: hourOffset(drag.startMin, visibleStart) + 1, height: hourOffset(drag.endMin, drag.startMin) - 2 }}
            />
            <span className="db-drag-chip" style={{ top: Math.max(0, hourOffset(drag.startMin, visibleStart) - 24) }}>
              {`${minuteLabel(drag.startMin)}–${minuteLabel(drag.endMin)}`}
            </span>
          </>
        )
        : null}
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
        onHover={setHoverTrace}
        onOpen={onTrace}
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
}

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

function BlockChip({ slice, visibleStart, dragging, expanded, suppressClick, openedOnDown, onOpen, onDown, onKey }: {
  slice: PlanSlice
  visibleStart: number
  dragging: boolean
  expanded: boolean
  suppressClick: { current: boolean }
  openedOnDown: { current: Id | null }
  onOpen: (id: Id) => void
  onDown: (event: ReactPointerEvent<HTMLButtonElement>, slice: PlanSlice) => void
  onKey: (event: KeyboardEvent<HTMLButtonElement>, slice: PlanSlice) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const { segment } = slice
  const { item } = segment
  const { block } = item
  const routine = block.kind === 'routine'
  // 日常块挂了项目就用项目色（同任务块），没挂项目才用绿色斜纹（V0.1.5）
  const stripes = routine && item.projectColor === null
  const title = blockTitle(item)
  const times = segmentTimes(segment, tz)
  const height = hourOffset(slice.endMin, slice.startMin)
  const markers: string[] = []
  if (routine) markers.push(t('calendar.routine'))
  if (block.source === 'ai') markers.push(t('calendar.aiMarker'))
  if (item.overdue) markers.push(t('calendar.overdue'))
  if (item.archived) markers.push(t('calendar.archived'))
  if (segment.crossDay) markers.push(t('calendar.crossDay'))
  // 已完成的任务块用删除线表示，读屏和悬停提示里补一句状态
  if (item.taskStatus === 'done') markers.push(taskStatusName(locale, 'done'))
  // 并排时块很窄、文字会被裁掉：完整的时段、标题、项目和标记放进悬停提示和读屏名。
  const label = [`${times.from}–${times.to}`, title, item.projectName, ...markers].filter(part => part !== null && part !== '').join(' · ')
  const style: CSSProperties & Record<string, string | number> = {
    top: hourOffset(slice.startMin, visibleStart) + 1,
    height: height - 2,
  }
  if (slice.cols > 1) {
    style['--col'] = slice.col
    style['--cols'] = slice.cols
  }
  return (
    <button
      type="button"
      className={`db-block ${stripes ? 'db-block-routine' : colorClass(item.projectColor)}${item.archived ? ' db-block-archived' : ''}`}
      data-block={block.id}
      data-size={height < 30 ? 'xs' : height < 44 ? 's' : 'm'}
      {...(slice.tiny ? { 'data-tiny': '' } : {})}
      {...(block.source === 'ai' ? { 'data-ai': '' } : {})}
      {...(item.taskStatus === 'done' ? { 'data-done': '' } : {})}
      {...(dragging ? { 'data-dragging': '' } : {})}
      {...(slice.cols > 1 ? { 'data-cols': '' } : {})}
      {...(slice.full ? { 'data-full': '' } : {})}
      style={style}
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      onPointerDown={(event) => {
        onDown(event, slice)
      }}
      onKeyDown={(event) => {
        onKey(event, slice)
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (suppressClick.current) return
        // 详情开着时点它自己：按下时浮层已经被「点外面」关掉了，这一下只是关，不再开。
        if (openedOnDown.current === block.id) {
          openedOnDown.current = null
          return
        }
        onOpen(block.id)
      }}
    >
      <span className="db-block-title">
        <span className="db-block-name">{title}</span>
        {slice.tiny ? null : <>{' '}<span className="db-block-time">{times.from}</span></>}
        {block.source === 'ai' ? <Sparkle className="db-block-ai" /> : null}
      </span>
      <span className="db-block-resize" aria-hidden="true" />
    </button>
  )
}

function MoreChip({ more, day, visibleStart, open, onClick }: {
  more: MoreSlice
  day: LocalDate
  visibleStart: number
  open: boolean
  onClick: (key: string) => void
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
        onClick(more.key)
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

function Traces({ day, actuals, visibleStart, nowMinute, hoverTrace, tracePop, openIntervals, reconcile, current, onHover, onOpen }: {
  day: LocalDate
  actuals: readonly ActualSlice[]
  visibleStart: number
  nowMinute: number | null
  hoverTrace: number | null
  tracePop: number | null
  openIntervals: ReadonlySet<number>
  reconcile: ReconcileInfo | null
  current: CurrentSession | null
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
        const aiAdded = interval.proposalId !== undefined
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
      {interval.proposalId === undefined ? null : <div className="db-block-pop-meta"><AiMark label={t('session.aiAdded')} /></div>}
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
  const { target } = pending
  return (
    <Popover
      open
      role="alertdialog"
      onClose={onClose}
      anchorRect={anchorOf('.db-block-ghost')}
      floating="right"
      label={t('week.moveConflictLabel')}
      className={`db-block-pop ${colorClass(pending.item.projectColor)}`}
    >
      <div className="db-popover-title" style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--db-orange)' }}>
        <Icon name="warning" />
        <span>{t('week.moveConflictTitle', { range: `${minuteLabel(target.startMin)}–${minuteLabel(target.endMin)}` })}</span>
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

function DueCell({ day, today, dues, moreOpen, onMore }: {
  day: LocalDate
  today: LocalDate
  dues: readonly DueMarker[]
  moreOpen: boolean
  onMore: () => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const shown = dues.length > 2 ? dues.slice(0, 1) : dues
  return (
    <div className="db-week-due-cell">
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
