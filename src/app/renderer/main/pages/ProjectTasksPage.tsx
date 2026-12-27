// 接下来 7 天 / 无项目（V0.1.2 spec 5.4）：页头只有「＋ 新建任务」，正文是大标题 + 一行口径说明 + 任务行。
// 7 天按日期分组，无项目是一组待办；已完成的都折在组末的「› 已完成 N」里。原来的「今天」V0.1.9 起是首页（HomePage.tsx）。

import { useId, type ReactElement } from 'react'
import { taskStatusName } from '../../../../shared/i18n/common.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { LocalDate, ProjectTaskListItem, ProjectTaskView, TaskListItem } from '../../../../shared/types.ts'
import { addDays, parseLocalDate } from '../../../../shared/time.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { dayLabel } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import { AddTaskRow, CollapsedRows, TaskGroup, TaskListBody } from '../project/TaskRows.tsx'

/** 这一页画的两个列表；today 在首页。 */
type ListView = Exclude<ProjectTaskView, 'today'>

export const PROJECT_TASK_VIEW_LABELS: Record<ListView, UiKey> = {
  next7: 'nav.next7',
  inbox: 'nav.noproject',
}

const VIEW_SUBS: Record<ListView, UiKey> = {
  next7: 'list.sub.next7',
  inbox: 'list.sub.noproject',
}

function monthName(locale: Locale, month: number, year: number): string {
  return locale === 'zh' ? String(month) : new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, 1)))
}

/** 说明行：7 天写「12 月 9 日 – 15 日 · …」，和原型一致。 */
function viewSub(t: Translate, locale: Locale, view: ListView, today: LocalDate): string {
  const text = t(VIEW_SUBS[view])
  const short = (date: LocalDate): string => {
    const parts = parseLocalDate(date)
    return parts === null ? date : t('list.sub.dayShort', { month: monthName(locale, parts.month, parts.year), day: parts.day })
  }
  if (view === 'next7') return `${short(addDays(today, 1))} – ${short(addDays(today, 7))} · ${text}`
  return text
}

export function ProjectTasksPage({ view }: { view: ListView }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const titleId = useId()
  const today = useToday()
  const sub = viewSub(t, locale, view, today)
  const query = useQuery('tasks.forProjectView', { view }, ['tasks', 'blocks', 'projects', 'sessions'])

  return (
    <>
      <PageHead
        column
        back={useBack()}
        crumb={null}
        actions={(
          <Tooltip text={t('project.newTask')} keys={formatShortcut(MAIN_SHORTCUTS.newTask, platform)}>
            <Button
              variant="quiet"
              icon="plus"
              label={t('project.newTask')}
              data-fk="listNewTask"
              onClick={() => {
                controller.openTaskForm({ projectId: null, selectAfterCreate: false })
              }}
            />
          </Tooltip>
        )}
      />
      <div className="db-page-scroll">
        <TaskListBody>
          <section aria-labelledby={titleId}>
            <div className="db-list-hero">
              <div className="db-list-hero-title"><h1 className="db-doc-title" id={titleId}>{t(PROJECT_TASK_VIEW_LABELS[view])}</h1></div>
              <div className="db-doc-sub">{sub}</div>
            </div>
            {query.error === null
              ? null
              : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
            {query.data === null
              ? (query.loading ? <p className="db-doc-sub">{t('common.loading')}</p> : null)
              : <ProjectTaskResults key={view} view={view} items={query.data} />}
          </section>
        </TaskListBody>
      </div>
    </>
  )
}

function ProjectTaskResults({ view, items }: { view: ListView; items: readonly ProjectTaskListItem[] }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const active = items.filter(row => row.item.task.status !== 'done')
  const done = items.filter(row => row.item.task.status === 'done').map(row => row.item)

  if (view === 'next7') {
    if (items.length === 0) return <EmptyState title={t('projectTasks.empty')} />
    const days = new Map<LocalDate | null, TaskListItem[]>()
    for (const { item, date } of active) {
      const existing = days.get(date)
      if (existing === undefined) days.set(date, [item])
      else existing.push(item)
    }
    return (
      <>
        {[...days].map(([date, tasks]) => (
          <TaskGroup key={date ?? 'no-date'} title={date === null ? t('list.tasks') : dayLabel(locale, date, today)} items={tasks} showProject />
        ))}
        <section className="db-task-group db-task-group-done"><CollapsedRows label={t('list.doneCount', { count: done.length })} items={done} showProject /></section>
      </>
    )
  }

  return (
    <TaskGroup
      title={taskStatusName(locale, 'todo')}
      items={active.map(row => row.item)}
      showProject={false}
      footer={(
        <>
          <AddTaskRow label={t('list.add')} projectId={null} />
          <CollapsedRows label={t('list.doneCount', { count: done.length })} items={done} showProject={false} />
        </>
      )}
    />
  )
}
