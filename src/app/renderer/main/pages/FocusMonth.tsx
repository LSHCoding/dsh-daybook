// 专注页左栏的月视图（V0.1.7 样式 C「点一天看明细」）：一天一格，格子占满整行，颜色按专注时长、完成的任务数或想法数分四档，
// 格子够宽时把这个数也写进去（V0.1.8）；选中一天，下面先用一行写那天的合计，再列那天的专注、任务、想法。
// 数据来自 focus.month，专注的口径和「今天」「近 7 天」、右栏的专注记录一致。

import { useContext, useEffect, useRef, type KeyboardEvent, type ReactElement } from 'react'
import { sessionName, weekdayName } from '../../../../shared/i18n/common.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'
import { addDays, addMonths, formatLocalTime, monthGrid, startOfWeek } from '../../../../shared/time.ts'
import type { FocusMonthDay, Id, LocalDate } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { formatDuration, formatDurationShort, monthTitle } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { AiMark } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { dayAriaLabel, WeekStartContext } from '../../ui/DatePopover.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { openSource } from '../ai/sources.ts'
import type { FocusMonthView } from '../controller.ts'
import { useController, useLiveReload, useMain, useRetainedQuery, useToday } from '../hooks.ts'

type Metric = FocusMonthView['metric']
const METRICS: readonly Metric[] = ['focus', 'tasks', 'entries']

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** 四档各自的起点：专注是毫秒，任务和想法是个数。 */
const STEPS: Record<Metric, readonly number[]> = { focus: [1, HOUR, 2 * HOUR, 4 * HOUR], tasks: [1, 2, 3, 4], entries: [1, 2, 3, 4] }

function amountOf(day: FocusMonthDay | undefined, metric: Metric): number {
  if (day === undefined) return 0
  return metric === 'focus' ? day.focusMs : day[metric].length
}

/** 本月、今天。 */
const CURRENT = { month: null, picked: null, active: null }

