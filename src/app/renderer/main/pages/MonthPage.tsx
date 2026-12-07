// 月视图（需求 C-02、C-04、5.4，design-spec 9.5）：6 × 7 网格；每天最多 3 条（按开始时间），超出「还有 N 项」；
// 截止日期用 ⚑ 标记，和时间块分开。点日期打开当日安排列表（可进入任务或块），双击跳到该周的周视图。
// 和周视图用同一个按天切段的函数，同一天的内容一致。

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import { addMonths, monthGrid, weekdayOf } from '../../../../shared/time.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { minuteLabel, monthCells, rangeOfDays, type DaySegment, type MonthCell } from '../../calendar.ts'
import { colorClass, monthTitle, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'

export function MonthPage({ date }: { date?: LocalDate | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const today = useToday()
  const anchor = date ?? today
  const grid = useMemo(() => monthGrid(anchor, weekStart), [anchor, weekStart])
  const range = useMemo(() => rangeOfDays(grid, tz), [grid, tz])
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const cells = useMemo(
    () => monthCells(anchor, weekStart, calendar.data?.blocks ?? [], calendar.data?.dueTasks ?? [], tz),
    [anchor, weekStart, calendar.data, tz],
  )
  const [openDay, setOpenDay] = useState<LocalDate | null>(null)
  const openCell = cells.find(cell => cell.day === openDay) ?? null
  const headers = grid.slice(0, 7)

  return (
    <div className="db-page">
      <section className="db-page-main db-month" aria-label={t('calendar.monthView')}>
        <div className="db-toolbar">
          <button
            type="button"
            className="db-icon-button"
            aria-label={t('calendar.prevMonth')}
            title={`${t('calendar.prevMonth')} ${formatShortcut(MAIN_SHORTCUTS.prev, platform)}`}
            onClick={() => {
              controller.navigate({ name: 'month', date: addMonths(anchor, -1) })
            }}
          >
            <Icon name="left" />
          </button>
          <h1 className="db-toolbar-title">{monthTitle(locale, anchor)}</h1>
          <button
            type="button"
            className="db-icon-button"
            aria-label={t('calendar.nextMonth')}
            title={`${t('calendar.nextMonth')} ${formatShortcut(MAIN_SHORTCUTS.next, platform)}`}
            onClick={() => {
              controller.navigate({ name: 'month', date: addMonths(anchor, 1) })
            }}
          >
            <Icon name="right" />
          </button>
          <button
            type="button"
            className="db-button"
            onClick={() => {
              controller.navigate({ name: 'month' })
            }}
          >
            {t('calendar.thisMonth')}
          </button>
          <span className="db-spacer" />
          <div className="db-view-switch" role="group">
            <button
              type="button"
              className="db-button"
              aria-pressed="false"
              onClick={() => {
                controller.navigate({ name: 'week', date: anchor })
              }}
            >
              {t('calendar.weekView')}
            </button>
            <button type="button" className="db-button" aria-pressed="true">{t('calendar.monthView')}</button>
          </div>
        </div>
        {calendar.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, calendar.error) })}</p>}
        <div className="db-month-grid" role="grid" aria-label={monthTitle(locale, anchor)}>
          <div className="db-month-row db-month-head" role="row">
            {headers.map(day => <div key={day} role="columnheader" className="db-month-weekday">{weekdayName(locale, weekdayOf(day))}</div>)}
          </div>
          {Array.from({ length: 6 }, (_, row) => (
            <div key={row} className="db-month-row" role="row">
              {cells.slice(row * 7, row * 7 + 7).map(cell => (
                <MonthDay
                  key={cell.day}
                  cell={cell}
                  today={today}
                  onOpen={() => {
                    setOpenDay(cell.day)
                  }}
                  onWeek={() => {
                    controller.navigate({ name: 'week', date: cell.day })
                  }}
                />
              ))}
            </div>
          ))}
        </div>
        <p className="db-hint">{t('calendar.monthHint')}</p>
      </section>
      {openCell === null
        ? null
        : (
          <DayListDialog
            cell={openCell}
            onClose={() => {
              setOpenDay(null)
            }}
          />
        )}
    </div>
  )
}

/** 单击和双击要分开：单击稍等一下再打开当日列表，等待期间来了双击就改为跳到周视图（列表的遮罩会挡住第二次点击）。 */
const DOUBLE_CLICK_MS = 250

interface MonthDayProps {
  cell: MonthCell
  today: LocalDate
  onOpen: () => void
  onWeek: () => void
}

