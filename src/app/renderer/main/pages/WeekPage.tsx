// 周视图按小时显示计划和实际专注。有专注重叠的计划全程占左侧，重叠时专注在右侧。凌晨时段可以展开。
// 点击空白时段安排时间，拖选空白时段以 15 分钟为单位新建任务并安排计划。

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactElement } from 'react'
import { sessionName, weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, localDateMinutesToEpoch, localDateOf, localParts, weekdayOf } from '../../../../shared/time.ts'
import type { DueMarker, Id, LocalDate } from '../../../../shared/types.ts'
import {
  DAY_MINUTES, EARLY_HOURS_END, HOUR_PX, groupDues, layoutWeekDay, minuteLabel, rangeOfDays, slotMinute, slotSelection,
  splitByDay, splitFocusByDay, weekDays, type WeekSlice,
} from '../../calendar.ts'
import { colorClass, dueText, shortDate, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { nextWholeHour, type BlockFormInitial } from '../block-form-model.ts'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { SessionDetailPanel } from '../task/FocusSessions.tsx'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** 打开时少滚这么多像素：整点标签向上偏移了半行，正好滚到整点时第一个标签会被切掉一半。 */
const LABEL_ROOM_PX = 8
const DRAG_THRESHOLD_PX = 4
const CHIP_TIME_LABEL_HEIGHT = 25

export function WeekPage({ date }: { date?: LocalDate | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const selected = useMain(state => state.selectedTodo)
  // now 只给当前时间线用（每分钟一次）；今天读总控里的 state.today。
  const now = useNow(60_000)
  const today = useToday()
  const anchor = date ?? today
  const days = useMemo(() => weekDays(anchor, weekStart), [anchor, weekStart])
  const range = useMemo(() => rangeOfDays(days, tz), [days, tz])
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const focus = useQuery('sessions.range', range, ['sessions', 'tasks', 'projects'])
  const todos = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const segments = useMemo(() => splitByDay(calendar.data?.blocks ?? [], days, tz), [calendar.data, days, tz])
  const actuals = useMemo(() => splitFocusByDay(focus.data ?? [], days, tz, now), [focus.data, days, tz, now])
  const dues = useMemo(() => groupDues(calendar.data?.dueTasks ?? []), [calendar.data])
  const scrollRef = useRef<HTMLDivElement>(null)
  const savedScroll = useRef<number | null>(null)
  const [earlyExpanded, setEarlyExpanded] = useState(false)
  const [sessionDetail, setSessionDetail] = useState<Id | null>(null)
  const hoursId = useId()
  const visibleStart = earlyExpanded ? 0 : EARLY_HOURS_END
  const loadError = calendar.error ?? focus.error
  const selectedItem = (todos.data ?? []).find(item => item.task.id === selected) ?? null
  const hiddenCount = useMemo(() => days.reduce((count, day) => count
    + (segments.get(day) ?? []).filter(segment => segment.startMin < EARLY_HOURS_END).length
    + (actuals.get(day) ?? []).filter(segment => segment.startMin < EARLY_HOURS_END).length, 0), [days, segments, actuals])
  const slices = useMemo(() => days.map(day => layoutWeekDay(segments.get(day) ?? [], actuals.get(day) ?? [], visibleStart)), [
    days, segments, actuals, visibleStart,
  ])

  useEffect(() => {
    // 选中的任务离开了待办列表（在别处完成、归档）：取消选中，免得点时段时还用它预填表单。
    // 只在读到新的列表时核对（依赖是列表本身）：刚新建并选中的任务要等列表重新读回来，旧列表里没有它不算离开。
    const items = todos.data
    if (items === null || selected === null || items.some(item => item.task.id === selected)) return
    controller.selectTodo(null)
  }, [todos.data])

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element === null) return
    if (earlyExpanded) {
      element.scrollTop = 0
      return
    }
    // 打开时滚到当前时间前一小时。收起凌晨后回到展开前的滚动位置。
    const hour = localParts(controller.now(), tz).hour
    element.scrollTop = savedScroll.current ?? Math.max(0, (hour - 1 - visibleStart / 60) * HOUR_PX - LABEL_ROOM_PX)
  }, [earlyExpanded, visibleStart])

  const first = days[0] ?? anchor
  const last = days.at(-1) ?? anchor
  const nowMinute = (() => {
    const parts = localParts(now, tz)
    return parts.hour * 60 + parts.minute
  })()

  const openForm = (day: LocalDate, minute: number): void => {
    const initial: BlockFormInitial = {
      kind: 'task',
      // 只用还在待办列表里的选中项：任务刚在别处完成或归档时，selectedTodo 可能还没来得及清掉。
      taskId: selectedItem?.task.id ?? null,
      title: '',
      date: day,
      startMin: minute,
      endMin: Math.min(DAY_MINUTES, minute + 60),
      note: '',
    }
    controller.openBlockForm(initial, null, selectedItem?.task.title ?? null)
  }
  const closeSessionDetail = (): void => {
    setSessionDetail(null)
  }

  return (
    <div className="db-page db-page-split">
      <section className="db-page-main db-week" aria-label={t('calendar.weekView')}>
        <div className="db-toolbar">
          <button
            type="button"
            className="db-icon-button"
            aria-label={t('calendar.prevWeek')}
            title={`${t('calendar.prevWeek')} ${formatShortcut(MAIN_SHORTCUTS.prev, platform)}`}
            onClick={() => {
              controller.navigate({ name: 'week', date: addDays(anchor, -7) })
            }}
          >
            <Icon name="left" />
          </button>
          <h1 className="db-toolbar-title">{t('calendar.weekTitle', { from: first, to: first.slice(0, 4) === last.slice(0, 4) ? shortDate(last) : last })}</h1>
          <button
            type="button"
            className="db-icon-button"
            aria-label={t('calendar.nextWeek')}
            title={`${t('calendar.nextWeek')} ${formatShortcut(MAIN_SHORTCUTS.next, platform)}`}
            onClick={() => {
              controller.navigate({ name: 'week', date: addDays(anchor, 7) })
            }}
          >
            <Icon name="right" />
          </button>
          <button
            type="button"
            className="db-button"
            title={formatShortcut(MAIN_SHORTCUTS.today, platform)}
            onClick={() => {
              controller.navigate({ name: 'week' })
            }}
          >
            {t('calendar.today')}
          </button>
          <span className="db-spacer" />
          <div className="db-view-switch" role="group">
            <button type="button" className="db-button" aria-pressed="true">{t('calendar.weekView')}</button>
            <button
              type="button"
              className="db-button"
              aria-pressed="false"
              onClick={() => {
                controller.navigate({ name: 'month', date: anchor })
              }}
            >
              {t('calendar.monthView')}
            </button>
          </div>
          <button
            type="button"
            className="db-button db-button-primary"
            onClick={() => {
              // 点击时才取当前时间（now 只给时间线用，每分钟刷新）。
              const next = nextWholeHour(controller.now(), tz)
              if (days.includes(today)) {
                openForm(next.date, next.startMin)
                return
              }
              // 这一周没有今天：放在这一周第一天的同一时刻。这个时刻可能落在那天夏令时的空档里（哈瓦那的午夜、纽约的 02:00），
              // 保存时会被往后推，可能和结束推到同一刻，表单一打开就是「结束时间必须晚于开始时间」，所以取切换后实际的日期和时刻。
              const startAt = localDateMinutesToEpoch(first, next.startMin, tz)
              const { hour, minute } = localParts(startAt, tz)
              openForm(localDateOf(startAt, tz), hour * 60 + minute)
            }}
          >
            <Icon name="plus" />
            {t('calendar.newBlock')}
          </button>
        </div>
        {loadError === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, loadError) })}</p>}
        <div className="db-week-grid">
          <div className="db-week-head">
            <div className="db-week-gutter" />
            {days.map(day => (
              <div key={day} className={`db-week-day${day === today ? ' db-today' : ''}`} aria-current={day === today ? 'date' : undefined}>
                <span>{weekdayName(locale, weekdayOf(day))}</span>
                <span className="db-week-date">{Number(day.slice(8))}</span>
              </div>
            ))}
          </div>
          <div className="db-week-head db-week-dues">
            <div className="db-week-gutter">{t('calendar.dueRow')}</div>
            {days.map(day => (
              <DueCell key={day} dues={dues.get(day) ?? []} />
            ))}
          </div>
          <div className="db-week-fold">
            <button
              type="button"
              className="db-week-fold-control"
              aria-expanded={earlyExpanded}
              aria-controls={hoursId}
              onClick={() => {
                if (!earlyExpanded) savedScroll.current = scrollRef.current?.scrollTop ?? 0
                setEarlyExpanded(!earlyExpanded)
              }}
            >
              <Icon name={earlyExpanded ? 'chevron-down' : 'chevron-right'} />
              {t(earlyExpanded ? 'calendar.hideEarlyHours' : 'calendar.showEarlyHours')}
              {!earlyExpanded && hiddenCount > 0 ? <span className="db-week-fold-count">{t('calendar.earlyHidden', { count: hiddenCount })}</span> : null}
            </button>
          </div>
          <div id={hoursId} className="db-week-scroll" ref={scrollRef}>
            <div className="db-week-body" style={{ height: hourOffset(DAY_MINUTES, visibleStart) }}>
              <div className="db-week-gutter db-hours">
                {HOURS.slice(visibleStart / 60).map(hour => (
                  <span key={hour} className="db-hour-label" style={{ top: hourOffset(hour * 60, visibleStart) }}>{minuteLabel(hour * 60)}</span>
                ))}
              </div>
              {days.map((day, index) => (
                <WeekDayColumn
                  key={`${day}:${visibleStart}`}
                  day={day}
                  visibleStart={visibleStart}
                  slices={slices[index] ?? []}
                  nowMinute={day === today ? nowMinute : null}
                  onClickSlot={(minute) => {
                    openForm(day, minute)
                  }}
                  onOpenStandalone={setSessionDetail}
                />
              ))}
            </div>
          </div>
        </div>
        <p className="db-hint">{selectedItem === null ? t('calendar.hint') : t('calendar.selectedHint', { task: selectedItem.task.title })}</p>
      </section>
      <TodoPanel />
      {sessionDetail === null ? null : (
        <Modal
          title={sessionName(locale, null, focus.data?.find(item => item.sessionId === sessionDetail)?.focusTitle)}
          onClose={closeSessionDetail}
          closeOnBackdrop
        >
          <SessionDetailPanel id={sessionDetail} now={now} onRemove={closeSessionDetail} />
        </Modal>
      )}
    </div>
  )
}