export function FocusMonth({ longDay, onOpenRecord }: {
  /** 「12 月 8 日 周二」。 */
  longDay: (date: LocalDate) => string
  onOpenRecord: (detail: { id: Id; title: string }) => void
}): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const running = useMain(state => state.current?.session.status === 'running' && !state.current.session.reconcilePending)
  const today = useToday()
  const weekStart = useContext(WeekStartContext)
  const view = useMain(state => state.focusMonth)
  const { metric } = view
  const grid = useRef<HTMLDivElement>(null)
  const prevButton = useRef<HTMLButtonElement>(null)
  // 方向键走到的日子：可能在还没读到的月份里，等那个月画出来再把焦点放过去
  const pendingFocus = useRef<LocalDate | null>(null)

  const thisMonth = today.slice(0, 7)
  const wanted = view.month ?? thisMonth
  // 翻月时先留着上一个月，新的读到了整块一起换，不闪空格子
  const query = useRetainedQuery('focus.month', { month: wanted }, ['sessions', 'tasks', 'entries'], 'focus-month')
  useLiveReload(running, query.reload)

  useEffect(() => {
    // 没读到就作罢，免得以后刷新成功时突然把焦点抢过来
    if (query.error !== null) pendingFocus.current = null
    if (pendingFocus.current === null) return
    const cell = grid.current?.querySelector<HTMLElement>(`[data-date="${pendingFocus.current}"]`)
    if (cell == null) return
    pendingFocus.current = null
    cell.focus()
  })

  const failed = query.error === null
    ? null
    : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>
  if (query.data === null) return failed

  const month = query.dataParams?.month ?? wanted
  const first = `${month}-01`
  const last = addDays(addMonths(first, 1), -1)
  const inMonth = (date: LocalDate | null): date is LocalDate => date !== null && date.startsWith(month)
  const days = new Map(query.data.map(day => [day.date, day]))
  const selected = inMonth(view.picked) ? view.picked : month === thisMonth ? today : (query.data.at(-1)?.date ?? null)
  const stop = inMonth(view.active) ? view.active : selected ?? last
  const cells = monthGrid(first, weekStart)
  const weeks = [0, 7, 14, 21, 28, 35].map(at => cells.slice(at, at + 7)).filter(week => week.some(inMonth))

  const valueText = (kind: Metric, amount: number): string => kind === 'focus'
    ? formatDuration(locale, amount)
    : t(pluralUiKey(locale, `focus.month.${kind}`, amount), { n: amount })
  /** 格子里日期下面的数；没有内容、专注不足一分钟、还没到的日子不写。时长用短写，全写放不下。 */
  const cellValue = (date: LocalDate): ReactElement | null => {
    const amount = amountOf(days.get(date), metric)
    if (amount < (metric === 'focus' ? MINUTE : 1) || date > today) return null
    const text = metric === 'focus' ? formatDurationShort(locale, amount) : valueText(metric, amount)
    // 「10h 48m」「12 tasks」比平常多一个字，格子窄时小一号才放得下
    return <span className="db-heat-val" {...(text.length > 6 ? { 'data-long': '' } : {})}>{text}</span>
  }
  // 每一档的说明，第一项是「没有」
  const levels = t(`focus.month.levels.${metric}`).split(/、|, /)
  const dayText = (date: LocalDate): string => {
    const amount = amountOf(days.get(date), metric)
    const text = date > today
      ? t('focus.month.future')
      : amount === 0 ? (levels[0] ?? '') : t(`focus.month.say.${metric}`, { value: valueText(metric, amount) })
    return `${date === today ? `${t('day.today')} · ` : ''}${longDay(date)} · ${text}`
  }

  const showMonth = (target: string): void => {
    if (target > thisMonth) return
    pendingFocus.current = null
    controller.patchFocusMonth({ ...CURRENT, month: target === thisMonth ? null : target })
  }
  const pick = (date: LocalDate): void => {
    if (date <= today) controller.patchFocusMonth(date === today ? CURRENT : { month, picked: date, active: null })
  }
  const onKeyDown = (date: LocalDate) => (event: KeyboardEvent<HTMLElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const weekFirst = startOfWeek(date, weekStart)
    const weekLast = addDays(weekFirst, 6)
    const targets: Record<string, LocalDate> = {
      ArrowLeft: addDays(date, -1),
      ArrowRight: addDays(date, 1),
      ArrowUp: addDays(date, -7),
      ArrowDown: addDays(date, 7),
      Home: weekFirst < first ? first : weekFirst,
      End: weekLast > last ? last : weekLast,
      PageUp: addMonths(date, -1),
      PageDown: addMonths(date, 1),
    }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    const targetMonth = target.slice(0, 7)
    if (targetMonth > thisMonth) return
    pendingFocus.current = target
    controller.patchFocusMonth(targetMonth === month
      ? { active: target }
      : { month: targetMonth === thisMonth ? null : targetMonth, picked: null, active: target })
  }

  const title = monthTitle(locale, first)
  const total = query.data.reduce((sum, day) => sum + amountOf(day, metric), 0)
  const atLatest = wanted >= thisMonth
  const weekdays = t('ctl.date.weekdays').split(',')
  const day = selected === null ? undefined : days.get(selected)
  const sessionCount = day?.sessions.length ?? 0

  const item = (id: Id, at: number, text: string, ai: boolean, duration: string, onOpen: () => void): ReactElement => {
    const time = formatLocalTime(at, tz)
    return (
      <li key={id}>
        <button
          type="button"
          className="db-heat-item db-focus-inset"
          data-fk={`heat:${id}`}
          aria-label={[time, text, ai ? 'AI' : '', duration].filter(Boolean).join(' ')}
          onClick={onOpen}
        >
          <time>{time}</time>
          <span className="db-truncate" title={text}>{text}</span>
          {ai ? <AiMark tag={false} /> : null}
          {duration === '' ? null : <span className="db-heat-dur">{duration}</span>}
        </button>
      </li>
    )
  }
  const group = (kind: Metric, items: ReactElement[]): ReactElement | null => items.length === 0
    ? null
    : (
      <>
        <div className="db-heat-kind">{t(`focus.month.kind.${kind}`)}</div>
        <ul aria-label={t(`focus.month.kind.${kind}`)}>{items}</ul>
      </>
    )

  return (
    <section className="db-heat" aria-labelledby="db-heat-title">
      <div className="db-section-head db-heat-head">
        <h2 id="db-heat-title" className="db-section-title" aria-live="polite">{title}</h2>
        <span className="db-section-meta">{total === 0 ? levels[0] : t('focus.month.total', { value: valueText(metric, total) })}</span>
        <span className="db-heat-nav">
          {month === thisMonth
            ? null
            : (
              <Button
                variant="quiet"
                size="sm"
                label={t('focus.month.now')}
                onClick={() => {
                  showMonth(thisMonth)
                  // 这个按钮随后消失，焦点不能跟着丢
                  prevButton.current?.focus()
                }}
              />
            )}
          <Button
            ref={prevButton}
            variant="quiet"
            size="sm"
            icon="left"
            iconOnly
            label={t('calendar.prevMonth')}
            onClick={() => {
              showMonth(addMonths(`${wanted}-01`, -1).slice(0, 7))
            }}
          />
          <Button
            variant="quiet"
            size="sm"
            icon="right"
            iconOnly
            label={t('calendar.nextMonth')}
            {...(atLatest ? { 'aria-disabled': true, 'tip': t('focus.month.isNow') } : {})}
            onClick={() => {
              showMonth(addMonths(`${wanted}-01`, 1).slice(0, 7))
            }}
          />
        </span>
      </div>
      {failed}
      <div className="db-heat-bar">
        <Segmented
          label={t('focus.month.metric')}
          value={metric}
          items={METRICS.map(value => ({ value, label: t(`focus.month.metric.${value}`) }))}
          onChange={(value) => {
            controller.patchFocusMonth({ metric: value })
          }}
        />
        <span className="db-heat-legend" role="img" aria-label={t('focus.month.legend', { levels: t(`focus.month.levels.${metric}`) })}>
          {t('focus.month.less')}
          {levels.map((text, level) => <Tooltip key={level} text={text}><i data-level={level} /></Tooltip>)}
          {t('focus.month.more')}
        </span>
      </div>
      <div ref={grid} className="db-heat-grid" role="grid" aria-label={t('focus.month.grid', { month: title, metric: t(`focus.month.metric.${metric}`) })}>
        <div className="db-heat-row" role="row">
          {weekdays.map((_, i) => {
            const weekday = (i + weekStart) % 7
            return <span key={weekday} className="db-heat-wd" role="columnheader" aria-label={weekdayName(locale, weekday)}>{weekdays[weekday]}</span>
          })}
        </div>
        {weeks.map(week => (
          <div key={week[0]} className="db-heat-row" role="row">
            {week.map((date) => {
              if (!inMonth(date)) return <span key={date} role="gridcell" aria-hidden="true" />
              const future = date > today
              const text = dayText(date)
              return (
                <Tooltip key={date} text={text}>
                  <button
                    type="button"
                    className="db-heat-day"
                    role="gridcell"
                    data-date={date}
                    tabIndex={date === stop ? 0 : -1}
                    aria-label={text}
                    {...(future
                      ? { 'data-future': '', 'aria-disabled': true }
                      : { 'data-level': STEPS[metric].filter(step => amountOf(days.get(date), metric) >= step).length, 'aria-selected': date === selected })}
                    {...(date === today ? { 'data-today': '', 'aria-current': 'date' as const } : {})}
                    onClick={() => {
                      pick(date)
                    }}
                    onKeyDown={onKeyDown(date)}
                  >
                    {Number(date.slice(8))}
                    {cellValue(date)}
                  </button>
                </Tooltip>
              )
            })}
          </div>
        ))}
      </div>
      <div className="db-heat-detail">
        {/* 这一行一直在，换日子、翻到空的月份时读屏才会念；为 0 的项不写，所以整行一起念。正在计时时今天的时长每分钟都变，不逐次念 */}
        <div className="db-heat-sum" aria-live={running && selected === today ? 'off' : 'polite'} aria-atomic="true">
          {selected === null
            ? <p className="db-heat-none">{t('focus.month.emptyMonth')}</p>
            : (
              <>
                <span className="db-heat-date">{selected === today ? `${t('day.today')} · ${dayAriaLabel(locale, today, t)}` : longDay(selected)}</span>
                {sessionCount === 0
                  ? null
                  : (
                    <span className="db-section-meta">
                      {t(pluralUiKey(locale, 'focus.history.dayMeta', sessionCount), { duration: formatDuration(locale, day?.focusMs ?? 0), n: sessionCount })}
                    </span>
                  )}
                {(['tasks', 'entries'] as const).map((kind) => {
                  const amount = amountOf(day, kind)
                  return amount === 0 ? null : <span key={kind} className="db-section-meta">{t(`focus.month.say.${kind}`, { value: valueText(kind, amount) })}</span>
                })}
              </>
            )}
        </div>
        {day === undefined
          ? selected === null ? null : <p className="db-heat-none">{t('focus.month.emptyDay')}</p>
          : (
            <>
              {group('focus', day.sessions.map(({ id, taskId, taskTitle, focusTitle, startAt, durationMs, proposalId }) => {
                const name = sessionName(locale, taskTitle, focusTitle)
                return item(id, startAt, name, proposalId !== undefined, formatDuration(locale, durationMs), () => {
                  if (taskId === null) onOpenRecord({ id, title: name })
                  else controller.openTaskDetails(taskId, name)
                })
              }))}
              {group('tasks', day.tasks.map(task => item(task.id, task.completedAt, task.title, task.source === 'ai', '', () => {
                controller.openTaskDetails(task.id, task.title)
              })))}
              {group('entries', day.entries.map(({ id, recordedAt, text, sourceKind }) => item(id, recordedAt, text, sourceKind !== 'user', '', () => {
                run(openSource(controller, 'entry', id, t('nav.focus')))
              })))}
            </>
          )}
      </div>
    </section>
  )
}