function MonthDay({ cell, today, onOpen, onWeek }: MonthDayProps): ReactElement {
  const t = useT()
  const tz = useMain(state => state.tz)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current)
  }, [])
  const clickLater = (): void => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      onOpen()
    }, DOUBLE_CLICK_MS)
  }
  return (
    <div
      role="gridcell"
      className={`db-month-day${cell.inMonth ? '' : ' db-month-outside'}${cell.day === today ? ' db-today' : ''}`}
      data-day={cell.day}
      aria-current={cell.day === today ? 'date' : undefined}
      onClick={clickLater}
      onDoubleClick={() => {
        if (timer.current !== null) clearTimeout(timer.current)
        timer.current = null
        onWeek()
      }}
    >
      <button
        type="button"
        className="db-month-date"
        aria-label={t('calendar.dayList.title', { date: cell.day })}
        onClick={(event) => {
          // 键盘触发的点击（detail 为 0）没有双击，立即打开；鼠标点击交给格子统一处理单击和双击。
          if (event.detail !== 0) return
          event.stopPropagation()
          onOpen()
        }}
      >
        {Number(cell.day.slice(8))}
      </button>
      {cell.dues.map(due => (
        <span key={due.taskId} className={`db-month-due ${colorClass(due.projectColor)}${due.overdue ? ' db-due-overdue' : ''}`}>
          <span aria-hidden="true" className={due.overdue ? 'db-warn-text' : undefined}>⚑</span>
          {' '}
          {due.title}
          {due.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
        </span>
      ))}
      {cell.visible.map((seg) => {
        // 格子里放不下文字标记：忙碌靠斜线底纹，另外给读屏和悬停提示写上文字（N-08 不只靠颜色）。
        const markers = monthMarkers(t, seg)
        return (
          <span
            key={seg.key}
            className={`db-month-item db-block-${seg.item.block.kind} ${colorClass(seg.item.projectColor)}`}
            title={[timeRange(seg.item.block.startAt, seg.item.block.endAt, tz), segmentTitle(seg), ...markers].join(' · ')}
          >
            <span className="db-month-time">{minuteLabel(seg.startMin)}</span>
            {' '}
            {segmentTitle(seg)}
            {markers.length === 0 ? null : <span className="db-sr-only">{` · ${markers.join(' · ')}`}</span>}
          </span>
        )
      })}
      {cell.hidden > 0 ? <span className="db-month-more">{t('calendar.more', { count: cell.hidden })}</span> : null}
    </div>
  )
}

function segmentTitle(seg: DaySegment): string {
  return seg.item.block.kind === 'busy' ? seg.item.block.title : seg.item.taskTitle ?? ''
}

/** 和周视图同样的标记（忙碌、AI、已过期、已归档、跨日），月视图里写进悬停提示和读屏文字。 */
function monthMarkers(t: Translate, seg: DaySegment): string[] {
  const markers: string[] = []
  if (seg.item.block.kind === 'busy') markers.push(t('calendar.busy'))
  if (seg.item.block.source === 'ai') markers.push(t('calendar.aiMarker'))
  if (seg.item.overdue) markers.push(t('calendar.overdue'))
  if (seg.item.archived) markers.push(t('calendar.archived'))
  if (seg.crossDay) markers.push(t('calendar.crossDay'))
  return markers
}

/** 当日安排列表：可以进入块的详情或任务，也可以跳到该周（键盘用户没有双击）。 */
function DayListDialog({ cell, onClose }: { cell: MonthCell; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  return (
    <Modal
      title={t('calendar.dayList.title', { date: cell.day })}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onClose}>{t('common.close')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            onClick={() => {
              onClose()
              controller.navigate({ name: 'week', date: cell.day })
            }}
          >
            {t('calendar.dayList.openWeek')}
          </button>
        </>
      )}
    >
      {cell.all.length === 0 && cell.dues.length === 0 ? <p className="db-empty">{t('calendar.dayList.empty')}</p> : null}
      <ul className="db-day-list">
        {cell.dues.map(due => (
          <li key={`due:${due.taskId}`}>
            <button
              type="button"
              className="db-link"
              onClick={() => {
                onClose()
                controller.navigate({ name: 'task', id: due.taskId })
              }}
            >
              <span aria-hidden="true">⚑ </span>
              {t('calendar.due', { title: due.title })}
            </button>
            {due.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
          </li>
        ))}
        {cell.all.map(seg => (
          <li key={seg.key}>
            <button
              type="button"
              className="db-link"
              onClick={() => {
                onClose()
                controller.openBlockDetail(seg.item.block.id)
              }}
            >
              {timeRange(seg.item.block.startAt, seg.item.block.endAt, tz)}
              {' '}
              {segmentTitle(seg)}
            </button>
            {seg.item.block.kind === 'busy' ? <span className="db-marker">{t('calendar.busy')}</span> : null}
            {seg.crossDay ? <span className="db-marker">{t('calendar.crossDay')}</span> : null}
            {seg.item.block.taskId === null
              ? null
              : (
                <button
                  type="button"
                  className="db-link"
                  onClick={() => {
                    const taskId = seg.item.block.taskId
                    if (taskId === null) return
                    onClose()
                    controller.navigate({ name: 'task', id: taskId })
                  }}
                >
                  {t('blockDetail.openTask')}
                </button>
              )}
          </li>
        ))}
      </ul>
    </Modal>
  )
}