function hourOffset(minute: number, visibleStart: number): number {
  return ((minute - visibleStart) / 60) * HOUR_PX
}

function WeekDayColumn({ day, visibleStart, slices, nowMinute, onClickSlot, onOpenStandalone }: {
  day: LocalDate
  visibleStart: number
  slices: readonly WeekSlice[]
  nowMinute: number | null
  onClickSlot: (minute: number) => void
  onOpenStandalone: (sessionId: Id) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const gesture = useRef<{ id: number; originY: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [selection, setSelection] = useState<ReturnType<typeof slotSelection> | null>(null)

  const match = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current
    return current?.id === event.pointerId ? current : null
  }
  const pointerY = (event: PointerEvent<HTMLDivElement>): number => event.clientY - event.currentTarget.getBoundingClientRect().top
  const clear = (): void => {
    gesture.current = null
    setSelection(null)
  }
  const cancel = (event: PointerEvent<HTMLDivElement>): void => {
    if (match(event) === null) return
    suppressClick.current = true
    clear()
  }

  return (
    <div
      className={`db-week-col${nowMinute !== null ? ' db-today' : ''}`}
      data-day={day}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse' || event.button !== 0 || event.target !== event.currentTarget) return
        suppressClick.current = false
        gesture.current = { id: event.pointerId, originY: pointerY(event), moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const current = match(event)
        if (current === null) return
        const y = pointerY(event)
        if (!current.moved && Math.abs(y - current.originY) < DRAG_THRESHOLD_PX) return
        current.moved = true
        const next = slotSelection(current.originY, y, visibleStart)
        setSelection(prev => prev?.startMin === next.startMin && prev.endMin === next.endMin ? prev : next)
      }}
      onPointerUp={(event) => {
        const current = match(event)
        if (current === null) return
        const y = pointerY(event)
        clear()
        if (!current.moved && Math.abs(y - current.originY) < DRAG_THRESHOLD_PX) return
        // pointerup 之后浏览器仍可能派发 click，已完成的拖选只打开任务表单。
        suppressClick.current = true
        const selected = slotSelection(current.originY, y, visibleStart)
        controller.openTaskForm({ projectId: null, selectAfterCreate: false, schedule: { date: day, ...selected } })
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        if (suppressClick.current) {
          suppressClick.current = false
          return
        }
        const y = event.clientY - event.currentTarget.getBoundingClientRect().top
        onClickSlot(slotMinute(y + hourOffset(visibleStart, 0)))
      }}
    >
      {slices.map(slice => slice.kind === 'plan'
        ? <BlockChip key={slice.key} slice={slice} visibleStart={visibleStart} />
        : <FocusChip key={slice.key} slice={slice} visibleStart={visibleStart} onOpenStandalone={onOpenStandalone} />)}
      {nowMinute !== null && nowMinute >= visibleStart
        ? <div className="db-now-line" role="img" aria-label={t('calendar.nowLine')} style={{ top: hourOffset(nowMinute, visibleStart) }} />
        : null}
      {selection === null
        ? null
        : (
          <div
            className="db-week-selection"
            aria-hidden="true"
            style={{ top: hourOffset(selection.startMin, visibleStart), height: hourOffset(selection.endMin, selection.startMin) }}
          >
            {`${minuteLabel(selection.startMin)}–${minuteLabel(selection.endMin)}`}
          </div>
        )}
    </div>
  )
}

