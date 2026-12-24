// 项目页（V0.1.2 spec 5.4，方向 D「纸面」）：
// 页头是文件夹面包屑（或「‹ 返回」）加右侧动作（和教练聊、记一条、时间线、⋯）；正文是一根居中的栏：
// 色点 + 名称（点一下就地改名）、意图（点一下就地编辑）、项目概况、按状态分组的任务行、最近；
// 时间线是右侧整高的栏（紧凑档是盖在内容上的抽屉），过滤改成一个选择型按钮 + 菜单；
// V0.1.7 起从上到下是未来到过去，「现在」是一条横穿面板的蓝线（划分规则在 project/timeline-split.ts）。
// V0.1.5：任务分组之后是「笔记」一组；宽窗口下点任务、笔记在项目内容和时间线之间的详情栏里打开（project/DetailPane.tsx），
// 紧凑档没有这一栏，任务和笔记都用 Sheet。

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type RefObject } from 'react'
import { formatDuration, sessionName, taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { Project, ProjectDetail, TaskStatus, TimelineItem, TimelineTask } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import { clockText, colorClass, endTimeText, timelineDay, timelineTime } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, MAIN_SHORTCUTS, matchesShortcut } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { useResizableWidth } from '../../ui/use-resizable-width.ts'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { useBack, useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { ProjectColorSwatches } from '../ProjectColorPicker.tsx'
import { DetailPane } from '../project/DetailPane.tsx'
import { NoteGroup } from '../project/NoteRows.tsx'
import { ProjectIcon } from '../project/ProjectIcon.tsx'
import { ProjectSummary } from '../project/ProjectSummary.tsx'
import { RecentTimeline } from '../project/RecentTimeline.tsx'
import {
  recentItems, splitChanges, splitTimeline, TIMELINE_FILTERS, viewTimeline, type TimelineFilter, type TimelineLive, type TimelineSplit,
} from '../project/timeline-split.ts'
import { AddTaskRow, CollapsedRows, TaskGroup, TaskListBody } from '../project/TaskRows.tsx'
import { useCompact } from '../project/use-compact.ts'
import { archiveProjectFlow } from '../projects/project-actions.tsx'

const STATUS_ORDER: TaskStatus[] = ['doing', 'todo', 'done']

export function ProjectPage({ id }: { id: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const detail = useQuery('projects.get', { id }, ['projects', 'tasks', 'blocks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data

  useEffect(() => {
    if (data !== null) controller.setContextLabel({ kind: 'project', id }, data.project.name, data.project.archivedAt !== null)
  }, [controller, data, id])

  if (data === null) {
    return (
      <>
        <PageHead column back={back} crumb={null} />
        <div className="db-page-scroll">
          <div className="db-list-page db-col">
            {detail.error === null
              ? <p className="db-doc-sub">{t('common.loading')}</p>
              : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
          </div>
        </div>
      </>
    )
  }
  return <ProjectView detail={data} />
}

function ProjectView({ detail }: { detail: ProjectDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const collapsed = useMain(state => state.sideCollapsed)
  const pane = useMain(state => state.projectPane)
  const compact = useCompact()
  const timelineId = useId()
  const main = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const refocusToggle = useRef(false)
  const [editingIntent, setEditingIntent] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [colorOpen, setColorOpen] = useState(false)
  const [addingFirst, setAddingFirst] = useState(false)
  // 第一条建好后空状态换成「待办」分组，输入框随之换成分组尾的那个：它新挂载时按 addingFirst 直接打开并聚焦，
  // 用户才能接着写下一条。挂载之后清掉，免得分组以后重新出现时又自己打开。
  const hasActive = detail.tasks.some(item => item.task.archivedAt === null)
  useEffect(() => {
    if (hasActive) setAddingFirst(false)
  }, [hasActive])
  const { project } = detail
  const archived = project.archivedAt !== null
  const open = !collapsed
  // 窗口跨过 1080 断点时按新档位重新适配时间线栏（变窄收起、变宽回到记下的选择）。fitted 是上一次适配过的档位：
  // 变窄的那一拍 compact 已经是 true 而栏还开着，不把它当抽屉处理，免得盖住正文、抢走焦点。
  const [fitted, setFitted] = useState(compact)
  const compactOpen = compact && open && fitted === compact
  const active = detail.tasks.filter(item => item.task.archivedAt === null)
  const archivedTasks = detail.tasks.filter(item => item.task.archivedAt !== null)
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const folder = (folders.data ?? []).find(value => value.id === project.folderId)
  const toggleLabel = open ? t('project.timeline.collapse') : t('project.timeline.expand')

  useLayoutEffect(() => {
    if (fitted === compact) return
    controller.fitSideToWindow(compact)
    setFitted(compact)
  }, [compact, fitted, controller])

  // 紧凑档抽屉盖在内容上：被盖住的整块（连页头）inert，Tab 直接进抽屉。
  useEffect(() => {
    const element = main.current
    if (element === null) return undefined
    element.inert = compactOpen
    return () => {
      element.inert = false
    }
  }, [compactOpen])

  useEffect(() => {
    if (open || !refocusToggle.current) return
    refocusToggle.current = false
    toggle.current?.focus()
  }, [open])

  useEffect(() => {
    if (!compactOpen) return undefined
    // 点抽屉外面只关闭，这一下不触发下面的东西（下面的内容已经 inert）。
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest('.db-timeline') === null && target.closest('.db-popover') === null) {
        refocusToggle.current = true
        controller.toggleSide()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [compactOpen, controller])

  const closeTimeline = (): void => {
    refocusToggle.current = true
    controller.toggleSide()
  }
  const openTimeline = (): void => {
    if (collapsed) controller.toggleSide()
  }

  // 页头的数字、时间线栏和「最近」用同一份划分。每分钟核对一次，有块开始或结束时才重新划分、重渲染（N-01），
  // 时刻和计时的走字由蓝线自己刷新（TimelineNow）。划分用取数那一刻的时间：tick 平时停在旧值。
  const today = useToday()
  const tick = useNow(60_000, (from, to) => splitChanges(detail.timeline, from, to))
  const timeline = useMemo(() => splitTimeline(detail.timeline, controller.now(), today), [controller, detail.timeline, tick, today])

  const stateName = (status: TaskStatus): string => taskStatusName(locale, status)

  // 详情栏只在宽窗口出现。窗口变窄时栏里的任务改到 Sheet 里接着看（笔记的 Sheet 由 TaskDetailsHost 按同一个档位画）。
  const paneShown = pane !== null && !compact
  useEffect(() => {
    if (!compact || pane?.kind !== 'task') return
    controller.closeProjectPane(pane.id)
    // 上面已经叠着另一个 Sheet（宽窗口时从时间线等处打开的任务）：只收栏，不把用户正在看的 Sheet 顶掉。
    if (controller.state.taskDialog === null) controller.openTaskDetails(pane.id, pane.label)
  }, [compact, pane, controller])

  /**
   * 关掉详情栏。焦点在栏里时（Esc、点 ×）还给列表里对应的那一行，不掉到 body；列表里没画这一行时
   * （从时间线打开的已归档任务，「已归档」分组收着）还给时间线上的那一条，再没有就给页头的时间线按钮。
   */
  const closePane = (): void => {
    const current = controller.state.projectPane
    if (current === null) return
    const active = document.activeElement
    if (active !== null && active.closest('.db-detail-pane') !== null) {
      const key = current.kind === 'task' ? `row:${current.id}` : `note:${current.id}`
      const row = [...document.querySelectorAll<HTMLElement>('[data-fk]')].find(element => element.dataset.fk === key)
      // 先挪焦点再关栏：编辑框先失焦，没存上的说明、正文立即补存。
      const target = row ?? document.querySelector<HTMLElement>(`[data-tl="task:${current.id}"] button`) ?? toggle.current
      target?.focus()
    }
    controller.closeProjectPane(current.id)
  }
  const openTask = compact
    ? undefined
    : ({ task }: { task: TimelineTask }): void => {
      controller.openProjectPane({ kind: 'task', id: task.id, label: task.title })
    }
  const selectedTask = paneShown && pane.kind === 'task' ? pane.id : null
  const taskRowProps = openTask === undefined ? { selectedId: selectedTask } : { onOpen: openTask, selectedId: selectedTask }

  return (
    <section className="db-project-layout">
      <div className="db-project-main" ref={main}>
        <ProjectHead
          project={project}
          folderName={folder?.name ?? null}
          back={back}
          timelineCount={viewTimeline(timeline, 'all').count}
          timelineOpen={open}
          touchesCorner={!open && !paneShown}
          timelineLabel={toggleLabel}
          timelineId={timelineId}
          toggleRef={toggle}
          onEditIntent={() => {
            setEditingIntent(true)
          }}
          onRename={() => {
            setRenaming(true)
          }}
          onColor={() => {
            setColorOpen(true)
          }}
          tasks={detail.tasks}
        />
        <div className="db-page-scroll">
          <TaskListBody>
            <ProjectHero
              detail={detail}
              editingIntent={editingIntent}
              onEditingIntent={setEditingIntent}
              renaming={renaming}
              onRenaming={setRenaming}
              colorOpen={colorOpen}
              onColorOpen={setColorOpen}
            />
            {active.length === 0 && !archived
              ? (
                <>
                  <EmptyState
                    title={t('list.emptyTitle')}
                    text={t('list.emptyText')}
                    icon={<Icon name="task" className="db-icon-20" />}
                    action={(
                      <Button
                        variant="primary"
                        icon="plus"
                        label={t('list.add')}
                        onClick={() => {
                          setAddingFirst(true)
                        }}
                      />
                    )}
                  />
                  {addingFirst ? <AddTaskRow label={t('list.add')} projectId={project.id} initiallyOpen /> : null}
                </>
              )
              : active.length === 0
                ? <EmptyState title={t('list.emptyTitle')} icon={<Icon name="task" className="db-icon-20" />} />
                : STATUS_ORDER.filter(status => status !== 'done').map((status) => {
                  const items = active.filter(item => item.task.status === status)
                  const footer = status === 'todo' && !archived ? <AddTaskRow label={t('list.add')} projectId={project.id} initiallyOpen={addingFirst} /> : undefined
                  if (items.length === 0 && footer === undefined) return null
                  return <TaskGroup key={status} title={stateName(status)} items={items} footer={footer} {...taskRowProps} />
                })}
            <NoteGroup
              project={project}
              selectedId={paneShown && pane.kind === 'note' ? pane.id : null}
              onOpen={(note, created) => {
                controller.openProjectPane({ kind: 'note', id: note.id, label: note.title, ...(created ? { created } : {}) })
              }}
            />
            {active.some(item => item.task.status === 'done')
              ? <TaskGroup title={stateName('done')} items={active.filter(item => item.task.status === 'done')} {...taskRowProps} />
              : null}
            <CollapsedRows label={t('list.archivedCount', { count: archivedTasks.length })} items={archivedTasks} {...taskRowProps} />
            {open || active.length === 0
              ? null
              : <RecentTimeline items={recentItems(timeline)} color={project.color} onOpen={openTimeline} />}
          </TaskListBody>
        </div>
      </div>
      {paneShown ? <DetailPane pane={pane} corner={!open} onClose={closePane} /> : null}
      {open
        ? (
          <TimelineDrawer
            id={timelineId}
            project={project}
            split={timeline}
            compact={compactOpen}
            onClose={closeTimeline}
            // 和点左边列表里的任务一样：宽窗口在详情栏里打开，紧凑档用 Sheet
            onOpenTask={(task) => {
              if (openTask === undefined) controller.openTaskDetails(task.id, task.title)
              else openTask({ task })
            }}
          />
        )
        : null}
    </section>
  )
}

interface ProjectHeadProps {
  project: Project
  folderName: string | null
  back: ReturnType<typeof useBack>
  timelineCount: number
  timelineOpen: boolean
  /** 页头贴着窗口右上角（时间线、详情栏都没开）：Windows / Linux 的窗口按钮让位加在页头上。 */
  touchesCorner: boolean
  timelineLabel: string
  timelineId: string
  toggleRef: React.RefObject<HTMLButtonElement>
  tasks: ProjectDetail['tasks']
  onEditIntent: () => void
  onRename: () => void
  onColor: () => void
}

function ProjectHead({
  project, folderName, back, timelineCount, timelineOpen, touchesCorner, timelineLabel, timelineId, toggleRef, tasks,
  onEditIntent, onRename, onColor,
}: ProjectHeadProps): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const moreRef = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const archived = project.archivedAt !== null

  const archive = async (): Promise<void> => {
    // 和侧栏、所有项目页同一个确认框和气泡（projects.md C5）。
    const unfinished = tasks.filter(item => item.task.status !== 'done' && item.task.archivedAt === null).length
    const result = await archiveProjectFlow(controller, project, unfinished)
    if (result === null) return
    // 归档后提示条才出现（要等项目重读）：下几拍里等到「取消归档」就把焦点交给它，菜单按钮已经没有意义。
    let frames = 0
    const focusBar = (): void => {
      const target = document.querySelector<HTMLElement>('.db-archived-bar button')
      if (target !== null) target.focus()
      else if (++frames < 30) requestAnimationFrame(focusBar)
    }
    requestAnimationFrame(focusBar)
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

  const items: MenuEntry[] = [
    {
      key: 'review',
      label: t('nav.menu.generateReview'),
      onSelect: () => {
        controller.openReviewComposer({ scope: { kind: 'project', projectId: project.id }, label: project.name })
      },
    },
    ...(archived
      ? []
      : [
        { key: 'rename', label: t('project.rename'), icon: <Icon name="pencil" />, onSelect: onRename },
        { key: 'intent', label: t('project.editIntent'), icon: <ProjectIcon name="note" />, onSelect: onEditIntent },
        { key: 'color', label: t('nav.menu.color'), onSelect: onColor },
      ]),
    { separator: true },
    archived
      ? { key: 'unarchive', label: t('project.unarchive'), icon: <Icon name="archive" />, onSelect: () => { run(unarchive()) } }
      : { key: 'archive', label: t('project.archive'), icon: <Icon name="archive" />, onSelect: () => { run(archive()) } },
  ]

  return (
    <>
      <PageHead
        column
        back={back}
        touchesCorner={touchesCorner}
        crumb={folderName === null ? null : <><Icon name="folder" className="db-icon-12" /><span>{folderName}</span></>}
        actions={(
          <>
            {archived ? null : <CoachButton scope={{ kind: 'project', projectId: project.id }} label={project.name} hintVisible={false} collapse />}
            {archived
              ? null
              : (
                <Tooltip text={t('project.addEntry')} keys={formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}>
                  <Button
                    variant="quiet"
                    icon="note"
                    className="db-btn-collapse"
                    label={t('project.addEntry')}
                    onClick={() => {
                      controller.openComposer({ target: { kind: 'project', id: project.id }, label: project.name, allowChange: false })
                    }}
                  />
                </Tooltip>
              )}
            <Tooltip text={timelineLabel}>
              <button
                ref={toggleRef}
                type="button"
                className="db-btn db-btn-quiet db-btn-collapse"
                data-fk="timeline"
                aria-label={timelineLabel}
                aria-expanded={timelineOpen}
                aria-controls={timelineOpen ? timelineId : undefined}
                onClick={() => {
                  controller.toggleSide()
                }}
              >
                <ProjectIcon name="timeline" />
                <span>{t('project.timeline')}</span>
                <span className="db-btn-count">{timelineCount}</span>
              </button>
            </Tooltip>
            <Button
              ref={moreRef}
              iconOnly
              icon="more"
              label={t('project.more')}
              data-fk="projectMore"
              aria-haspopup="menu"
              aria-expanded={menu !== null}
              onClick={() => {
                setMenu(value => (value === null ? { rect: (moreRef.current ?? document.body).getBoundingClientRect() } : null))
              }}
            />
          </>
        )}
      />
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={menu}
            items={items}
            label={t('project.more')}
            triggerRef={moreRef}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
    </>
  )
}

interface ProjectHeroProps {
  detail: ProjectDetail
  editingIntent: boolean
  onEditingIntent: (editing: boolean) => void
  renaming: boolean
  onRenaming: (renaming: boolean) => void
  colorOpen: boolean
  onColorOpen: (open: boolean) => void
}

/** 标题区：色点按钮 + 名称（点一下变输入框）、意图、已归档提示、项目概况。 */
function ProjectHero({
  detail, editingIntent, onEditingIntent, renaming, onRenaming, colorOpen, onColorOpen,
}: ProjectHeroProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { project } = detail
  const archived = project.archivedAt !== null
  const [name, setName] = useState(project.name)
  const [error, setError] = useState<string | null>(null)
  const settled = useRef(false)
  const titleButton = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef(false)

  useEffect(() => {
    if (renaming) {
      settled.current = false
      setName(project.name)
      setError(null)
    } else if (wasRenaming.current) {
      // 改名结束后焦点还给名称按钮（spec 4.17 行内编辑）。
      titleButton.current?.focus()
    }
    wasRenaming.current = renaming
    // 只在进出改名时重置输入。
  }, [renaming])

  const saveRename = async (): Promise<void> => {
    if (settled.current) return
    const trimmed = name.trim()
    if (trimmed === '') {
      setError(describeError(locale, { code: 'daybook/project/name-required' }))
      return
    }
    settled.current = true
    if (trimmed === project.name) {
      onRenaming(false)
      setError(null)
      return
    }
    try {
      await controller.api.call('projects.update', { id: project.id, name: trimmed })
      controller.bump(['projects'])
      onRenaming(false)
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
      onRenaming(false)
      setName(project.name)
      setError(null)
    }
  }

  const changeColor = async (next: number | null): Promise<void> => {
    onColorOpen(false)
    if (next === null || next === project.color) return
    try {
      await controller.api.call('projects.update', { id: project.id, color: next })
      controller.bump(['projects'])
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  return (
    <div className="db-list-hero">
      <div className={`db-list-hero-title ${colorClass(project.color)}`}>
        {archived
          ? <span className="db-color-btn" aria-hidden="true"><span className="db-dot db-dot-lg" /></span>
          : (
            <Popover
              open={colorOpen}
              onClose={() => {
                onColorOpen(false)
              }}
              label={t('project.color')}
              className="db-projects-colorpop"
              trigger={(
                <Tooltip text={t('project.color')}>
                  <button
                    type="button"
                    className="db-color-btn"
                    aria-label={t('project.color')}
                    aria-haspopup="dialog"
                    aria-expanded={colorOpen}
                    onClick={() => {
                      onColorOpen(!colorOpen)
                    }}
                  >
                    <span className="db-dot db-dot-lg" />
                  </button>
                </Tooltip>
              )}
            >
              <div className="db-menu-label">{t('project.color')}</div>
              <ProjectColorSwatches
                color={project.color}
                autoFocusSelected
                onChange={(next) => {
                  run(changeColor(next))
                }}
              />
            </Popover>
          )}
        {renaming
          ? (
            <input
              className="db-input-bare db-doc-title"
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
          )
          : archived
            ? <h1 className="db-doc-title">{project.name}</h1>
            : (
              <h1 style={{ minWidth: 0, display: 'flex' }}>
                <Tooltip text={t('task.titleHint')}>
                  <button
                    ref={titleButton}
                    type="button"
                    className="db-doc-title"
                    data-fk="editTitle"
                    onClick={() => {
                      onRenaming(true)
                    }}
                  >
                    {project.name}
                  </button>
                </Tooltip>
              </h1>
            )}
        {detail.duplicateName ? <span className="db-tag db-tag-orange">{t('project.duplicateName')}</span> : null}
      </div>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      {archived
        ? (
          <Notice
            className="db-archived-bar"
            role="note"
            icon={<Icon name="archive" />}
            action={(
              <Button
                size="sm"
                label={t('project.unarchive')}
                onClick={() => {
                  run((async () => {
                    try {
                      await controller.api.call('projects.unarchive', { id: project.id })
                      controller.bump(['projects', 'tasks'])
                      controller.toast(t('common.unarchived'))
                    } catch (failure: unknown) {
                      controller.toastError(failure)
                    }
                  })())
                }}
              />
            )}
          >
            {t('project.archivedBar')}
          </Notice>
        )
        : null}
      <IntentBar project={project} editing={editingIntent} onEditingChange={onEditingIntent} />
      {/* 没有任务的项目也可能有直接归过来的独立专注 */}
      {detail.tasks.length === 0 && !detail.timeline.some(item => item.kind === 'session') ? null : <ProjectSummary detail={detail} />}
    </div>
  )
}

/** 意图：点一下就地编辑（3 行多行框，和任务说明编辑同一个外形），⌘↩ 保存、Esc 放弃，保存后气泡「意图已保存」，焦点回到意图。 */
function IntentBar({ project, editing, onEditingChange }: {
  project: Project
  editing: boolean
  onEditingChange: (editing: boolean) => void
}): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const [intent, setIntent] = useState(project.intent)
  const [error, setError] = useState<string | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const archived = project.archivedAt !== null

  useEffect(() => {
    if (editing) {
      setIntent(project.intent)
      setError(null)
    } else if (wasEditing.current) {
      button.current?.focus()
    }
    wasEditing.current = editing
    // 只在进出编辑时重置。
  }, [editing])

  const save = async (): Promise<void> => {
    try {
      await controller.api.call('projects.update', { id: project.id, intent })
      controller.bump(['projects'])
      controller.toast(t('project.intentSaved'))
      onEditingChange(false)
      setError(null)
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }
  const cancel = (): void => {
    onEditingChange(false)
    setError(null)
  }

  if (archived) return project.intent === '' ? null : <p className="db-intent">{project.intent}</p>

  if (editing) {
    return (
      <div className="db-desc-edit db-intent-edit">
        <textarea
          className="db-textarea"
          rows={3}
          aria-label={t('project.form.intent')}
          placeholder={t('project.intentPlaceholder')}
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
              cancel()
            }
          }}
        />
        <div className="db-desc-edit-foot">
          <span className="db-field-hint">{t('project.intentHint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })}</span>
          <Button size="sm" label={t('common.cancel')} onClick={cancel} />
          <Button
            size="sm"
            variant="primary"
            label={t('common.save')}
            onClick={() => {
              run(save())
            }}
          />
        </div>
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </div>
    )
  }

  const empty = project.intent === ''
  return (
    <Tooltip text={t('project.editIntent')}>
      <button
        ref={button}
        type="button"
        className="db-intent"
        data-empty={empty ? '' : undefined}
        data-fk="intent"
        aria-label={t('common.labelValue', { label: t('project.intent'), value: empty ? t('project.intentPlaceholder') : project.intent })}
        onClick={() => {
          onEditingChange(true)
        }}
      >
        {empty ? t('project.intentPlaceholder') : project.intent}
      </button>
    </Tooltip>
  )
}

const TIMELINE_MIN = 280
const TIMELINE_MAX = 560
const TIMELINE_DEFAULT = 360

/** 时间线栏：整高，头 52 可拖动；紧凑档是盖在内容上的抽屉（Esc、点外面、点 × 关闭）。 */
function TimelineDrawer({ id, project, split, compact, onClose, onOpenTask }: {
  id: string
  project: Project
  split: TimelineSplit
  compact: boolean
  onClose: () => void
  onOpenTask: (task: TimelineTask) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const filterButton = useRef<HTMLButtonElement>(null)
  const asideRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const nowRef = useRef<HTMLDivElement>(null)
  // 把手只在宽窗口出现：窄档是盖在正文上的抽屉，宽度固定。这里直接读窗口档位，不用 compact 属性（窗口刚变窄的那一拍它还是 false）
  const narrow = useCompact()
  const resize = useResizableWidth({ storageKey: 'daybook.timelineWidth', defaultWidth: TIMELINE_DEFAULT, min: TIMELINE_MIN, max: TIMELINE_MAX, direction: -1, measureRef: asideRef })
  const label = (value: TimelineFilter): string => t(`project.filter.${value}`)
  const view = viewTimeline(split, filter)
  const count = (value: TimelineFilter): number => viewTimeline(split, value).count
  const pc = colorClass(project.color)

  useEffect(() => {
    // 紧凑档打开时焦点进抽屉。
    if (compact) filterButton.current?.focus()
  }, [compact])

  // 线停在列表高度约 36% 处：上面露出最近几条安排，下面是刚做过的
  const showNow = (): void => {
    const list = listRef.current
    const line = nowRef.current
    if (list === null || line === null) return
    list.scrollTop += line.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight * 0.36
  }
  // 只在打开面板和切换筛选时停过去，数据刷新、时间走动不动用户的滚动位置。用 layout effect：
  // 搜索结果高亮的那一条在普通 effect 里滚到中间（useEntryHighlight），要排在它后面
  useLayoutEffect(showNow, [filter])

  const row = (item: TimelineItem, future: boolean): ReactElement => {
    if (item.kind === 'entry') {
      return (
        <EntryList key={`entry:${item.entry.entry.id}`} entries={[item.entry]} showTarget variant="timeline" readOnly={project.archivedAt !== null} backLabel={t('project.timeline')} focusAfterLeave={() => filterButton.current} />
      )
    }
    if (item.kind === 'conversation') {
      return (
        <div key={`conversation:${item.conversation.id}`} className="db-tl-item db-coach-tl" data-kind="conversation" data-tl={`conversation:${item.conversation.id}`}>
          <span className="db-tl-mark"><ProjectIcon name="chat" /></span>
          <ConversationRow conversation={item.conversation} variant="timeline" backLabel={t('project.timeline')} />
        </div>
      )
    }
    return <TimelineRow key={timelineKey(item)} item={item} future={future} pc={pc} onOpenTask={onOpenTask} />
  }

  const entries: MenuEntry[] = TIMELINE_FILTERS.map(value => ({
    key: value,
    label: label(value),
    role: 'menuitemradio' as const,
    checked: filter === value,
    hint: count(value),
    onSelect: () => {
      setFilter(value)
      // 从搜索跳来的高亮到此为止：不清的话那一行重新挂载时会滚过去，停不到「现在」
      controller.highlightEntryRow(null)
    },
  }))

  return (
    <aside
      className="db-timeline db-drawer"
      id={id}
      ref={asideRef}
      style={resize.width === null ? undefined : { '--db-timeline-width': `${resize.width}px` } as CSSProperties}
      aria-label={t('project.timeline')}
      onKeyDown={(event) => {
        if (compact && event.key === 'Escape' && !isComposingKey(event.nativeEvent)) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      {narrow
        ? null
        : (
          // 把手压在栏头（db-drag）上，CSS 里设了 no-drag，否则拖动带会吃掉指针事件
          <div
            className="db-timeline-split"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('project.timeline.resize')}
            aria-valuenow={resize.value}
            aria-valuemin={TIMELINE_MIN}
            aria-valuemax={TIMELINE_MAX}
            {...resize.handleProps}
          />
        )}
      <div className="db-timeline-head db-drag db-overlay-inset-tl">
        <h2 className="db-section-title">{t('project.timeline')}</h2>
        <span className="db-count">{count('all')}</span>
        <Tooltip text={t('project.timeline.collapse')}>
          <button
            type="button"
            className="db-btn db-btn-icon db-btn-sm db-head-close"
            aria-label={t('project.timeline.collapse')}
            onClick={onClose}
          >
            <Icon name="close" />
            <Icon name="chevron-right" className="db-head-close-alt" />
          </button>
        </Tooltip>
      </div>
      <div className="db-timeline-filter">
        <button
          ref={filterButton}
          type="button"
          className="db-picker-btn db-tl-filter"
          data-fk="tlFilter"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          aria-label={t('project.timeline.filter', { filter: label(filter) })}
          onClick={() => {
            setMenu(value => (value === null ? { rect: (filterButton.current ?? document.body).getBoundingClientRect() } : null))
          }}
        >
          <span className="db-truncate">{t('project.timeline.filter', { filter: label(filter) })}</span>
          {filter === 'all' ? null : <span className="db-count">{view.count}</span>}
          <Icon name="chevron-down" className="db-icon-12 db-chev" />
        </button>
        {menu === null
          ? null
          : (
            <ContextMenu
              anchor={menu}
              items={entries}
              label={t('project.timeline')}
              triggerRef={filterButton}
              alignStart
              onClose={() => {
                setMenu(null)
              }}
            />
          )}
        <BackToNow
          line={nowRef}
          onClick={() => {
            showNow()
            // 按钮随后消失，键盘焦点先交出去，不掉到 body（N-08）
            filterButton.current?.focus()
          }}
        />
      </div>
      <div className="db-timeline-list" ref={listRef}>
        {view.future.length === 0 && (filter === 'all' || filter === 'task' || filter === 'routine')
          ? <div className="db-tl-none">{t(filter === 'routine' ? 'project.timeline.noRoutineAhead' : 'project.timeline.noFuture')}</div>
          : null}
        {view.future.map(item => row(item, true))}
        <TimelineNow lineRef={nowRef} current={view.current} pc={pc} onOpenTask={onOpenTask} />
        {view.count === 0 ? <div className="db-tl-none">{filter === 'all' ? t('project.timelineEmpty') : t('project.timeline.emptyKind')}</div> : null}
        {view.past.map(item => row(item, false))}
      </div>
    </aside>
  )
}

/** 线滚出可见范围时才出现。状态放在自己这里：来回滚动时不带着整条时间线重渲染（N-01）。 */
function BackToNow({ line, onClick }: { line: RefObject<HTMLElement>; onClick: () => void }): ReactElement | null {
  const t = useT()
  const [away, setAway] = useState(false)
  useEffect(() => {
    const element = line.current
    if (element === null || typeof IntersectionObserver === 'undefined') return undefined
    const observer = new IntersectionObserver((changes) => {
      setAway(changes.at(-1)?.isIntersecting === false)
    }, { root: element.parentElement })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [line])
  return away ? <Button variant="quiet" size="sm" label={t('project.timeline.toNow')} onClick={onClick} /> : null
}

/** 有自己的标题链接的四类；想法、对话的行在 EntryList、ConversationRow 里。 */
type TimelineLinkItem = Extract<TimelineItem, { kind: 'session' | 'task' | 'routine' | 'review' }>

function timelineKey(item: TimelineLinkItem): string {
  switch (item.kind) {
    case 'session': return `session:${item.session.id}`
    case 'task': return `task:${item.block?.id ?? item.task.id}`
    case 'routine': return `routine:${item.block.id}`
    case 'review': return `review:${item.review.id}`
  }
}

function timelineTitle(locale: Locale, item: TimelineLinkItem): string {
  switch (item.kind) {
    case 'session': return sessionName(locale, item.taskTitle, item.session.focusTitle)
    case 'task': return item.task.title
    case 'routine': return item.block.title
    case 'review': return item.review.scopeLabel
  }
}

/** 点开一条：普通行和压在线上的框共用。 */
function useOpenTimelineItem(onOpenTask: (task: TimelineTask) => void): (item: TimelineLinkItem) => void {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  return (item) => {
    switch (item.kind) {
      case 'session':
        if (item.session.taskId === null) controller.openSessionRecord(item.session.id, timelineTitle(locale, item))
        else controller.openTaskDetails(item.session.taskId, timelineTitle(locale, item))
        break
      case 'task':
        onOpenTask(item.task)
        break
      case 'routine':
        // 去它那一周的周视图并打开块详情：先 jump（和复盘一样压返回栈，周视图页头有「‹ 返回」）、再开浮层。浮层锚在 [data-block]，
        // 周视图还没画出来时先落在窗口上部中间，块出现后 BlockDialogHost 会重新定位。
        controller.jump({ name: 'week', date: localDateOf(item.block.startAt, tz) }, t('project.timeline'))
        controller.openBlockDetail(item.block.id)
        break
      case 'review':
        controller.jump({ name: 'review', id: item.review.id }, t('project.timeline'))
        break
    }
  }
}

/**
 * 专注、任务、日常、复盘的一行。圆形图标没发生的是空心、已发生的是实心；计划中的任务是空圈，截止是小旗，做完的是对勾。
 * 正在计时的专注不在这里（压在线上，见 TimelineNow），所以时长不随时间变，这一行不用开计时器。
 */
function TimelineRow({ item, future, pc, onOpenTask }: {
  item: TimelineLinkItem
  future: boolean
  pc: string
  onOpenTask: (task: TimelineTask) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const open = useOpenTimelineItem(onOpenTask)
  let icon: ReactElement | null = null
  let due: string | null = null
  let when: string
  if (item.kind === 'session') {
    icon = <Icon name="timer" />
    when = `${timelineTime(locale, item.at, null, tz, today)} · ${formatDuration(locale, sessionElapsed(item.session, controller.now()))}`
  } else if (item.kind === 'review') {
    icon = <ProjectIcon name="review" />
    when = `${timelineTime(locale, item.at, null, tz, today)} · ${t(item.review.status === 'draft' ? 'project.tl.draft' : 'project.tl.saved')}`
  } else if (item.block !== null) {
    if (item.kind === 'routine') icon = <ProjectIcon name="routine" />
    when = timelineTime(locale, item.block.startAt, item.block.endAt, tz, today)
  } else if (item.task.status === 'done') {
    icon = <Icon name="check" />
    when = `${timelineTime(locale, item.at, null, tz, today)} · ${t('project.tl.done')}`
  } else {
    icon = <Icon name="flag" />
    due = item.task.dueDate ?? today
    when = `${timelineDay(locale, due, today)}${item.task.dueTime === null ? '' : ` ${item.task.dueTime}`}`
  }
  return (
    <div className={`db-tl-item ${pc}`} data-kind={item.kind} data-future={future ? '' : undefined} data-tl={timelineKey(item)}>
      <span className="db-tl-mark">{icon}</span>
      <div>
        <div className="db-tl-meta">
          <span className="db-tl-tag">{t(`project.tl.${item.kind}`)}</span>
          {due === null ? null : <span className="db-tl-tag" data-due={due === today ? 'today' : ''}>{t('task.dueDate')}</span>}
          <span className="db-tl-when">{when}</span>
        </div>
        <div className="db-tl-body">
          <button
            type="button"
            className="db-tl-link"
            aria-haspopup={item.kind === 'session' || item.kind === 'routine' ? 'dialog' : undefined}
            onClick={() => {
              open(item)
            }}
          >
            {timelineTitle(locale, item)}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 「现在」：横穿面板的蓝线，左端写时刻；正在进行的事画成日历那样的框压在线上。
 * 每分钟走的时刻、每秒走的计时只重渲染这一条，不带着整条时间线（N-01）。
 */
function TimelineNow({ lineRef, current, pc, onOpenTask }: {
  lineRef: RefObject<HTMLDivElement>
  current: TimelineLive | null
  pc: string
  onOpenTask: (task: TimelineTask) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const session = current?.item.kind === 'session' ? current.item.session : null
  const now = useNow(session?.status === 'running' ? 1000 : 60_000)
  const open = useOpenTimelineItem(onOpenTask)
  const time = formatLocalTime(now, tz)
  return (
    <div className={`db-tl-now ${pc}`} ref={lineRef}>
      <span className="db-now-chip" role="img" aria-label={t('calendar.nowLine', { time })}>{time}</span>
      {current === null
        ? null
        : (
          <button
            type="button"
            className="db-tl-current"
            data-tl={timelineKey(current.item)}
            aria-haspopup={current.item.kind === 'task' ? undefined : 'dialog'}
            onClick={() => {
              open(current.item)
            }}
          >
            <span className="db-tl-current-title">{timelineTitle(locale, current.item)}</span>
            <span className="db-tl-current-meta">
              {session === null
                ? null
                : (
                  <span className="db-live-chip" data-state={session.status}>
                    {session.status === 'running' ? `${t('nav.live.running')} ${clockText(sessionElapsed(session, now))}` : t('project.tl.paused')}
                  </span>
                )}
              {current.item.kind === 'task' ? <span>{t('project.tl.notTimed')}</span> : null}
              {current.until === null ? null : <span>{t('project.tl.until', { time: endTimeText(current.until, tz) })}</span>}
            </span>
          </button>
        )}
    </div>
  )
}
