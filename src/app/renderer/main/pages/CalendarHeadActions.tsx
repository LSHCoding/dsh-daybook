// 周视图、月视图和「今天」页页头右侧的一组动作（V0.1.2 spec 5.1、5.8）：「待办 17」（只有周视图）、竖线、‹ 今天 ›、分段「日 / 3 天 / 周 / 月」、主按钮「安排时间」。
// 各视图的右侧控件位置一模一样，所以是同一个组件；月视图不给 todo，待办那一截和竖线不画。
// 每个按钮的快捷键同时写在悬停提示和 aria-keyshortcuts 里。紧凑档（< 1080）加 Windows / Linux 的 titleBarOverlay 时页头再让出一截，
// 「待办」收成图标按钮、「安排时间」收成只有 ＋ 的图标主按钮（悬停写「安排时间 Ctrl+N」），「今天」留着。

import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { addDays, startOfWeek } from '../../../../shared/time.ts'
import { useT, useTalkT } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { HeadSeparator } from '../../ui/PageHead.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { homeOf } from '../home-state.ts'
import { useBack, useController, useMain, useToday } from '../hooks.ts'

const NARROW_QUERY = '(max-width: 1079px)'

/** 窗口是不是紧凑档（宽 < 1080，tokens.css 的断点）；没有 matchMedia 的环境（测试）当宽屏。 */
export function useNarrowWindow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia(NARROW_QUERY)
    const update = (): void => {
      setNarrow(query.matches)
    }
    update()
    query.addEventListener('change', update)
    return () => {
      query.removeEventListener('change', update)
    }
  }, [])
  return narrow
}

/** aria-keyshortcuts 的写法：「Shift+Meta+T」（macOS）、「Shift+Control+T」。 */
export function ariaShortcut(accelerator: string, platform: string): string {
  const mac = platform === 'darwin'
  return accelerator.split('+').map((part) => {
    if (part === 'CommandOrControl') return mac ? 'Meta' : 'Control'
    if (part === 'Alt') return 'Alt'
    return part.length === 1 ? part.toUpperCase() : part
  }).sort((a, b) => (a === 'Shift' ? -1 : b === 'Shift' ? 1 : 0)).join('+')
}

export interface CalendarHeadActionsProps {
  view: 'day' | 'three' | 'week' | 'month'
  onPrev: () => void
  onNext: () => void
  onToday: () => void
  /** 「上一周」「上一月」：悬停提示和读屏名。 */
  prevLabel: string
  nextLabel: string
  /** 「今天」的悬停提示；月视图写「回到今天所在的月」。 */
  todayTip?: string | undefined
  /** 点分段里另一个视图。 */
  onSwitch: (view: 'three' | 'week' | 'month') => void
  /** 主按钮「安排时间」。 */
  onSchedule: () => void
  /** 周视图的待办栏开关；不给就不画（月视图）。 */
  todo?: { open: boolean; count: number; onToggle: () => void } | undefined
  /** 最左边另放的东西（「今天」页窄窗口的「日程」开关）。 */
  lead?: ReactNode
}

