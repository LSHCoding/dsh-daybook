// 周视图（需求 C-01、C-04、5.3，design-spec 9.5）：7 列 × 24 小时，每小时 48 像素，打开时滚到当前时间前一小时；
// 今天高亮，当前时间线每分钟更新；顶部一行是当天截止的任务（⚑）。重叠的块并排等分宽度；忙碌块用斜线底纹 +
// 「忙碌」文字；AI 建议创建的块、过期任务的块、已归档任务的块、换时区后跨日的块都有文字标记（不只靠颜色）。
// 点空白时段（按 30 分钟取整）打开创建表单，右侧待办列表先选中任务时用它预填。

import { useEffect, useLayoutEffect, useMemo, useRef, type MouseEvent, type ReactElement } from 'react'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, localDateMinutesToEpoch, localDateOf, localParts, weekdayOf } from '../../../../shared/time.ts'
import type { DueMarker, LocalDate } from '../../../../shared/types.ts'
import { DAY_MINUTES, HOUR_PX, groupDues, layoutDay, rangeOfDays, slotMinute, splitByDay, weekDays, type PlacedSegment } from '../../calendar.ts'
import { colorClass, dueText, shortDate, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Icon } from '../../ui/icons.tsx'
import { nextWholeHour, type BlockFormInitial } from '../block-form-model.ts'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** 打开时少滚这么多像素：整点标签向上偏移了半行，正好滚到整点时第一个标签会被切掉一半。 */
const LABEL_ROOM_PX = 8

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
  const todos = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const segments = useMemo(() => splitByDay(calendar.data?.blocks ?? [], days, tz), [calendar.data, days, tz])
  const dues = useMemo(() => groupDues(calendar.data?.dueTasks ?? []), [calendar.data])
  const scrollRef = useRef<HTMLDivElement>(null)
  const selectedItem = (todos.data ?? []).find(item => item.task.id === selected) ?? null

  useEffect(() => {
    // 选中的任务离开了待办列表（在别处完成、归档）：取消选中，免得点时段时还用它预填表单。
    // 只在读到新的列表时核对（依赖是列表本身）：刚新建并选中的任务要等列表重新读回来，旧列表里没有它不算离开。
    const items = todos.data
    if (items === null || selected === null || items.some(item => item.task.id === selected)) return
    controller.selectTodo(null)
  }, [todos.data])

  useLayoutEffect(() => {
    // 打开时滚到当前时间前一小时（9.5），留出整点标签的半行。
    const element = scrollRef.current
    if (element === null) return
    element.scrollTop = Math.max(0, (localParts(controller.now(), tz).hour - 1) * HOUR_PX - LABEL_ROOM_PX)
    // 只在打开页面时滚动一次。
  }, [])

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

  const onSlotClick = (day: LocalDate) => (event: MouseEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    const rect = event.currentTarget.getBoundingClientRect()
    openForm(day, slotMinute(event.clientY - rect.top))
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
        {calendar.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, calendar.error) })}</p>}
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
          <div className="db-week-scroll" ref={scrollRef}>
            <div className="db-week-body" style={{ height: 24 * HOUR_PX }}>
              <div className="db-week-gutter db-hours">
                {HOURS.map(hour => (
                  <span key={hour} className="db-hour-label" style={{ top: hour * HOUR_PX }}>{`${String(hour).padStart(2, '0')}:00`}</span>
                ))}
              </div>
              {days.map(day => (
                <div
                  key={day}
                  className={`db-week-col${day === today ? ' db-today' : ''}`}
                  data-day={day}
                  onClick={onSlotClick(day)}
                >
                  {layoutDay(segments.get(day) ?? []).map(seg => <BlockChip key={seg.key} seg={seg} />)}
                  {day === today
                    ? <div className="db-now-line" role="img" aria-label={t('calendar.nowLine')} style={{ top: (nowMinute / 60) * HOUR_PX }} />
                    : null}
                </div>
              ))}
            </div>
          </div>
        </div>
        <p className="db-hint">{selectedItem === null ? t('calendar.hint') : t('calendar.selectedHint', { task: selectedItem.task.title })}</p>
      </section>
      <TodoPanel />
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

/** 日历上的一个块（周视图）。 */
export function BlockChip({ seg }: { seg: PlacedSegment }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const { item } = seg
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
  if (seg.crossDay) markers.push(t('calendar.crossDay'))
  const range = timeRange(block.startAt, block.endAt, tz)
  const height = Math.max(18, ((seg.endMin - seg.startMin) / 60) * HOUR_PX - 2)
  // 重叠并排时块很窄，文字会被裁掉：完整的时间、标题和标记放进悬停提示和读屏标签。
  const label = [range, title, ...markers].join(' · ')
  return (
    <button
      type="button"
      className={`db-block db-block-${block.kind} ${colorClass(item.projectColor)}${item.overdue ? ' db-block-overdue' : ''}${item.archived ? ' db-block-archived' : ''}`}
      data-block={block.id}
      style={{
        top: (seg.startMin / 60) * HOUR_PX,
        height,
        left: `calc(${(seg.col / seg.cols) * 100}% + 2px)`,
        width: `calc(${100 / seg.cols}% - 4px)`,
      }}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation()
        controller.openBlockDetail(block.id)
      }}
    >
      <span className="db-block-title">{title}</span>
      <span className="db-block-time">{range}</span>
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
