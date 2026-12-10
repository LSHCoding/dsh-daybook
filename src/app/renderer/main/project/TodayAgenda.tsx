// 今天的日程（V0.1.2 spec 5.4 `.db-agenda`）：今天的计划时段按开始时刻排，行高 32，四列（计划小图形 / 时段 / 任务名 / 右侧专注）。
// 右侧只算关联到这个时间块的会话（session.blockId），没有关联写「没有关联的专注」；已过去的时段文字 --db-text-3。
// 正在计时（或待核对）的会话追加一行。

import type { ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { CalendarBlock } from '../../../../shared/types.ts'
import { addDays, formatLocalTime, localDateOf, startOfLocalDay } from '../../../../shared/time.ts'
import { clockText, timeRange } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { pcClass } from './TaskRows.tsx'

function AgendaRow({ item, now }: { item: CalendarBlock; now: number }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const { block } = item
  const { taskId } = block
  const detail = useQuery('tasks.detail', taskId === null ? null : { id: taskId }, ['tasks', 'sessions'])
  if (taskId === null) return null
  const linked = (detail.data?.sessions ?? []).filter(session => session.blockId === block.id)
  const ms = linked.reduce((sum, session) => sum + sessionElapsed(session, now), 0)
  const title = item.taskTitle ?? block.title
  return (
    <button
      type="button"
      className={`db-agenda-row ${pcClass(item.projectColor)}`}
      data-past={block.endAt < now ? '' : undefined}
      onClick={() => {
        controller.openTaskDetails(taskId, title)
      }}
    >
      <Glyph kind="plan" />
      <span className="db-agenda-time">{timeRange(block.startAt, block.endAt, tz)}</span>
      <span className="db-agenda-title">{title}</span>
      <span className="db-agenda-actual">
        {ms > 0 ? <><Glyph kind="actual" />{t('list.agenda.actual', { duration: formatDuration(locale, ms) })}</> : t('list.agenda.none')}
      </span>
    </button>
  )
}

export function TodayAgenda(): ReactElement | null {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current)
  const today = useToday()
  const now = useNow(60_000)
  const range = { from: startOfLocalDay(today, tz), to: startOfLocalDay(addDays(today, 1), tz) }
  const calendar = useQuery('blocks.range', range, ['blocks', 'tasks', 'projects'])
  const blocks = (calendar.data?.blocks ?? [])
    .filter(item => item.block.taskId !== null && !item.archived)
    .sort((a, b) => a.block.startAt - b.block.startAt)
  const live = current !== null && localDateOf(current.session.startedAt, tz) <= today ? current : null
  if (blocks.length === 0 && live === null) return null
  const liveTask = live?.session.taskId ?? null
  const liveName = live === null ? '' : live.taskTitle ?? live.session.focusTitle ?? ''
  const liveText = live === null
    ? ''
    : live.session.reconcilePending
      ? t('list.agenda.reconcile')
      : `${live.session.status === 'paused' ? t('nav.live.paused') : t('nav.live.running')} ${clockText(sessionElapsed(live.session, now))}`

  return (
    <section className="db-task-group db-agenda" aria-label={t('list.agendaAria')}>
      <div className="db-task-group-head">
        <h2 className="db-task-group-title">{t('list.agenda')}</h2>
        <span className="db-count">{blocks.length}</span>
        <button
          type="button"
          className="db-btn db-btn-quiet db-btn-sm"
          onClick={() => {
            controller.navigate({ name: 'week', date: today })
          }}
        >
          <Icon name="calendar" className="db-icon-12" />
          {t('task.plan.viewInCalendar')}
        </button>
      </div>
      {blocks.map(item => <AgendaRow key={item.block.id} item={item} now={now} />)}
      {live === null
        ? null
        : (
          <button
            type="button"
            className={`db-agenda-row ${pcClass(null)}`}
            onClick={() => {
              if (liveTask !== null) controller.openTaskDetails(liveTask, liveName)
            }}
          >
            <Glyph kind="actual" running={!live.session.reconcilePending} reconcile={live.session.reconcilePending} style={{ justifySelf: 'center' }} />
            <span className="db-agenda-time">{`${formatLocalTime(live.session.startedAt, tz)}–`}</span>
            <span className="db-agenda-title">{liveName}</span>
            <span
              className="db-agenda-actual"
              data-running={live.session.status === 'running' && !live.session.reconcilePending ? '' : undefined}
              data-state={live.session.reconcilePending ? 'reconcile' : live.session.status}
            >
              {liveText}
            </span>
          </button>
        )}
    </section>
  )
}
