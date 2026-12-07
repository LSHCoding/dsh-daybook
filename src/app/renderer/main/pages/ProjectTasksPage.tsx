import { useState, type ReactElement } from 'react'
import { taskStatusName } from '../../../../shared/i18n/common.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { LocalDate, ProjectTaskListItem, ProjectTaskView, TaskListItem } from '../../../../shared/types.ts'
import { dayLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { useController, useQuery, useToday } from '../hooks.ts'
import { TaskRows } from './ProjectPage.tsx'

export const PROJECT_TASK_VIEW_LABELS: Record<ProjectTaskView, UiKey> = {
  today: 'projectTasks.today',
  next7: 'projectTasks.next7',
  inbox: 'projectTasks.inbox',
}

export function ProjectTasksPage({ view }: { view: ProjectTaskView }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const query = useQuery('tasks.forProjectView', { view }, ['tasks', 'blocks', 'projects', 'sessions'])

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded" aria-labelledby="db-project-tasks-view-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-project-tasks-view-title">{t(PROJECT_TASK_VIEW_LABELS[view])}</h1>
          {view === 'inbox' ? (
            <>
              <span className="db-spacer" />
              <button type="button" className="db-button" onClick={() => {
                controller.openTaskForm({ projectId: null, selectAfterCreate: false })
              }}>
                <Icon name="plus" />
                {t('project.newTask')}
              </button>
            </>
          ) : null}
        </div>
        {query.error === null
          ? null
          : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
        {query.data === null ? (query.loading ? <p className="db-muted">{t('common.loading')}</p> : null) : (
          <ProjectTaskResults key={view} view={view} items={query.data} />
        )}
      </section>
    </div>
  )
}

function ProjectTaskResults({ view, items }: { view: ProjectTaskView; items: readonly ProjectTaskListItem[] }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [showDone, setShowDone] = useState(false)
  const active = items.filter(row => row.item.task.status !== 'done')
  const done = items.filter(row => row.item.task.status === 'done')
  if (items.length === 0) return <p className="db-empty">{t('projectTasks.empty')}</p>

  return (
    <section className="db-section">
      {active.length === 0 ? null : <ProjectTaskRows view={view} items={active} />}
      {done.length === 0 ? null : (
        <div className="db-collapsible">
          <button type="button" className="db-link" aria-expanded={showDone} onClick={() => {
            setShowDone(value => !value)
          }}>
            <Icon name={showDone ? 'chevron-down' : 'chevron-right'} />
            {t('project.group', { status: taskStatusName(locale, 'done'), count: done.length })}
          </button>
          {showDone ? <ProjectTaskRows view={view} items={done} /> : null}
        </div>
      )}
    </section>
  )
}

function ProjectTaskRows({ view, items }: { view: ProjectTaskView; items: readonly ProjectTaskListItem[] }): ReactElement {
  const locale = useLocale()
  const today = useToday()
  if (view !== 'next7') return <TaskRows items={items.map(row => row.item)} showProject={view === 'today'} />

  const days = new Map<LocalDate | null, TaskListItem[]>()
  for (const { item, date } of items) {
    const existing = days.get(date)
    if (existing === undefined) days.set(date, [item])
    else existing.push(item)
  }
  return (
    <>
      {[...days].map(([date, tasks]) => (
        <div className="db-task-group" key={date ?? 'no-date'}>
          {date === null ? null : <h2 className="db-subtitle">{dayLabel(locale, date, today)}</h2>}
          <TaskRows items={tasks} showProject />
        </div>
      ))}
    </>
  )
}
