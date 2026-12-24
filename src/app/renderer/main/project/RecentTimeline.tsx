// 最近（V0.1.2 spec 5.4 `.db-recent`）：任务分组下方时间线的前 5 条，固定四列（小图形 / 时刻 / 正文 / 来源）。
// 只列已经过去的和正在计时的专注（timeline-split.ts 的 recentItems），未来和进行中的计划不算。
// 对话、复盘也算，图形用 AI 色的图标。点任意一行或「查看时间线」打开时间线栏；时间线栏打开时这一节不画。

import type { ReactElement } from 'react'
import { formatDuration, sessionName } from '../../../../shared/i18n/common.ts'
import type { TimelineItem } from '../../../../shared/types.ts'
import { colorClass, dateTimeLabel } from '../../format.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import { ProjectIcon } from './ProjectIcon.tsx'

export const RECENT_LIMIT = 5

/** 一条时间线在「最近」里的正文和来源。 */
export function recentText(
  t: Translate,
  locale: ReturnType<typeof useLocale>,
  item: TimelineItem,
  now: number,
): { body: string; where: string } {
  switch (item.kind) {
    case 'session':
      return {
        body: t('project.tl.focus', { duration: formatDuration(locale, sessionElapsed(item.session, now)) }),
        where: sessionName(locale, item.taskTitle, item.session.focusTitle),
      }
    case 'entry':
      return { body: item.entry.entry.body, where: item.entry.taskTitle ?? '' }
    case 'conversation':
      return { body: t('timeline.conversation', { scope: item.conversation.scopeLabel }), where: t('project.tl.conversation') }
    case 'review':
      return {
        body: t('timeline.review', { scope: item.review.scopeLabel }),
        where: `${t('project.tl.review')} · ${t(item.review.status === 'draft' ? 'project.tl.draft' : 'project.tl.saved')}`,
      }
    case 'routine':
      return { body: item.block.title, where: `${t('project.tl.routine')} · ${formatDuration(locale, item.block.endAt - item.block.startAt)}` }
    case 'task':
      return { body: item.task.title, where: `${t('project.tl.task')} · ${t('project.tl.done')}` }
  }
}

export function RecentTimeline({ items, color, onOpen }: {
  items: readonly TimelineItem[]
  color: number
  onOpen: () => void
}): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = controller.now()
  if (items.length === 0) return null
  return (
    <section className="db-recent" aria-label={t('list.recent')}>
      <div className="db-task-group-head">
        <h2 className="db-task-group-title">{t('list.recent')}</h2>
        <span className="db-count">{items.length}</span>
        <button type="button" className="db-btn db-btn-quiet db-btn-sm" onClick={onOpen}>
          {t('list.viewTimeline')}
          <ProjectIcon name="arrow-right" className="db-icon-12" />
        </button>
      </div>
      {items.slice(0, RECENT_LIMIT).map((item) => {
        const text = recentText(t, locale, item, now)
        const key = item.kind === 'session'
          ? item.session.id
          : item.kind === 'entry'
            ? item.entry.entry.id
            : item.kind === 'conversation' ? item.conversation.id : item.kind === 'review' ? item.review.id : item.kind === 'task' ? item.task.id : item.block.id
        return (
          <button key={`${item.kind}:${key}`} type="button" className={`db-recent-row ${colorClass(color)}`} onClick={onOpen}>
            {item.kind === 'session'
              ? <Glyph kind="actual" />
              : item.kind === 'entry'
                ? <Glyph kind="note" ai={item.entry.entry.sourceKind !== 'user'} />
                : item.kind === 'routine'
                  ? <Glyph kind="plan" />
                  : item.kind === 'task'
                    ? <Icon name="check" className="db-icon-12" />
                    : <ProjectIcon name={item.kind === 'conversation' ? 'chat' : 'review'} className="db-tl-icon" />}
            <span className="db-recent-time">{dateTimeLabel(item.at, tz, today)}</span>
            <span className="db-recent-text" title={text.body}>{text.body}</span>
            <span className="db-recent-where" title={text.where}>{text.where}</span>
          </button>
        )
      })}
    </section>
  )
}
