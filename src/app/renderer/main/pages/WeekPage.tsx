// 周视图、3 天视图（V0.1.2 spec 5.1）：页头、时间格、待办栏。时间格自己的事（拖选、拖动、浮层、虚线块）都在 agent/grid/DayGrid.tsx，
// 「今天」页也用那一份（V0.1.9 拆出去的）。待办栏在 WeekTodoPanel，窄窗口里是盖在格子上的抽屉。

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { addDays } from '../../../../shared/time.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { DayGrid, type DayGridHandle } from '../../agent/grid/DayGrid.tsx'
import { useTodoItems } from '../../agent/grid/todos.ts'
import { enterThreeDays, isoWeek, threeDayPage, threeDays, weekDays } from '../../calendar.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { PageHead } from '../../ui/PageHead.tsx'
import { useBack, useController, useMain, useToday } from '../hooks.ts'
import { CalendarHeadActions, useNarrowWindow } from './CalendarHeadActions.tsx'
import { WeekTodoPanel } from './WeekTodoPanel.tsx'

/** span 为 3 时是 3 天视图：date（不给是今天）起连续三天，翻页、今天、「安排时间」都留在 3 天视图里。 */
export function WeekPage({ date, span }: { date?: LocalDate | undefined; span?: 3 | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const selected = useMain(state => state.selectedTodo)
  const todoOpen = useMain(state => state.todoOpen)
  const narrow = useNarrowWindow()
  const todos = useTodoItems()
  const grid = useRef<DayGridHandle>(null)
  // 快速新建开着时过了午夜，等它关掉再换天：不带日期的 3 天视图会往后挪一天，浮层和打了一半的标题就没了。
  const [busy, setBusy] = useState(false)
  const currentDay = useToday()
  const shownDay = useRef(currentDay)
  if (!busy) shownDay.current = currentDay
  const today = shownDay.current
  const anchor = date ?? today
  const days = useMemo(() => (span === 3 ? threeDays(anchor) : weekDays(anchor, weekStart)), [span, anchor, weekStart])
  const drawer = narrow && todoOpen
  const week = isoWeek((span === 3 ? days[0] : days[3]) ?? anchor)
  const go = (to: LocalDate): void => {
    controller.navigate(span === 3 ? threeDayPage(to, today) : { name: 'week', date: to }, { keepBack: true })
  }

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

  return (
    <section className="db-week" aria-label={t(span === 3 ? 'calendar.threeDayView' : 'calendar.weekView')}>
      <PageHead
        back={back}
        title={weekTitle(t, locale, days[0] ?? anchor, days.at(-1) ?? anchor)}
        sub={t('week.sub', { year: week.year, week: week.week })}
        titleGroup="db-week-title"
        actions={(
          <CalendarHeadActions
            view={span === 3 ? 'three' : 'week'}
            prevLabel={t(span === 3 ? 'calendar.prevDays' : 'calendar.prevWeek')}
            nextLabel={t(span === 3 ? 'calendar.nextDays' : 'calendar.nextWeek')}
            onPrev={() => {
              go(addDays(anchor, span === 3 ? -3 : -7))
            }}
            onNext={() => {
              go(addDays(anchor, span === 3 ? 3 : 7))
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
            onSchedule={() => {
              grid.current?.schedule()
            }}
            todo={{
              open: todoOpen,
              count: todos.items.length,
              onToggle: () => {
                controller.toggleTodo()
              },
            }}
          />
        )}
      />
      <div className="db-week-body">
        <DayGrid days={days} handle={grid} inert={drawer} tasks={todos.items} onShowDay={go} onBusy={setBusy} />
        {todoOpen
          ? <WeekTodoPanel {...todos} selected={selected} today={today} narrow={narrow} onClose={closeTodo} />
          : null}
      </div>
    </section>
  )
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
