// 项目页（需求 T-01、R-05）：意图文本；任务按待办 / 进行中 / 已完成分组，已归档的默认折叠；
// 本项目的时间线（会话、记录、对话、复盘按时间倒序，可按类型筛选；右侧栏可以收起，9.4；对话带状态和「在 dsh 里打开」）；
// 「和教练聊」打开范围与材料预览（X-01）；「生成复盘」打开新建复盘的面板（10.7）；
// 归档 / 取消归档（提示会一起隐藏的未完成任务数）。
// 归档不级联删除任何东西，历史复盘、对话记录仍能进入它（AT-27）。

import { useEffect, useId, useState, type ReactElement } from 'react'
import { formatDuration, taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Project, ProjectDetail, TaskListItem, TaskStatus, TimelineItem } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, dateTimeLabel, dueText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { AiEntryButton, CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { ProjectColorPicker } from '../ProjectColorPicker.tsx'

type TimelineFilter = 'all' | TimelineItem['kind']
const FILTERS: TimelineFilter[] = ['all', 'session', 'entry', 'conversation', 'review']
const STATUS_ORDER: TaskStatus[] = ['todo', 'doing', 'done']

export function ProjectPage({ id }: { id: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const detail = useQuery('projects.get', { id }, ['projects', 'tasks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data

  useEffect(() => {
    if (data !== null) controller.setContextLabel({ kind: 'project', id }, data.project.name)
  }, [controller, data, id])

  if (data === null) {
    return (
      <div className="db-page db-page-padded">
        {detail.error === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
      </div>
    )
  }
  return <ProjectView detail={data} />
}

function ProjectView({ detail }: { detail: ProjectDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const { project } = detail
  const archived = project.archivedAt !== null
  const active = detail.tasks.filter(item => item.task.archivedAt === null)
  const archivedTasks = detail.tasks.filter(item => item.task.archivedAt !== null)
  const [showArchived, setShowArchived] = useState(false)
  const openTask = ({ task }: TaskListItem): void => {
    controller.openTaskDetails(task.id, task.title)
  }

  return (
    <div className="db-page db-page-split">
      <section className="db-page-main db-page-padded" aria-labelledby="db-project-title">
        <ProjectHeader project={project} tasks={detail.tasks} duplicateName={detail.duplicateName} />
        {archived ? <p className="db-notice" role="note">{t('project.archivedNotice')}</p> : null}
        <IntentSection project={project} />
        <section className="db-section" aria-labelledby="db-project-tasks">
          <div className="db-section-head">
            <h2 className="db-section-title" id="db-project-tasks">{t('project.tasks')}</h2>
            <button
              type="button"
              className="db-button"
              disabled={archived}
              onClick={() => {
                controller.openTaskForm({ projectId: project.id, selectAfterCreate: false })
              }}
            >
              <Icon name="plus" />
              {t('project.newTask')}
            </button>
          </div>
          {STATUS_ORDER.map((status) => {
            const items = active.filter(item => item.task.status === status)
            return <TaskGroup key={status} status={status} items={items} onOpenTask={openTask} />
          })}
          {archivedTasks.length === 0
            ? null
            : (
              <div className="db-collapsible">
                <button
                  type="button"
                  className="db-link"
                  aria-expanded={showArchived}
                  onClick={() => {
                    setShowArchived(value => !value)
                  }}
                >
                  <Icon name={showArchived ? 'chevron-down' : 'chevron-right'} />
                  {t('project.archivedTasks', { count: archivedTasks.length })}
                </button>
                {showArchived ? <TaskRows items={archivedTasks} onOpenTask={openTask} /> : null}
              </div>
            )}
        </section>
      </section>
      <Timeline items={detail.timeline} />
    </div>
  )
}

interface ProjectHeaderProps {
  project: Project
  tasks: readonly TaskListItem[]
  duplicateName: boolean
}

function ProjectHeader({ project, tasks, duplicateName }: ProjectHeaderProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [renaming, setRenaming] = useState(false)
  const [choosingColor, setChoosingColor] = useState(false)
  const [name, setName] = useState(project.name)
  const [error, setError] = useState<string | null>(null)
  const archived = project.archivedAt !== null

  const rename = async (): Promise<void> => {
    if (name.trim() === '') {
      setError(describeError(locale, { code: 'daybook/project/name-required' }))
      return
    }
    try {
      await controller.api.call('projects.update', { id: project.id, name: name.trim() })
      controller.bump(['projects'])
      setRenaming(false)
      setError(null)
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  const archive = async (): Promise<void> => {
    // 归档含未完成任务的项目：提示数量，归档后这些任务一起从日常列表隐藏，状态不变（T-01）。
    const unfinished = tasks.filter(item => item.task.status !== 'done' && item.task.archivedAt === null).length
    const choice = await controller.confirm({
      title: t('project.archive.title', { name: project.name }),
      message: t('project.archive.message', { count: unfinished }),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'archive', label: t('project.archive'), tone: 'primary' }],
      defaultButton: 'archive',
      cancelButton: 'cancel',
    })
    if (choice !== 'archive') return
    try {
      const result = await controller.api.call('projects.archive', { id: project.id })
      controller.bump(['projects', 'tasks'])
      controller.toast(t('project.archived', { count: result.hiddenTaskCount }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const unarchive = async (): Promise<void> => {
    try {
      await controller.api.call('projects.unarchive', { id: project.id })
      controller.bump(['projects', 'tasks'])
      controller.toast(t('common.unarchived'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  return (
    <div className="db-toolbar">
      <span className={`db-dot ${colorClass(project.color)}`} aria-hidden="true" />
      {renaming
        ? (
          <form
            className="db-inline-form"
            onSubmit={(event) => {
              event.preventDefault()
              run(rename())
            }}
          >
            <input
              className="db-input"
              aria-label={t('project.form.name')}
              value={name}
              autoFocus
              onChange={(event) => {
                setName(event.target.value)
              }}
            />
            <button type="submit" className="db-button db-button-primary">{t('common.save')}</button>
            <button
              type="button"
              className="db-button"
              onClick={() => {
                setRenaming(false)
                setName(project.name)
                setError(null)
              }}
            >
              {t('common.cancel')}
            </button>
          </form>
        )
        : <h1 className="db-toolbar-title" id="db-project-title">{project.name}</h1>}
      {duplicateName ? <span className="db-marker">{t('project.duplicateName')}</span> : null}
      {archived ? <span className="db-marker">{t('projects.archivedBadge')}</span> : null}
      <span className="db-spacer" />
      {/* 两个 AI 入口挨着：不可用的说明只在后一个旁边显示一次（读屏照样能读到各自的说明）。 */}
      <CoachButton scope={{ kind: 'project', projectId: project.id }} label={project.name} hintVisible={false} />
      {/* 项目页「生成复盘」（design-spec 10.7）：打开新建复盘的面板，范围预先选好这个项目，可以改成项目 + 日期范围。 */}
      <AiEntryButton
        text={t('project.review')}
        onOpen={() => {
          controller.openReviewComposer({ scope: { kind: 'project', projectId: project.id }, label: project.name })
        }}
      />
      {renaming
        ? null
        : (
          <button
            type="button"
            className="db-button"
            onClick={() => {
              setName(project.name)
              setRenaming(true)
            }}
          >
            {t('project.rename')}
          </button>
        )}
      <button type="button" className="db-button" onClick={() => {
        setChoosingColor(true)
      }}>
        {t('project.color')}
      </button>
      {choosingColor ? <ProjectColorDialog project={project} onClose={() => {
        setChoosingColor(false)
      }} /> : null}
      <button
        type="button"
        className="db-button"
        onClick={() => {
          controller.openComposer({ target: { kind: 'project', id: project.id }, label: project.name, allowChange: false })
        }}
      >
        {t('project.addEntry')}
      </button>
      <button
        type="button"
        className="db-button"
        onClick={() => {
          run(archived ? unarchive() : archive())
        }}
      >
        {archived ? t('project.unarchive') : t('project.archive')}
      </button>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </div>
  )
}

function ProjectColorDialog({ project, onClose }: { project: Project; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [color, setColor] = useState<number | null>(project.color)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const close = (): void => {
    if (!saving) onClose()
  }
  const save = async (): Promise<void> => {
    if (saving || color === null) return
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('projects.update', { id: project.id, color })
      controller.bump(['projects'])
      onClose()
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
      setSaving(false)
    }
  }

  return (
    <Modal
      title={t('project.color')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" onClick={close} disabled={saving}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            onClick={() => {
              run(save())
            }}
            disabled={saving || color === project.color}
          >{t('common.save')}</button>
        </>
      )}
    >
      <ProjectColorPicker color={color} onChange={setColor} disabled={saving} />
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </Modal>
  )
}

function IntentSection({ project }: { project: Project }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [editing, setEditing] = useState(false)
  const [intent, setIntent] = useState(project.intent)
  const [error, setError] = useState<string | null>(null)

  const save = async (): Promise<void> => {
    try {
      await controller.api.call('projects.update', { id: project.id, intent })
      controller.bump(['projects'])
      setEditing(false)
      setError(null)
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  return (
    <section className="db-section" aria-labelledby="db-project-intent">
      <div className="db-section-head">
        <h2 className="db-section-title" id="db-project-intent">{t('project.intent')}</h2>
        {editing
          ? null
          : (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                setIntent(project.intent)
                setEditing(true)
              }}
            >
              {t('project.editIntent')}
            </button>
          )}
      </div>
      {editing
        ? (
          <div className="db-form">
            <textarea
              className="db-textarea"
              rows={4}
              aria-label={t('project.form.intent')}
              value={intent}
              autoFocus
              onChange={(event) => {
                setIntent(event.target.value)
              }}
            />
            <div className="db-row">
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  setEditing(false)
                  setError(null)
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="db-button db-button-primary"
                onClick={() => {
                  run(save())
                }}
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        )
        : <p className={project.intent === '' ? 'db-muted' : 'db-prewrap'}>{project.intent === '' ? t('project.intentEmpty') : project.intent}</p>}
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </section>
  )
}

function TaskGroup({ status, items, onOpenTask }: {
  status: TaskStatus
  items: readonly TaskListItem[]
  onOpenTask: (item: TaskListItem) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  return (
    <div className="db-task-group">
      <h3 className="db-subtitle">{t('project.group', { status: taskStatusName(locale, status), count: items.length })}</h3>
      <TaskRows items={items} onOpenTask={onOpenTask} />
    </div>
  )
}

/** 任务列表的行：标题、截止日期（剩余天数或已过期）、计划与实际次数；可开始计时（R-01）。 */
export function TaskRows({ items, showProject, onOpenTask }: {
  items: readonly TaskListItem[]
  showProject?: boolean
  onOpenTask?: (item: TaskListItem) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const current = useMain(state => state.current)
  if (items.length === 0) return <p className="db-empty db-empty-small">{t('common.empty')}</p>
  return (
    <ul className="db-task-rows">
      {items.map((item) => {
        const running = current !== null && current.session.taskId === item.task.id
        return (
          <li key={item.task.id} className="db-task-row">
            <button
              type="button"
              className="db-link db-task-row-title"
              aria-haspopup={onOpenTask === undefined ? undefined : 'dialog'}
              onClick={() => {
                if (onOpenTask !== undefined) onOpenTask(item)
                else controller.navigate({ name: 'task', id: item.task.id })
              }}
            >
              {item.task.title}
            </button>
            {showProject === true && item.projectName !== null ? (
              <span className="db-muted db-row">
                <span className={`db-dot ${colorClass(item.projectColor)}`} aria-hidden="true" />
                {item.projectName}
              </span>
            ) : null}
            {item.task.dueDate === null
              ? null
              : <span className={item.overdue ? 'db-warn-text' : 'db-muted'}>{dueText(locale, item.task.dueDate, today, item.task.status === 'done')}</span>}
            {item.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
            <span className="db-muted">{t('task.compare', { planned: item.plannedCount, actual: item.actualCount })}</span>
            {item.hasOpenSession ? <span className="db-marker">{t('task.hasSession')}</span> : null}
            {item.task.status === 'done' || item.task.archivedAt !== null || running
              ? null
              : (
                <button
                  type="button"
                  className="db-button db-button-small"
                  onClick={() => {
                    run(controller.startSession(item.task.id))
                  }}
                >
                  <Icon name="play" />
                  {t('session.start')}
                </button>
              )}
          </li>
        )
      })}
    </ul>
  )
}

/** 项目页右侧的时间线（可以收起，9.4）。筛选放在这里：收起再展开时还是原来的筛选。 */
function Timeline({ items }: { items: readonly TimelineItem[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const collapsed = useMain(state => state.sideCollapsed)
  const bodyId = useId()
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const toggleLabel = collapsed ? t('project.timeline.expand') : t('project.timeline.collapse')
  return (
    <aside className={`db-side db-side-wide${collapsed ? ' db-side-collapsed' : ''}`} aria-labelledby="db-project-timeline">
      <div className="db-side-head">
        {/* 收起时标题只留给读屏（侧栏仍以它命名），按钮还是同一个元素，切换后焦点留在上面。 */}
        <h2 className={collapsed ? 'db-sr-only' : 'db-side-title'} id="db-project-timeline">{t('project.timeline')}</h2>
        <button
          type="button"
          className="db-icon-button"
          aria-expanded={!collapsed}
          aria-controls={collapsed ? undefined : bodyId}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={() => {
            controller.toggleSide()
          }}
        >
          <Icon name={collapsed ? 'left' : 'right'} />
        </button>
      </div>
      {collapsed ? null : <TimelineBody id={bodyId} items={items} filter={filter} onFilter={setFilter} />}
    </aside>
  )
}

interface TimelineBodyProps {
  id: string
  items: readonly TimelineItem[]
  filter: TimelineFilter
  onFilter: (filter: TimelineFilter) => void
}

function TimelineBody({ id, items, filter, onFilter: setFilter }: TimelineBodyProps): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const visible = items.filter(item => filter === 'all' || item.kind === filter)
  const filterLabel = (value: TimelineFilter): string => {
    switch (value) {
      case 'all': return t('project.filter.all')
      case 'session': return t('project.filter.session')
      case 'entry': return t('project.filter.entry')
      case 'conversation': return t('project.filter.conversation')
      case 'review': return t('project.filter.review')
      default: return value
    }
  }
  return (
    <div className="db-side-body" id={id}>
      <div className="db-filter" role="group" aria-label={t('project.timeline')}>
        {FILTERS.map(value => (
          <button
            key={value}
            type="button"
            className="db-chip"
            aria-pressed={filter === value}
            onClick={() => {
              setFilter(value)
            }}
          >
            {filterLabel(value)}
          </button>
        ))}
      </div>
      {visible.length === 0 ? <p className="db-empty">{t('project.timelineEmpty')}</p> : null}
      <ul className="db-timeline">
        {visible.map((item) => {
          if (item.kind === 'entry') {
            return (
              <li key={`entry:${item.entry.entry.id}`} className="db-timeline-item">
                <EntryList entries={[item.entry]} showTarget />
              </li>
            )
          }
          if (item.kind === 'session') return <TimelineSessionRow key={`session:${item.session.id}`} item={item} />
          if (item.kind === 'conversation') {
            return (
              <li key={`conversation:${item.conversation.id}`} className="db-timeline-item db-timeline-meta">
                <ConversationRow conversation={item.conversation} />
              </li>
            )
          }
          return (
            <li key={`review:${item.review.id}`} className="db-timeline-item db-timeline-meta">
              <time>{dateTimeLabel(item.at, tz, today)}</time>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  controller.navigate({ name: 'review', id: item.review.id })
                }}
              >
                {t('timeline.review', { scope: item.review.scopeLabel })}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * 时间线上的一条会话。主窗口关闭只是隐藏，这一页可能一直开着，时长要跟着走。计时器放在这一行、只有运行中的才开：
 * 整条时间线不用每 30 秒重渲染（N-01），暂停、结束、待核对的时长本来也不随时间变。
 * 挂载之后才开始或恢复的会话，间隔从 null 变成 30 秒时 useNow 会马上取一次当前时间。
 */
function TimelineSessionRow({ item }: { item: Extract<TimelineItem, { kind: 'session' }> }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { session } = item
  const { taskId } = session
  const now = useNow(session.status === 'running' && !session.reconcilePending ? 30_000 : null)
  if (taskId === null) return null
  return (
    <li className="db-timeline-item db-timeline-meta">
      <time>{dateTimeLabel(item.at, tz, today)}</time>
      <button
        type="button"
        className="db-link"
        aria-haspopup="dialog"
        onClick={() => {
          controller.openTaskDetails(taskId, item.taskTitle)
        }}
      >
        {t('timeline.session', { task: item.taskTitle, duration: formatDuration(locale, sessionElapsed(session, now)) })}
      </button>
    </li>
  )
}
