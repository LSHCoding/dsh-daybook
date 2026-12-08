// 项目页（需求 T-01、R-05；V0.1.1 方案 A「原生精修」）：
// 单行不折行工具栏（可点改色圆点 + 点击就地改名标题 + AI 入口 + 记一条 + 时间线抽屉开关 + 更多菜单）；
// 单行项目色左边框引言意图条（点击就地编辑）；
// 现代原生任务行（左侧圆形状态勾选框、主文字色标题、非零计划/专注摘要与截止提示、悬停专注按钮）；
// 右侧时间线默认收进抽屉按钮，展开时可按类型筛选，900px 窄窗以浮层抽屉叠放不挤压任务区。

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Project, ProjectDetail, TaskListItem, TaskStatus, TimelineItem } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dateTimeLabel, dueText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { formatShortcut, CAPTURE_SHORTCUTS, matchesShortcut } from '../../shortcuts.ts'
import { Icon, type IconName } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { AiEntryButton, CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { ProjectColorSwatches } from '../ProjectColorPicker.tsx'
import { useSetTaskStatus } from '../task/use-task-status.ts'

type TimelineFilter = 'all' | TimelineItem['kind']
const FILTERS: TimelineFilter[] = ['all', 'session', 'entry', 'conversation', 'review']
const STATUS_ORDER: TaskStatus[] = ['doing', 'todo', 'done']
const STATUS_ICONS: Record<TaskStatus, IconName> = { todo: 'ring', doing: 'half', done: 'done' }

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
  const collapsed = useMain(state => state.sideCollapsed)
  const timelineBodyId = useId()
  const [editingIntent, setEditingIntent] = useState(false)
  const { project } = detail
  const archived = project.archivedAt !== null
  const active = detail.tasks.filter(item => item.task.archivedAt === null)
  const archivedTasks = detail.tasks.filter(item => item.task.archivedAt !== null)
  const [showArchived, setShowArchived] = useState(false)
  const openTask = ({ task }: TaskListItem): void => {
    controller.openTaskDetails(task.id, task.title)
  }

  return (
    <div className={`db-page db-project-stage ${colorClass(project.color)}`}>
      <div className="db-project-top">
        <ProjectHeader
          project={project}
          tasks={detail.tasks}
          timelineCount={detail.timeline.length}
          timelineCollapsed={collapsed}
          timelineBodyId={timelineBodyId}
          duplicateName={detail.duplicateName}
          onEditIntent={() => {
            setEditingIntent(true)
          }}
        />
        {archived ? <p className="db-notice" role="note">{t('project.archivedNotice')}</p> : null}
      </div>
      <div className="db-project-body">
        <section className="db-page-main db-project-main" aria-labelledby="db-project-title">
          <IntentBar project={project} editing={editingIntent} onEditingChange={setEditingIntent} />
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
            {active.length === 0
              ? <p className="db-empty db-empty-small">{t('projectTasks.empty')}</p>
              : STATUS_ORDER.map((status) => {
                const items = active.filter(item => item.task.status === status)
                if (items.length === 0) return null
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
        {collapsed ? null : <TimelineDrawer bodyId={timelineBodyId} items={detail.timeline} />}
      </div>
    </div>
  )
}

interface ProjectHeaderProps {
  project: Project
  tasks: readonly TaskListItem[]
  timelineCount: number
  timelineCollapsed: boolean
  timelineBodyId: string
  duplicateName: boolean
  onEditIntent: () => void
}

function ProjectHeader({
  project, tasks, timelineCount, timelineCollapsed, timelineBodyId, duplicateName, onEditIntent,
}: ProjectHeaderProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [renaming, setRenaming] = useState(false)
  const [colorOpen, setColorOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [name, setName] = useState(project.name)
  const [error, setError] = useState<string | null>(null)
  const settled = useRef(false)
  const archived = project.archivedAt !== null
  const timelineToggleLabel = timelineCollapsed ? t('project.timeline.expand') : t('project.timeline.collapse')

  const startRename = (): void => {
    settled.current = false
    setName(project.name)
    setError(null)
    setRenaming(true)
  }

  const saveRename = async (): Promise<void> => {
    if (settled.current) return
    const trimmed = name.trim()
    if (trimmed === '') {
      setError(describeError(locale, { code: 'daybook/project/name-required' }))
      return
    }
    settled.current = true
    if (trimmed === project.name) {
      setRenaming(false)
      setError(null)
      return
    }
    try {
      await controller.api.call('projects.update', { id: project.id, name: trimmed })
      controller.bump(['projects'])
      setRenaming(false)
      setError(null)
    } catch (failure: unknown) {
      settled.current = false
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  const onRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      run(saveRename())
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      settled.current = true
      setRenaming(false)
      setName(project.name)
      setError(null)
    }
  }

  const changeColor = async (nextColor: number | null): Promise<void> => {
    setColorOpen(false)
    if (nextColor === null || nextColor === project.color) return
    try {
      await controller.api.call('projects.update', { id: project.id, color: nextColor })
      controller.bump(['projects'])
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const archive = async (): Promise<void> => {
    setMoreOpen(false)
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
    setMoreOpen(false)
    try {
      await controller.api.call('projects.unarchive', { id: project.id })
      controller.bump(['projects', 'tasks'])
      controller.toast(t('common.unarchived'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  return (
    <div className="db-project-head-wrap">
      <div className="db-toolbar db-project-toolbar">
        <Popover
          open={colorOpen}
          onClose={() => {
            setColorOpen(false)
          }}
          label={t('project.color')}
          className="db-popover-swatches"
          trigger={(
            <button
              type="button"
              className="db-color-trigger"
              aria-label={t('project.color')}
              title={t('project.color')}
              aria-haspopup="dialog"
              aria-expanded={colorOpen}
              onClick={() => {
                setColorOpen(value => !value)
              }}
            >
              <span className={`db-dot ${colorClass(project.color)}`} aria-hidden="true" />
            </button>
          )}
        >
          <div className="db-menu-section-label">{t('project.color')}</div>
          <ProjectColorSwatches
            color={project.color}
            autoFocusSelected
            onChange={(nextColor) => {
              run(changeColor(nextColor))
            }}
          />
        </Popover>

        {renaming
          ? (
            <div className="db-project-title-edit">
              <input
                className="db-input db-project-title-input"
                id="db-project-title"
                aria-label={t('project.form.name')}
                value={name}
                autoFocus
                onChange={(event) => {
                  setName(event.target.value)
                  setError(null)
                }}
                onKeyDown={onRenameKeyDown}
                onBlur={() => {
                  run(saveRename())
                }}
              />
            </div>
          )
          : (
            <h1 className="db-toolbar-title db-project-title-heading" id="db-project-title">
              <button
                type="button"
                className="db-project-title-btn"
                title={t('task.titleHint')}
                onClick={startRename}
              >
                {project.name}
              </button>
            </h1>
          )}
        {duplicateName ? <span className="db-marker">{t('project.duplicateName')}</span> : null}
        {archived ? <span className="db-marker">{t('projects.archivedBadge')}</span> : null}
        <span className="db-spacer" />

        {/* 两个 AI 入口挨着：不可用的说明只在后一个旁边显示一次（读屏照样能读到各自的说明，10.11）。 */}
        <CoachButton scope={{ kind: 'project', projectId: project.id }} label={project.name} hintVisible={false} />
        <AiEntryButton
          text={t('project.review')}
          onOpen={() => {
            controller.openReviewComposer({ scope: { kind: 'project', projectId: project.id }, label: project.name })
          }}
        />
        <button
          type="button"
          className="db-button"
          onClick={() => {
            controller.openComposer({ target: { kind: 'project', id: project.id }, label: project.name, allowChange: false })
          }}
        >
          <Icon name="plus" />
          {t('project.addEntry')}
        </button>
        <button
          type="button"
          className="db-button"
          data-active={!timelineCollapsed || undefined}
          aria-label={timelineToggleLabel}
          title={timelineToggleLabel}
          aria-expanded={!timelineCollapsed}
          aria-controls={timelineCollapsed ? undefined : timelineBodyId}
          onClick={() => {
            controller.toggleSide()
          }}
        >
          <Icon name="sidebar" />
          <span>{t('project.timeline')}</span>
          {timelineCount > 0 ? <span className="db-button-badge">{timelineCount}</span> : null}
        </button>

        <Popover
          open={moreOpen}
          onClose={() => {
            setMoreOpen(false)
          }}
          label={t('project.more')}
          role="menu"
          alignEnd
          className="db-popover-menu"
          trigger={(
            <button
              type="button"
              className="db-icon-button"
              aria-label={t('project.more')}
              title={t('project.more')}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => {
                setMoreOpen(value => !value)
              }}
            >
              <Icon name="more" />
            </button>
          )}
        >
          <button
            type="button"
            className="db-menu-item"
            role="menuitem"
            onClick={() => {
              setMoreOpen(false)
              startRename()
            }}
          >
            <Icon name="pencil" />
            {t('project.rename')}
          </button>
          <button
            type="button"
            className="db-menu-item"
            role="menuitem"
            onClick={() => {
              setMoreOpen(false)
              onEditIntent()
            }}
          >
            <Icon name="pencil" />
            {t('project.editIntent')}
          </button>
          <div className="db-menu-sep" role="separator" />
          <button
            type="button"
            className="db-menu-item"
            role="menuitem"
            onClick={() => {
              run(archived ? unarchive() : archive())
            }}
          >
            <Icon name="archive" />
            {archived ? t('project.unarchive') : t('project.archive')}
          </button>
        </Popover>
      </div>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </div>
  )
}

function IntentBar({ project, editing, onEditingChange }: {
  project: Project
  editing: boolean
  onEditingChange: (editing: boolean) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const [intent, setIntent] = useState(project.intent)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (editing) {
      setIntent(project.intent)
      setError(null)
    }
  }, [editing, project.intent])

  const save = async (): Promise<void> => {
    try {
      await controller.api.call('projects.update', { id: project.id, intent })
      controller.bump(['projects'])
      onEditingChange(false)
      setError(null)
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  if (editing) {
    return (
      <section className="db-intent-edit" aria-label={t('project.intent')}>
        <textarea
          className="db-textarea"
          rows={3}
          aria-label={t('project.form.intent')}
          placeholder={t('project.form.intent')}
          value={intent}
          autoFocus
          onChange={(event) => {
            setIntent(event.target.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return
            if (matchesShortcut(event, CAPTURE_SHORTCUTS.save, platform)) {
              event.preventDefault()
              run(save())
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onEditingChange(false)
              setError(null)
            }
          }}
        />
        <div className="db-intent-edit-foot">
          <span className="db-hint">{t('task.descriptionHint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })}</span>
          <span className="db-spacer" />
          <button
            type="button"
            className="db-button db-button-small"
            onClick={() => {
              onEditingChange(false)
              setError(null)
            }}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="db-button db-button-small db-button-primary"
            onClick={() => {
              run(save())
            }}
          >
            {t('common.save')}
          </button>
        </div>
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </section>
    )
  }

  return (
    <button
      type="button"
      className={`db-intent-bar${project.intent === '' ? ' db-intent-bar-empty' : ''}`}
      aria-label={`${t('project.intent')}：${project.intent === '' ? t('project.intentEmpty') : project.intent}`}
      title={project.intent === '' ? t('project.editIntent') : project.intent}
      onClick={() => {
        onEditingChange(true)
      }}
    >
      <span className="db-intent-text">{project.intent === '' ? t('project.intentEmpty') : project.intent}</span>
      <Icon name="pencil" className="db-intent-edit-icon" />
    </button>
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

/** 现代原生任务列表行：圆形状态勾选框、主文字色标题、非零计划/专注摘要与截止提示、悬停专注按钮（进行中会话常驻状态标记）。 */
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
  const setStatus = useSetTaskStatus()
  if (items.length === 0) return <p className="db-empty db-empty-small">{t('common.empty')}</p>

  return (
    <ul className="db-task-rows">
      {items.map((item) => {
        const { task } = item
        const done = task.status === 'done'
        const readOnly = task.archivedAt !== null || item.projectArchived
        const running = current !== null && current.session.taskId === task.id
        const dueToday = !done && task.dueDate !== null && item.daysUntilDue === 0
        const summaryParts: string[] = []
        if (item.plannedCount > 0) summaryParts.push(t('task.comparePlanned', { count: item.plannedCount }))
        if (item.actualCount > 0) summaryParts.push(t('task.compareActual', { count: item.actualCount }))
        return (
          <li key={task.id} className={`db-task-row ${colorClass(item.projectColor)}`} data-done={done || undefined}>
            <button
              type="button"
              className="db-task-row-check"
              role="checkbox"
              aria-checked={done}
              aria-label={t('task.doneCheckItem', { title: task.title })}
              data-status={task.status}
              disabled={readOnly}
              onClick={() => {
                setStatus(task.id, done ? 'todo' : 'done')
              }}
            >
              <Icon name={STATUS_ICONS[task.status]} />
            </button>
            <button
              type="button"
              className="db-task-row-title"
              aria-haspopup={onOpenTask === undefined ? undefined : 'dialog'}
              onClick={() => {
                if (onOpenTask !== undefined) onOpenTask(item)
                else controller.navigate({ name: 'task', id: task.id })
              }}
            >
              {task.title}
            </button>
            <span className="db-task-row-meta">
              {task.source === 'ai' ? <span className="db-marker db-marker-ai" title={t('task.aiSource')}>{t('calendar.aiMarker')}</span> : null}
              {showProject === true && item.projectName !== null ? (
                <span className="db-task-row-project">
                  <span className={`db-dot ${colorClass(item.projectColor)}`} aria-hidden="true" />
                  <span>{item.projectName}</span>
                </span>
              ) : null}
              {summaryParts.length === 0 ? null : <span className="db-task-row-summary">{summaryParts.join(' · ')}</span>}
              {task.dueDate === null
                ? null
                : (
                  <span
                    className="db-task-row-due"
                    data-tone={item.overdue ? 'overdue' : dueToday ? 'today' : undefined}
                  >
                    {dueText(locale, task.dueDate, today, done)}
                  </span>
                )}
              {item.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
              {item.hasOpenSession ? <span className="db-live" data-state="running">{t('task.hasSession')}</span> : null}
              {done || task.archivedAt !== null || running
                ? null
                : (
                  <button
                    type="button"
                    className="db-button db-button-small db-task-row-focus"
                    onClick={() => {
                      run(controller.startSession(task.id))
                    }}
                  >
                    <Icon name="play" />
                    {t('session.start')}
                  </button>
                )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/** 项目页右侧可折叠的时间线抽屉（9.4）。 */
function TimelineDrawer({ bodyId, items }: { bodyId: string; items: readonly TimelineItem[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const collapseLabel = t('project.timeline.collapse')
  return (
    <aside className="db-side db-project-drawer" aria-labelledby="db-project-timeline">
      <div className="db-side-head">
        <h2 className="db-side-title" id="db-project-timeline">{t('project.timeline')}</h2>
        <button
          type="button"
          className="db-icon-button"
          aria-label={collapseLabel}
          title={collapseLabel}
          onClick={() => {
            controller.toggleSide()
          }}
        >
          <Icon name="close" />
        </button>
      </div>
      <TimelineBody id={bodyId} items={items} filter={filter} onFilter={setFilter} />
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
