// 项目概况（V0.1.2 spec 5.4 `.db-list-meta`）：标题下一行小字，计划 / 实际 / 记录用和日历相同的小图形。
// 数据都来自现有查询：计划是这个项目任务的时间块（blocks.range 取全部再按任务过滤），实际和记录取时间线里的会话和记录，
// 和页头「时间线 N」是同一份数据。

import type { ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { ProjectDetail } from '../../../../shared/types.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Glyph } from '../../ui/Glyph.tsx'
import { useController, useQuery } from '../hooks.ts'

/** 2100-01-01：取「全部」时间块的右端。 */
const FAR_FUTURE = 4_102_444_800_000

export function ProjectSummary({ detail }: { detail: ProjectDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const blocks = useQuery('blocks.range', { from: 0, to: FAR_FUTURE }, ['blocks', 'tasks'])
  const taskIds = new Set(detail.tasks.map(item => item.task.id))
  const planned = (blocks.data?.blocks ?? []).filter(item => item.block.taskId !== null && taskIds.has(item.block.taskId))
  const planMs = planned.reduce((sum, item) => sum + (item.block.endAt - item.block.startAt), 0)
  const now = controller.now()
  const sessions = detail.timeline.flatMap(item => (item.kind === 'session' ? [item.session] : []))
  const actualMs = sessions.reduce((sum, session) => sum + sessionElapsed(session, now), 0)
  const notes = detail.timeline.filter(item => item.kind === 'entry').length

  return (
    <div className={`db-list-meta ${colorClass(detail.project.color)}`} role="group" aria-label={t('project.summary')}>
      {planned.length === 0
        ? null
        : <span><Glyph kind="plan" />{t('project.summary.plan', { count: planned.length, duration: formatDuration(locale, planMs) })}</span>}
      <span>
        <Glyph kind="actual" />
        {sessions.length === 0 ? t('project.summary.noActual') : t('project.summary.actual', { count: sessions.length, duration: formatDuration(locale, actualMs) })}
      </span>
      <span>
        <Glyph kind="note" />
        {notes === 0 ? t('project.summary.noNotes') : t('project.summary.notes', { count: notes })}
      </span>
    </div>
  )
}