function DueCell({ dues }: { dues: readonly DueMarker[] }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <ul className="db-week-due-cell">
      {dues.map(due => (
        <li key={due.taskId}>
          <button
            type="button"
            className={`db-due${due.overdue ? ' db-due-overdue' : ''} ${colorClass(due.projectColor)}`}
            title={t('calendar.due', { title: due.title })}
            onClick={() => {
              controller.navigate({ name: 'task', id: due.taskId })
            }}
          >
            <span aria-hidden="true">⚑</span>
            <span className="db-due-title">{due.title}</span>
            {due.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
            {due.status === 'done' ? <span className="db-marker">✓</span> : null}
          </button>
        </li>
      ))}
    </ul>
  )
}

function chipHeight(slice: WeekSlice): number {
  const height = hourOffset(slice.endMin, slice.startMin)
  // 给块之间留出一条缝。很短的切片仍按实际高度画，避免压住相邻时段。
  return height > 2 ? height - 1 : height
}

function chipStyle(slice: WeekSlice, visibleStart: number): CSSProperties {
  return {
    top: hourOffset(slice.startMin, visibleStart),
    height: chipHeight(slice),
    left: `calc(${slice.left}% + 2px)`,
    width: `calc(${slice.width}% - 4px)`,
  }
}

function BlockChip({ slice, visibleStart }: { slice: Extract<WeekSlice, { kind: 'plan' }>; visibleStart: number }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const { item } = slice.segment
  const { block } = item
  const busy = block.kind === 'busy'
  const title = busy ? block.title : item.taskTitle ?? ''
  // 「已过期」和别处一样用提醒样式（文字本身已经说明状态，样式只是辅助）。
  const overdueText = t('calendar.overdue')
  const markers: string[] = []
  if (busy) markers.push(t('calendar.busy'))
  if (block.source === 'ai') markers.push(t('calendar.aiMarker'))
  if (item.overdue) markers.push(overdueText)
  if (item.archived) markers.push(t('calendar.archived'))
  if (slice.segment.crossDay) markers.push(t('calendar.crossDay'))
  const range = timeRange(block.startAt, block.endAt, tz)
  // 重叠并排时块很窄，文字会被裁掉：完整的时间、标题和标记放进悬停提示和读屏标签。
  const label = [range, title, ...markers].join(' · ')
  return (
    <button
      type="button"
      className={`db-block db-week-chip db-block-${block.kind} ${colorClass(item.projectColor)}${item.overdue ? ' db-block-overdue' : ''}${item.archived ? ' db-block-archived' : ''}`}
      data-block={block.id}
      style={chipStyle(slice, visibleStart)}
      aria-label={label}
      title={label}
      tabIndex={slice.primary ? undefined : -1}
      aria-hidden={slice.primary ? undefined : true}
      onClick={(event) => {
        event.stopPropagation()
        controller.openBlockDetail(block.id)
      }}
    >
      <span className="db-block-title">{title}</span>
      {chipHeight(slice) < CHIP_TIME_LABEL_HEIGHT ? null : <span className="db-block-time">{range}</span>}
      {markers.length === 0
        ? null
        : (
          <span className="db-block-markers">
            {markers.map(marker => (
              <span key={marker} className={marker === overdueText ? 'db-marker db-marker-warn' : 'db-marker'}>{marker}</span>
            ))}
          </span>
        )}
    </button>
  )
}

