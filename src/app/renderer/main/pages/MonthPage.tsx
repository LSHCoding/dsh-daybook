// 月视图（V0.1.2 spec 5.8）：6 × 7 固定 42 格，一格放几行按格子高度量；条目标题在前、时刻在行尾，放不下时最后一行是「还有 N 项」。
// 截止收成日期行右侧的一个小牌。点日期进那天的页（V0.1.9），「还有 N 项」打开当日列表（锚定浮层，可滚动）；点格子空白处开快速新建（QuickNew，时段能改）；
// 双击空白处跳到那一周；点条目开块详情浮层。有浮层或选区时第一下点空白只关闭。网格是一个 Tab 停点，方向键走日期。
// 和周视图同一个页头右侧控件（CalendarHeadActions）。块详情、完整表单、移除确认都是核心的（BlockDialog、BlockForm）。

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { taskStatusName, weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, addMonths, diffDays, monthGrid, weekdayOf } from '../../../../shared/time.ts'
import type { DueMarker, Id, LocalDate } from '../../../../shared/types.ts'
import { openDay, useSaidIds } from '../../agent/client.ts'
import { pick } from '../../agent/grid/Ghost.tsx'
import { ghostOf, listed, marksOf, sameList, useOpenOnCalendar, type Ghost, type Marks } from '../../agent/grid/open-ops.ts'
import {
  DAY_MINUTES, enterThreeDays, minuteLabel, monthCells, rangeOfDays, type DaySegment, type MonthCell,
} from '../../calendar.ts'
import { colorClass, dayLabel, monthTitle, relativeDay } from '../../format.ts'
import { describeError, useLocale, useT, useTalkT, type TalkTranslate, type Translate } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover, type PopoverRect } from '../../ui/Popover.tsx'
import { nextWholeHour } from '../block-form-model.ts'
import { BlockDetailPopover } from '../dialogs/BlockDialog.tsx'
import { QuickNew, type QuickMore, type QuickSelection } from '../dialogs/QuickNew.tsx'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import { CalendarHeadActions, useNarrowWindow } from './CalendarHeadActions.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 英文「Dec 1」用的月份缩写；中文写「12 月 1 日」。 */
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * 一格放几行（spec 2.2）：⌊(格高 − 上内边距 − 日期行 − 2 − 下内边距 + 2) / (行高 + 2)⌋。
 * 数字和 styles/pages/month.css 一致：常规档内边距 4 + 3、日期行 22、行高 20；紧凑档 3 + 2、20、18。没量到格高（测试）时放 3 行。
 */
const UNMEASURED_LINES = 3
function linesFor(rowHeight: number, compact: boolean): number {
  const chrome = compact ? 3 + 20 + 2 + 2 : 4 + 22 + 2 + 3
  const item = compact ? 18 : 20
  return Math.max(1, Math.floor((rowHeight - chrome + 2) / (item + 2)))
}

type Pop =
  | { kind: 'quick'; selection: QuickSelection }
  | { kind: 'day'; day: LocalDate; focus: Id | null }
  | { kind: 'dayBlock'; day: LocalDate; id: Id }

function anchorOf(selector: string): () => PopoverRect | null {
  return () => document.querySelector(selector)?.getBoundingClientRect() ?? null
}

function blockTitle(segment: DaySegment): string {
  return segment.item.block.kind === 'routine' ? segment.item.block.title : segment.item.taskTitle ?? ''
}

/** 标记（日常、AI、已过期、已归档、跨日）：格子里只画图形，文字写进悬停和读屏名。 */
function markersOf(t: Translate, talkT: TalkTranslate, segment: DaySegment): string[] {
  const markers: string[] = ghostOf(segment.item) === null ? [] : [talkT('talk.grid.pending')]
  if (segment.item.block.kind === 'routine') markers.push(t('calendar.routine'))
  if (segment.item.block.source === 'ai') markers.push(t('calendar.aiMarker'))
  if (segment.item.overdue) markers.push(t('calendar.overdue'))
  if (segment.item.archived) markers.push(t('calendar.archived'))
  if (segment.crossDay) markers.push(t('calendar.crossDay'))
  return markers
}

function segmentRange(segment: DaySegment): string {
  return `${minuteLabel(segment.startMin)}–${minuteLabel(segment.endMin)}`
}

function segmentLabel(t: Translate, talkT: TalkTranslate, segment: DaySegment): string {
  return [segmentRange(segment), blockTitle(segment), ...markersOf(t, talkT, segment)].join(' · ')
}