export function CalendarHeadActions({
  view, onPrev, onNext, onToday, prevLabel, nextLabel, todayTip, onSwitch, onSchedule, todo, lead,
}: CalendarHeadActionsProps): ReactElement {
  const controller = useController()
  const t = useT()
  const talkT = useTalkT()
  const today = useToday()
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const platform = useMain(state => state.platform)
  const narrow = useNarrowWindow()
  // 收成图标：Windows / Linux 要给窗口按钮让位；页头多了「返回」时标题也会放不下
  const back = useBack()
  const tight = narrow && (platform !== 'darwin' || back !== undefined)
  const keys = (command: keyof typeof MAIN_SHORTCUTS): string => formatShortcut(MAIN_SHORTCUTS[command], platform)
  const aria = (command: keyof typeof MAIN_SHORTCUTS): string => ariaShortcut(MAIN_SHORTCUTS[command], platform)

  // 换到「日」：正看着的这一段里有今天就是今天，不然是它的那一天
  const toDay = (): void => {
    const at = controller.calendarDate()
    const first = view === 'three' ? at : startOfWeek(at, weekStart)
    const near = view === 'month' ? at.slice(0, 7) === today.slice(0, 7) : today >= first && today <= addDays(first, view === 'three' ? 2 : 6)
    controller.navigate(homeOf(near ? today : at, today), { keepBack: true })
  }

  return (
    <>
      {lead}
      {todo === undefined
        ? null
        : (
          <>
            {tight
              ? (
                <Tooltip text={`${t('todo.title')} ${todo.count}`} keys={keys('toggleTodo')}>
                  <Button
                    iconOnly
                    data-fk="todo"
                    icon="sidebar"
                    label={`${t('todo.title')} ${todo.count}`}
                    tip={`${t('todo.title')} ${todo.count}`}
                    keys={aria('toggleTodo')}
                    aria-pressed={todo.open}
                    onClick={todo.onToggle}
                  />
                </Tooltip>
              )
              : (
                <Tooltip text={t(todo.open ? 'week.todoHide' : 'week.todoShow')} keys={keys('toggleTodo')}>
                  <Button
                    variant="quiet"
                    data-fk="todo"
                    icon="sidebar"
                    label={t('todo.title')}
                    count={todo.count}
                    keys={aria('toggleTodo')}
                    aria-pressed={todo.open}
                    onClick={todo.onToggle}
                  />
                </Tooltip>
              )}
            <HeadSeparator />
          </>
        )}
      <div className="db-week-nav">
        <Tooltip text={prevLabel} keys={keys('prev')}>
          <Button iconOnly icon="chevron-left" label={prevLabel} keys={aria('prev')} onClick={onPrev} />
        </Tooltip>
        <Tooltip text={todayTip ?? t('calendar.today')} keys={keys('today')}>
          <Button variant="quiet" label={t('calendar.today')} keys={aria('today')} onClick={onToday} />
        </Tooltip>
        <Tooltip text={nextLabel} keys={keys('next')}>
          <Button iconOnly icon="chevron-right" label={nextLabel} keys={aria('next')} onClick={onNext} />
        </Tooltip>
      </div>
      <div className="db-seg" role="group" aria-label={t('week.viewSeg')}>
        <Tooltip text={talkT('talk.grid.day')} keys={keys('dayView')}>
          <button
            type="button"
            className="db-seg-item"
            aria-pressed={view === 'day'}
            aria-label={talkT('talk.grid.dayView')}
            aria-keyshortcuts={aria('dayView')}
            data-fk="calSeg:day"
            onClick={() => {
              if (view !== 'day') toDay()
            }}
          >
            {talkT('talk.grid.day')}
          </button>
        </Tooltip>
        <Tooltip text={t('week.segThreeDay')} keys={keys('threeDayView')}>
          <button
            type="button"
            className="db-seg-item"
            aria-pressed={view === 'three'}
            aria-label={t('calendar.threeDayView')}
            aria-keyshortcuts={aria('threeDayView')}
            data-fk="calSeg:three"
            onClick={() => {
              if (view !== 'three') onSwitch('three')
            }}
          >
            {t('week.segThreeDay')}
          </button>
        </Tooltip>
        <Tooltip text={t('week.segWeek')} keys={keys('weekView')}>
          <button
            type="button"
            className="db-seg-item"
            aria-pressed={view === 'week'}
            aria-label={t('calendar.weekView')}
            aria-keyshortcuts={aria('weekView')}
            data-fk="calSeg:week"
            onClick={() => {
              if (view !== 'week') onSwitch('week')
            }}
          >
            {t('week.segWeek')}
          </button>
        </Tooltip>
        <Tooltip text={t('week.segMonth')} keys={keys('monthView')}>
          <button
            type="button"
            className="db-seg-item"
            aria-pressed={view === 'month'}
            aria-label={t('calendar.monthView')}
            aria-keyshortcuts={aria('monthView')}
            data-fk="calSeg:month"
            onClick={() => {
              if (view !== 'month') onSwitch('month')
            }}
          >
            {t('week.segMonth')}
          </button>
        </Tooltip>
      </div>
      <Tooltip text={t('calendar.newBlock')} keys={keys('newTask')}>
        {tight
          ? <Button variant="primary" iconOnly icon="plus" label={t('calendar.newBlock')} keys={aria('newTask')} data-fk="schedule" onClick={onSchedule} />
          : <Button variant="primary" icon="plus" label={t('calendar.newBlock')} keys={aria('newTask')} data-fk="schedule" onClick={onSchedule} />}
      </Tooltip>
    </>
  )
}
