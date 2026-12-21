// 项目概况（V0.1.2 spec 5.4 `.db-list-meta`）：标题下一行小字，计划 / 实际 / 记录用和日历相同的小图形。
// 计划的个数和时长由主进程按项目汇总（ProjectDetail.planned），实际和记录取时间线里的会话和记录，
// 和页头「时间线 N」是同一份数据。

import type { ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { ProjectDetail } from '../../../../shared/types.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Glyph } from '../../ui/Glyph.tsx'
import { useController } from '../hooks.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

export function ProjectSummary({ detail }: { detail: ProjectDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const planned = detail.planned
  const now = controller.now()
  const sessions = detail.timeline.flatMap(item => (item.kind === 'session' ? [item.session] : []))
  const actualMs = sessions.reduce((sum, session) => sum + sessionElapsed(session, now), 0)
  const notes = detail.timeline.filter(item => item.kind === 'entry').length

  return (
    <div className={`db-list-meta ${colorClass(detail.project.color)}`} role="group" aria-label={t('project.summary')}>
      {planned.count === 0
        ? null
        : <span><Glyph kind="plan" />{t('project.summary.plan', { count: planned.count, duration: formatDuration(locale, planned.durationMs) })}</span>}
      <span>
        <Glyph kind="actual" />
        {sessions.length === 0 ? t('project.summary.noActual') : t('project.summary.actual', { count: sessions.length, duration: formatDuration(locale, actualMs) })}
      </span>
      <span>
        <Glyph kind="note" />
        {notes === 0 ? t('project.summary.noNotes') : t(pluralUiKey(locale, 'project.summary.notes', notes), { count: notes })}
      </span>
    </div>
  )
}