type DueTone = 'done' | 'today' | 'overdue' | null

function dueTone(due: DueMarker, today: LocalDate): DueTone {
  if (due.status === 'done') return 'done'
  if (due.overdue) return 'overdue'
  return due.dueDate === today ? 'today' : null
}

function dueState(t: Translate, locale: 'zh' | 'en', due: DueMarker, today: LocalDate): string {
  const tone = dueTone(due, today)
  if (tone === 'done') return t('month.due.done')
  if (tone === 'today') return t('month.due.today')
  if (tone === 'overdue') return t(pluralUiKey(locale, 'month.due.overdue', diffDays(due.dueDate, today)), { days: diffDays(due.dueDate, today) })
  return ''
}

/** 「标题（已过期 2 天）」；没有状态时只有标题。 */
function dueLabel(t: Translate, locale: 'zh' | 'en', due: DueMarker, today: LocalDate): string {
  const state = dueState(t, locale, due, today)
  if (state === '') return due.title
  return locale === 'en' ? `${due.title} (${state})` : `${due.title}（${state}）`
}

/** 几项截止合在一起的语气：有过期的算过期，有今天截止的算今天，全部完成算完成。 */
function groupTone(dues: readonly DueMarker[], today: LocalDate): DueTone {
  const tones = dues.map(due => dueTone(due, today))
  if (tones.includes('overdue')) return 'overdue'
  if (tones.includes('today')) return 'today'
  return tones.every(tone => tone === 'done') ? 'done' : null
}

function dueAria(t: Translate, locale: 'zh' | 'en', dues: readonly DueMarker[], today: LocalDate): string {
  const separator = locale === 'en' ? '; ' : '；'
  if (dues.every(due => due.status === 'done')) {
    return t('month.due.ariaDone', { count: dues.length, list: dues.map(due => due.title).join(separator) })
  }
  return t('month.due.aria', { count: dues.length, list: dues.map(due => dueLabel(t, locale, due, today)).join(separator) })
}