function FocusChip({ slice, visibleStart, onOpenStandalone }: {
  slice: Extract<WeekSlice, { kind: 'focus' }>
  visibleStart: number
  onOpenStandalone: (sessionId: Id) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const { interval, endAt } = slice.segment
  const { taskId, taskTitle, sessionId, focusTitle } = interval
  const range = timeRange(interval.startAt, endAt, tz)
  const name = taskTitle ?? focusTitle ?? null
  const title = name === null ? sessionName(locale, null) : t('calendar.focus')
  const label = name === null ? [range, title].join(' · ') : [range, title, name].join(' · ')
  return (
    <button
      type="button"
      className={`db-block db-week-chip db-block-focus ${colorClass(interval.projectColor)}`}
      data-focus={interval.intervalId}
      style={chipStyle(slice, visibleStart)}
      aria-label={label}
      title={label}
      tabIndex={slice.primary ? undefined : -1}
      aria-hidden={slice.primary ? undefined : true}
      onClick={(event) => {
        event.stopPropagation()
        if (taskId === null) onOpenStandalone(sessionId)
        else controller.navigate({ name: 'task', id: taskId })
      }}
    >
      <span className="db-block-title"><span className="db-focus-prefix">{title}</span>{name}</span>
      {chipHeight(slice) < CHIP_TIME_LABEL_HEIGHT ? null : <span className="db-block-time">{range}</span>}
    </button>
  )
}

/** 右侧待办列表（5.2、C-01）：未完成、未归档的任务；选中一个后点时段即可安排。 */
function TodoPanel(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const selected = useMain(state => state.selectedTodo)
  const today = useToday()
  const todos = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const items = (todos.data ?? []).filter(item => item.task.status !== 'done' && item.task.archivedAt === null && !item.projectArchived)
  return (
    <aside className="db-side" aria-label={t('todo.title')}>
      <div className="db-side-head">
        <h2 className="db-side-title">{t('todo.title')}</h2>
        <button
          type="button"
          className="db-button"
          onClick={() => {
            controller.openTaskForm({ projectId: null, selectAfterCreate: true })
          }}
        >
          <Icon name="plus" />
          {t('todo.new')}
        </button>
      </div>
      {todos.error === null ? null : <p className="db-form-error">{describeError(locale, todos.error)}</p>}
      {items.length === 0 && todos.data !== null ? <p className="db-empty">{t('todo.empty')}</p> : null}
      <ul className="db-todo-list">
        {items.map((item) => {
          const active = selected === item.task.id
          return (
            <li key={item.task.id} className={`db-todo${active ? ' db-todo-selected' : ''}`}>
              <button
                type="button"
                className="db-todo-select"
                aria-pressed={active}
                aria-label={t('todo.select', { task: item.task.title })}
                onClick={() => {
                  controller.selectTodo(active ? null : item.task.id)
                }}
              >
                <span className={`db-dot ${colorClass(item.projectColor)}`} aria-hidden="true" />
                <span className="db-todo-title">{item.task.title}</span>
                {active ? <span className="db-marker">{t('todo.selected')}</span> : null}
                {item.task.dueDate === null
                  ? null
                  : <span className={`db-todo-due${item.overdue ? ' db-warn-text' : ''}`}>{dueText(locale, item.task.dueDate, today, false)}</span>}
              </button>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  controller.navigate({ name: 'task', id: item.task.id })
                }}
              >
                {t('todo.open')}
              </button>
            </li>
          )
        })}
      </ul>
      <p className="db-hint">{t('todo.hint')}</p>
    </aside>
  )
}