export function MonthPage({ date }: { date?: LocalDate | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const tz = useMain(state => state.tz)
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const detailOpen = useMain(state => state.blockDialog?.mode === 'detail' ? state.blockDialog.id : null)
  const narrow = useNarrowWindow()
  const today = useToday()
  const anchor = date ?? today
  const grid = useMemo(() => monthGrid(anchor, weekStart), [anchor, weekStart])
  const range = useMemo(() => rangeOfDays(grid, tz), [grid, tz])
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const [lines, setLines] = useState(UNMEASURED_LINES)
  const [pop, setPop] = useState<Pop | null>(null)
  const [focusDay, setFocusDay] = useState<LocalDate>(anchor)
  const gridRef = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<LocalDate | null>(null)
  // 按下时浮层、选区、详情是不是开着：「点外面」在 mousedown 里已经把它们关了，随后的 click 要知道这一下只是关闭。
  const downState = useRef<{ overlay: boolean; day: LocalDate | null; block: Id | null } | null>(null)
  const loadError = calendar.error
  const loading = calendar.data === null && loadError === null
  // 还没确认的画在当天的格子里；商量出来、已经写入的画成用户自己的，不挂 ✦（数据不动）
  const said = useSaidIds()
  const open = useOpenOnCalendar(calendar.data?.blocks ?? null, null)
  const own = useMemo(() => (calendar.data?.blocks ?? []).map(item => (
    item.block.source === 'ai' && said.has(item.block.id) ? { ...item, block: { ...item.block, source: 'user' as const } } : item
  )), [calendar.data, said])
  const cells = useSteadyCells(useMemo(
    () => monthCells(anchor, weekStart, [...own, ...open.blocks], calendar.data?.dueTasks ?? [], tz, lines),
    [anchor, weekStart, own, open.blocks, calendar.data, tz, lines],
  ))
  const tabDay = focusDay.slice(0, 7) === anchor.slice(0, 7) ? focusDay : anchor
  const month = anchor.slice(0, 7)
  const empty = calendar.data !== null
    && cells.every(cell => !cell.day.startsWith(month) || (cell.all.length === 0 && cell.dues.length === 0))

  // 翻月时上个月的浮层、选区和块详情关掉。「在日历中查看」离开月视图时同时打开了新的详情，那个要留着（同 WeekPage）。
  const shownDetail = useRef<Id | null>(null)
  useEffect(() => () => {
    setPop(null)
    const dialog = controller.state.blockDialog
    if (dialog?.mode !== 'detail' || dialog.id === shownDetail.current) controller.closeBlockDialog()
  }, [month])
  useEffect(() => {
    shownDetail.current = detailOpen
  }, [detailOpen])

  // 一格放几行：量第一行格子的高度（窗口缩放、开关侧栏都会变）。
  useLayoutEffect(() => {
    const element = gridRef.current
    if (element === null) return undefined
    const measure = (): void => {
      const height = element.querySelector<HTMLElement>('.db-month-row:not(.db-month-wd)')?.getBoundingClientRect().height ?? 0
      if (height > 0) setLines(prev => (prev === linesFor(height, narrow) ? prev : linesFor(height, narrow)))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [narrow])

  // 方向键换了日期后，焦点跟到新的日期按钮（翻月时要等网格重画）。
  useEffect(() => {
    const day = pendingFocus.current
    if (day === null) return
    const target = document.querySelector<HTMLElement>(`.db-month-date[data-day="${day}"]`)
    if (target === null) return
    pendingFocus.current = null
    target.focus({ preventScroll: true })
  })

  // ───────────── 新建 ─────────────

  /** 新建的默认时段：今天取下一个整点；别的日子从 09:00 起找第一个不和已有安排重叠的整点（到 21:00），都重叠时 09:00。 */
  const slotOf = (day: LocalDate): QuickSelection => {
    if (day === today) {
      const next = nextWholeHour(controller.now(), tz)
      if (next.date === day && next.startMin < DAY_MINUTES) {
        return { day, startMin: next.startMin, endMin: Math.min(DAY_MINUTES, next.startMin + 60) }
      }
      // 今天 23 点以后，下一个整点已经在次日：落到次日 00:00 并选中次日的格子（和周视图的「安排时间」一致），
      // 不回落到今天 09:00，那是已经过去的时段，直接保存就是一个过去的块。次日不在这个月历里时才走下面的扫描。
      if (next.date > day && cells.some(cell => cell.day === next.date)) {
        return { day: next.date, startMin: next.startMin, endMin: Math.min(DAY_MINUTES, next.startMin + 60) }
      }
    }
    const taken = cells.find(cell => cell.day === day)?.all ?? []
    for (let hour = 9; hour <= 21; hour += 1) {
      const startMin = hour * 60
      const free = !taken.some(segment => segment.startMin < startMin + 60 && segment.endMin > startMin)
      if (free) return { day, startMin, endMin: startMin + 60 }
    }
    return { day, startMin: 9 * 60, endMin: 10 * 60 }
  }
  const dateButton = (day: LocalDate): HTMLElement | null => document.querySelector<HTMLElement>(`.db-month-date[data-day="${day}"]`)
  const openQuick = (day: LocalDate, from?: HTMLElement | null): void => {
    controller.closeBlockDialog()
    const selection = slotOf(day)
    setFocusDay(selection.day)
    // 浮层关掉时 Popover 把焦点还给打开前拥有焦点的元素；点空白处时先把焦点放到这一天的日期上。
    if (from === undefined || from === null) dateButton(selection.day)?.focus({ preventScroll: true })
    setPop({ kind: 'quick', selection })
  }
  const schedule = (): void => {
    openQuick(tabDay, document.activeElement instanceof HTMLElement ? document.activeElement : null)
  }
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

  const handleMore = (request: QuickMore): void => {
    setPop(null)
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

  // ───────────── 网格键盘（WAI-ARIA 日期网格） ─────────────

  const columnOf = (day: LocalDate): number => (weekdayOf(day) - weekStart + 7) % 7
  const onDateKey = (event: KeyboardEvent<HTMLButtonElement>, day: LocalDate): void => {
    if (event.metaKey || event.altKey || event.ctrlKey) return
    let next: LocalDate | null = null
    switch (event.key) {
      case 'ArrowLeft': next = addDays(day, -1); break
      case 'ArrowRight': next = addDays(day, 1); break
      case 'ArrowUp': next = addDays(day, -7); break
      case 'ArrowDown': next = addDays(day, 7); break
      case 'Home': next = addDays(day, -columnOf(day)); break
      case 'End': next = addDays(day, 6 - columnOf(day)); break
      case 'PageUp': next = addMonths(day, event.shiftKey ? -12 : -1); break
      case 'PageDown': next = addMonths(day, event.shiftKey ? 12 : 1); break
      default: return
    }
    event.preventDefault()
    setFocusDay(next)
    pendingFocus.current = next
    if (next.slice(0, 7) !== month) controller.navigate({ name: 'month', date: next }, { keepBack: true })
    else setPop(null)
  }

  const closeOverlays = (): void => {
    setPop(null)
    controller.closeBlockDialog()
  }
  const openList = (day: LocalDate, from: HTMLElement): void => {
    const justClosed = downState.current?.day === day
    downState.current = null
    if (justClosed) return
    from.focus({ preventScroll: true })
    controller.closeBlockDialog()
    setFocusDay(day)
    setPop({ kind: 'day', day, focus: null })
  }
  const openBlock = (id: Id): void => {
    const justClosed = downState.current?.block === id
    downState.current = null
    if (justClosed) return
    setPop(null)
    controller.openBlockDetail(id)
  }
  const goWeek = (day: LocalDate): void => {
    closeOverlays()
    controller.navigate({ name: 'week', date: day }, { keepBack: true })
    setTimeout(() => {
      document.querySelector<HTMLElement>('.db-week-scroll')?.focus({ preventScroll: true })
    }, 0)
  }
  const overlayOpen = pop !== null || detailOpen !== null
  const listDay = pop?.kind === 'day' || pop?.kind === 'dayBlock' ? pop.day : null
  const listCell = cells.find(cell => cell.day === listDay) ?? null
  const quickDay = pop?.kind === 'quick' ? pop.selection.day : null
  const headers = grid.slice(0, 7)
  // 42 个格子只认这一份：里面的函数读最新的状态，引用一直不变，格子的 memo 才拦得住。
  const latest = useRef<CellActions | null>(null)
  latest.current = {
    onDateKey,
    onList: openList,
    onBlock: openBlock,
    onGhost: (ghost) => {
      const wasOverlay = downState.current?.overlay === true
      downState.current = null
      if (wasOverlay) closeOverlays()
      else pick(ghost)
    },
    onBlank: (day) => {
      const wasOverlay = downState.current?.overlay === true
      downState.current = null
      if (wasOverlay || overlayOpen) {
        closeOverlays()
        return
      }
      openQuick(day)
    },
    onWeek: goWeek,
    onTask: (id) => {
      controller.navigate({ name: 'task', id })
    },
  }
  const actions = useMemo<CellActions>(() => ({
    onDateKey: (...args) => latest.current?.onDateKey(...args),
    onList: (...args) => latest.current?.onList(...args),
    onBlock: (...args) => latest.current?.onBlock(...args),
    onGhost: (...args) => latest.current?.onGhost(...args),
    onBlank: (...args) => latest.current?.onBlank(...args),
    onWeek: (...args) => latest.current?.onWeek(...args),
    onTask: (...args) => latest.current?.onTask(...args),
  }), [])

  return (
    <section className="db-month" aria-label={t('calendar.monthView')}>
      <PageHead
        back={back}
        title={monthTitle(locale, anchor)}
        sub={empty ? t(month < today.slice(0, 7) ? 'month.emptySubPast' : 'month.emptySub') : undefined}
        titleGroup="db-week-title"
        actions={(
          <CalendarHeadActions
            view="month"
            prevLabel={t('calendar.prevMonth')}
            nextLabel={t('calendar.nextMonth')}
            todayTip={t('month.todayTip')}
            onPrev={() => {
              controller.navigate({ name: 'month', date: addMonths(anchor, -1) }, { keepBack: true })
            }}
            onNext={() => {
              controller.navigate({ name: 'month', date: addMonths(anchor, 1) }, { keepBack: true })
            }}
            onToday={() => {
              controller.navigate({ name: 'month' }, { keepBack: true })
            }}
            onSwitch={(view) => {
              controller.navigate(view === 'three' ? enterThreeDays(anchor, today, weekStart) : { name: 'week', date: anchor }, { keepBack: true })
            }}
            onSchedule={schedule}
          />
        )}
      />
      <div className="db-month-body">
        {loadError === null
          ? null
          : (
            <div className="db-inline-error db-week-error" role="alert">
              <Icon name="warning" />
              <span>{t('common.loadFailed', { reason: describeError(locale, loadError) })}</span>
              <Button size="sm" label={t('week.retry')} onClick={calendar.reload} />
            </div>
          )}
        <div
          className="db-month-grid"
          role="grid"
          aria-label={monthTitle(locale, anchor)}
          aria-busy={loading}
          ref={gridRef}
          onPointerDownCapture={() => {
            downState.current = { overlay: overlayOpen, day: listDay, block: detailOpen }
          }}
        >
          <div className="db-month-row db-month-wd" role="row">
            {headers.map(day => (
              <div key={day} role="columnheader" className="db-month-wdcell" {...(weekdayOf(day) === 0 || weekdayOf(day) === 6 ? { 'data-weekend': '' } : {})}>
                {weekdayName(locale, weekdayOf(day))}
              </div>
            ))}
          </div>
          {Array.from({ length: 6 }, (_, row) => (
            <div key={row} className="db-month-row" role="row">
              {cells.slice(row * 7, row * 7 + 7).map((cell, column) => (
                <MonthDay
                  key={cell.day}
                  cell={cell}
                  index={row * 7 + column}
                  today={today}
                  lines={lines}
                  compact={narrow}
                  loading={loading}
                  tabStop={cell.day === tabDay}
                  selection={pop?.kind === 'quick' && pop.selection.day === cell.day ? pop.selection : null}
                  listOpen={listDay === cell.day}
                  detailOpen={detailOpen}
                  marks={marksOf(open.marks, cell.all)}
                  actions={actions}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      {pop?.kind === 'quick'
        ? (
          <QuickNew
            key={quickDay}
            selection={pop.selection}
            blocks={calendar.data?.blocks ?? []}
            anchorRect={anchorOf('.db-month-sel')}
            timeEditable
            onSelectionChange={(selection) => {
              setPop(current => (current?.kind === 'quick' ? { kind: 'quick', selection } : current))
            }}
            onClose={() => {
              setPop(null)
            }}
            onMore={handleMore}
          />
        )
        : null}
      {pop?.kind === 'day' && listCell !== null
        ? (
          <DayListPopover
            cell={listCell}
            today={today}
            focusId={pop.focus}
            onClose={() => {
              setPop(null)
            }}
            onBlock={(id) => {
              setPop({ kind: 'dayBlock', day: pop.day, id })
            }}
            onGhost={(ghost) => {
              setPop(null)
              pick(ghost)
            }}
            onTask={(id) => {
              setPop(null)
              controller.navigate({ name: 'task', id })
            }}
            onSchedule={() => {
              setPop(null)
              openQuick(pop.day)
            }}
            onWeek={() => {
              goWeek(pop.day)
            }}
          />
        )
        : null}
      {pop?.kind === 'dayBlock'
        ? (
          <BlockDetailPopover
            key={pop.id}
            id={pop.id}
            anchorRect={anchorOf(`[data-month-cell="${pop.day}"]`)}
            back={{
              label: t('blockDetail.backLabel', { date: dayLabel(locale, pop.day, today) }),
              tip: t('blockDetail.backTip', { date: dayLabel(locale, pop.day, today) }),
              onBack: () => {
                setPop({ kind: 'day', day: pop.day, focus: pop.id })
              },
            }}
            onClose={() => {
              setPop(null)
            }}
          />
        )
        : null}
    </section>
  )
}

interface CellActions {
  onDateKey: (event: KeyboardEvent<HTMLButtonElement>, day: LocalDate) => void
  onList: (day: LocalDate, from: HTMLElement) => void
  onBlock: (id: Id) => void
  onGhost: (ghost: Ghost) => void
  onBlank: (day: LocalDate) => void
  onWeek: (day: LocalDate) => void
  onTask: (id: Id) => void
}

/** 内容没变的格子沿用上一次的：改一条预览，只有它落在的那一格重画。 */
function useSteadyCells(next: readonly MonthCell[]): readonly MonthCell[] {
  const kept = useRef(next)
  return useMemo(() => {
    const before = new Map(kept.current.map(cell => [cell.day, cell]))
    kept.current = next.map((cell) => {
      const old = before.get(cell.day)
      if (old === undefined || old.inMonth !== cell.inMonth || old.hidden !== cell.hidden) return cell
      return sameList(old.all, cell.all) && sameList(old.dues, cell.dues) ? old : cell
    })
    return kept.current
  }, [next])
}

interface MonthDayProps {
  cell: MonthCell
  index: number
  today: LocalDate
  lines: number
  compact: boolean
  loading: boolean
  tabStop: boolean
  selection: QuickSelection | null
  listOpen: boolean
  detailOpen: Id | null
  /** 等着挪走、归档的，在原处变淡。 */
  marks: Marks
  actions: CellActions
}

type CellItem =
  | { segment: DaySegment; selection?: undefined; startMin: number }
  | { selection: QuickSelection; segment?: undefined; startMin: number }

const MonthDay = memo(function MonthDay({
  cell, index, today, lines, compact, loading, tabStop, selection, listOpen, detailOpen, marks, actions,
}: MonthDayProps): ReactElement {
  const { onDateKey, onList, onBlock, onGhost, onBlank, onWeek, onTask } = actions
  const t = useT()
  const talkT = useTalkT()
  const locale = useLocale()
  const { day } = cell
  const dues = loading ? [] : cell.dues
  const items: CellItem[] = loading ? [] : cell.all.map(segment => ({ segment, startMin: segment.startMin }))
  if (selection !== null) {
    const at = items.findIndex(item => item.startMin > selection.startMin)
    items.splice(at < 0 ? items.length : at, 0, { selection, startMin: selection.startMin })
  }
  // 放不下时最后一行是「还有 N 项」，永远在格子里看得见；新建的虚线占位总在可见行里。
  let visible = items
  let hidden = 0
  if (items.length > lines) {
    // 放不下时正在商量的先露出来，留下的仍按时间排
    const mine = items.filter(item => item.segment !== undefined && ghostOf(item.segment.item)?.open === true)
    const first = new Set([...mine, ...items.filter(item => !mine.includes(item))].slice(0, Math.max(0, lines - 1)))
    visible = items.filter(item => first.has(item))
    const placeholder = items.find(item => item.selection !== undefined)
    if (placeholder !== undefined && !visible.includes(placeholder)) {
      visible = [...items.filter(item => item.selection === undefined).slice(0, Math.max(0, lines - 2)), placeholder]
    }
    hidden = items.length - visible.length
  }
  const number = Number(day.slice(8))
  const monthNumber = Number(day.slice(5, 7))
  const dateText = number === 1
    ? t('month.firstDay', { m: locale === 'en' ? MONTHS_EN[monthNumber - 1] ?? '' : monthNumber })
    : String(number)
  const weekday = weekdayOf(day)
  const skeletons = [1, 0, 2, 0, 1, 1, 0, 0, 1, 0, 0, 2][index % 12] ?? 0

  return (
    <div
      role="gridcell"
      className={`db-month-cell${day === today ? ' db-today' : ''}`}
      data-month-cell={day}
      data-day={day}
      {...(cell.inMonth ? {} : { 'data-outside': '' })}
      {...(weekday === 0 || weekday === 6 ? { 'data-weekend': '' } : {})}
      aria-current={day === today ? 'date' : undefined}
      onClick={(event) => {
        // 双击的第二下（detail ≥ 2）不再开关浮层，交给 onDoubleClick 跳周；条目、日期这些按钮自己处理点击。
        if (event.detail >= 2 || (event.target as Element).closest('button') !== null) return
        onBlank(day)
      }}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest('button') !== null) return
        onWeek(day)
      }}
    >
      <div className="db-month-cell-head">
        <button
          type="button"
          className="db-month-date"
          data-day={day}
          data-fk={`monthDay:${day}`}
          tabIndex={tabStop ? 0 : -1}
          aria-label={talkT('talk.grid.openDayAria', { date: dayLabel(locale, day, today) })}
          title={talkT('talk.grid.openDay')}
          onKeyDown={(event) => {
            onDateKey(event, day)
          }}
          onClick={() => {
            openDay(day)
          }}
        >
          <span className="db-month-date-num">{dateText}</span>
        </button>
        <DueChip day={day} dues={dues} today={today} compact={compact} listOpen={listOpen} onList={onList} onTask={onTask} />
      </div>
      <div className="db-month-items">
        {loading
          ? Array.from({ length: skeletons }, (_, k) => <div key={k} className="db-skeleton db-month-skel" style={{ width: `${k === 0 ? 78 : 56}%` }} />)
          : visible.map((item) => {
            if (item.selection !== undefined) {
              return (
                <div key="selection" className="db-week-selection db-month-sel" aria-hidden="true">
                  {`${minuteLabel(item.selection.startMin)}–${minuteLabel(item.selection.endMin)}`}
                </div>
              )
            }
            const { segment } = item
            const block = segment.item.block
            // 日常块挂了项目就用项目色（同任务块），没挂项目才用绿色斜纹（V0.1.5）
            const stripes = block.kind === 'routine' && segment.item.projectColor === null
            const done = segment.item.taskStatus === 'done'
            const ghost = ghostOf(segment.item)
            if (ghost !== null) {
              return (
                <button
                  key={segment.key}
                  type="button"
                  className={`db-month-item db-ag-month-ghost ${stripes ? 'db-ag-ghost-routine' : colorClass(segment.item.projectColor)}`}
                  data-ghost={ghost.id}
                  tabIndex={-1}
                  aria-label={segmentLabel(t, talkT, segment)}
                  title={`${segmentLabel(t, talkT, segment)}\n${talkT('talk.grid.openTip')}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    onGhost(ghost)
                  }}
                >
                  <span className="db-month-item-title">{ghost.open ? <b className="db-tk-num">{ghost.item.n}</b> : null}{blockTitle(segment)}</span>
                  <span className="db-month-item-time">{minuteLabel(segment.startMin)}</span>
                </button>
              )
            }
            const label = done ? `${segmentLabel(t, talkT, segment)} · ${taskStatusName(locale, 'done')}` : segmentLabel(t, talkT, segment)
            return (
              <button
                key={segment.key}
                type="button"
                className={`db-month-item ${stripes ? 'db-month-routine' : colorClass(segment.item.projectColor)}${segment.item.archived ? ' db-month-archived' : ''}`}
                data-block={block.id}
                data-fk={`block:${block.id}`}
                tabIndex={-1}
                {...(block.source === 'ai' ? { 'data-ai': '' } : {})}
                {...(done ? { 'data-done': '' } : {})}
                {...(listed(marks.leaving, segment.item) ? { 'data-leaving': '' } : {})}
                aria-expanded={detailOpen === block.id}
                aria-label={label}
                title={label}
                onClick={(event) => {
                  event.stopPropagation()
                  onBlock(block.id)
                }}
              >
                <span className="db-month-item-title">{blockTitle(segment)}</span>
                {block.source === 'ai' ? <Sparkle className="db-month-item-ai" /> : null}
                <span className="db-month-item-time">{minuteLabel(segment.startMin)}</span>
              </button>
            )
          })}
        {!loading && hidden > 0
          ? (
            <button
              type="button"
              className="db-month-more"
              data-fk={`monthMore:${day}`}
              tabIndex={-1}
              aria-haspopup="dialog"
              aria-expanded={listOpen}
              aria-label={t('month.moreAria', { date: day, count: hidden })}
              onClick={(event) => {
                event.stopPropagation()
                onList(day, event.currentTarget)
              }}
            >
              {t('calendar.more', { count: hidden })}
            </button>
          )
          : null}
      </div>
    </div>
  )
})

/**
 * 截止小牌：一项写标题（项目色圆点 + 标题），几项写「N 项截止」，紧凑档只留旗标和条数。
 * 常规档一项时点了直接打开任务；几项、紧凑档（只剩「⚑ 1」，点之前不知道是哪一项）都开当日列表。
 */
function DueChip({ day, dues, today, compact, listOpen, onList, onTask }: {
  day: LocalDate
  dues: readonly DueMarker[]
  today: LocalDate
  compact: boolean
  listOpen: boolean
  onList: (day: LocalDate, from: HTMLElement) => void
  onTask: (id: Id) => void
}): ReactElement | null {
  const t = useT()
  const locale = useLocale()
  const first = dues[0]
  if (first === undefined) return null
  const tone = groupTone(dues, today)
  const one = dues.length === 1
  const direct = one && !compact
  const label = dueAria(t, locale, dues, today)
  return (
    <button
      type="button"
      className={`db-due db-month-due ${colorClass(first.projectColor)}`}
      {...(tone === null || tone === 'done' ? {} : { 'data-tone': tone })}
      {...(tone === 'done' ? { 'data-done': '' } : {})}
      data-fk={`monthDue:${day}`}
      tabIndex={-1}
      {...(direct ? {} : { 'aria-haspopup': 'dialog' as const, 'aria-expanded': listOpen })}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation()
        if (direct) onTask(first.taskId)
        else onList(day, event.currentTarget)
      }}
    >
      <Icon name={tone === 'done' ? 'check' : 'flag'} />
      {one ? <span className="db-dot" aria-hidden="true" /> : null}
      <span className="db-month-due-title db-truncate">{one ? first.title : t('month.due.count', { count: dues.length })}</span>
      <span className="db-month-due-total">{dues.length}</span>
    </button>
  )
}

/** 当日列表（锚定浮层，贴着那一格）：头一行、可以滚动的中段（截止 / 计划）、底部两个按钮。 */
function DayListPopover({ cell, today, focusId, onClose, onBlock, onGhost, onTask, onSchedule, onWeek }: {
  cell: MonthCell
  today: LocalDate
  focusId: Id | null
  onClose: () => void
  onBlock: (id: Id) => void
  onGhost: (ghost: Ghost) => void
  onTask: (id: Id) => void
  onSchedule: () => void
  onWeek: () => void
}): ReactElement {
  const t = useT()
  const talkT = useTalkT()
  const locale = useLocale()
  const { day, dues, all } = cell
  const relative = relativeDay(locale, day, today)
  const count = [
    all.length > 0 ? t(pluralUiKey(locale, 'month.list.plans', all.length), { count: all.length }) : '',
    dues.length > 0 ? t('month.list.dues', { count: dues.length }) : '',
  ].filter(part => part !== '').join(' · ')
  const empty = dues.length === 0 && all.length === 0
  const firstPlan = all.findIndex(segment => segment.item.block.id === focusId)
  // 打开时焦点在第一项；从块详情回来时在刚才那一行。
  const autofocus = (kind: 'due' | 'plan', index: number): { 'data-autofocus'?: '' } => (
    (firstPlan === -1 ? (dues.length > 0 ? kind === 'due' && index === 0 : kind === 'plan' && index === 0) : kind === 'plan' && index === firstPlan)
      ? { 'data-autofocus': '' }
      : {}
  )
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.db-menu-item')]
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))
    rows[next]?.focus()
  }
  return (
    <Popover
      open
      onClose={onClose}
      anchorRect={anchorOf(`[data-month-cell="${day}"]`)}
      floating="right"
      label={t('calendar.dayList.title', { date: day })}
      className="db-more-pop db-month-list"
    >
      <div className="db-month-list-head">
        <span className="db-month-list-date">{dayLabel(locale, day, today)}</span>
        {relative === null ? null : <span className="db-month-list-rel">{relative}</span>}
        {count === '' ? null : <span className="db-month-list-count">{count}</span>}
      </div>
      {empty
        ? <div className="db-month-list-empty">{t('calendar.dayList.empty')}</div>
        : (
          <div className="db-month-list-body" data-keep-scroll="monthList" onKeyDown={onKeyDown}>
            {dues.length === 0 ? null : <div className="db-menu-label">{t('month.list.due')}</div>}
            {dues.map((due, index) => {
              const tone = dueTone(due, today)
              const state = dueState(t, locale, due, today)
              return (
                <button
                  key={due.taskId}
                  type="button"
                  className={`db-menu-item db-month-list-due ${colorClass(due.projectColor)}`}
                  {...(tone === null ? {} : { 'data-tone': tone })}
                  tabIndex={-1}
                  aria-label={dueLabel(t, locale, due, today)}
                  {...autofocus('due', index)}
                  onClick={() => {
                    onTask(due.taskId)
                  }}
                >
                  <Icon name={tone === 'done' ? 'check' : 'flag'} />
                  <span className="db-dot" aria-hidden="true" />
                  <span className="db-month-list-text">{due.title}</span>
                  {state === '' ? null : <span className="db-menu-hint db-truncate">{state}</span>}
                </button>
              )
            })}
            {all.length === 0 ? null : <div className="db-menu-label">{t('month.list.plan')}</div>}
            {all.map((segment, index) => {
              const { block } = segment.item
              const stripes = block.kind === 'routine' && segment.item.projectColor === null
              const title = blockTitle(segment)
              const ghost = ghostOf(segment.item)
              const extra = markersOf(t, talkT, segment).filter(marker => marker !== t('calendar.aiMarker'))
              return (
                <button
                  key={segment.key}
                  type="button"
                  className={`db-menu-item db-more-item ${stripes ? '' : colorClass(segment.item.projectColor)}`}
                  tabIndex={-1}
                  aria-haspopup="dialog"
                  aria-label={segmentLabel(t, talkT, segment)}
                  {...autofocus('plan', index)}
                  onClick={() => {
                    if (ghost === null) onBlock(block.id)
                    else onGhost(ghost)
                  }}
                >
                  {ghost === null ? <Glyph kind="plan" routine={stripes} /> : <span className="db-ag-ghost-mark" />}
                  <span className="db-more-text">
                    <span className="db-truncate" title={title}>{title}</span>
                    <span className="db-more-time">
                      {[segmentRange(segment), ...extra].join(' · ')}
                      {block.source === 'ai'
                        ? <span className="db-month-list-ai" title={t('task.aiSource')}><Sparkle />{t('month.list.ai')}</span>
                        : null}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      <div className="db-month-list-foot">
        <Button variant="quiet" size="sm" icon="plus" label={t('calendar.newBlock')} {...(empty ? { 'data-autofocus': '' } : {})} onClick={onSchedule} />
        <Button size="sm" label={t('calendar.dayList.openWeek')} onClick={onWeek} />
      </div>
    </Popover>
  )
}
