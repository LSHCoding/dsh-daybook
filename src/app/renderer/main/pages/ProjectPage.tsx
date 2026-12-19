// 项目页（V0.1.2 spec 5.4，方向 D「纸面」）：
// 页头是文件夹面包屑（或「‹ 返回」）加右侧动作（和教练聊、记一条、时间线、⋯）；正文是一根居中的栏：
// 色点 + 名称（点一下就地改名）、意图（点一下就地编辑）、项目概况、按状态分组的任务行、最近；
// 时间线是右侧整高的栏（紧凑档是盖在内容上的抽屉），过滤改成一个选择型按钮 + 菜单。

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Project, ProjectDetail, TaskStatus, TimelineItem } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { localDateOf } from '../../../../shared/time.ts'
import { colorClass, datedRange, dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, MAIN_SHORTCUTS, matchesShortcut } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { CoachButton } from '../ai/SendTarget.tsx'
import { EntryList } from '../EntryList.tsx'
import { COMPACT_WIDTH } from '../controller.ts'
import { useBack, useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { ProjectColorSwatches } from '../ProjectColorPicker.tsx'
import { ProjectIcon } from '../project/ProjectIcon.tsx'
import { ProjectSummary } from '../project/ProjectSummary.tsx'
import { RecentTimeline } from '../project/RecentTimeline.tsx'
import { AddTaskRow, CollapsedRows, TaskGroup, TaskListBody } from '../project/TaskRows.tsx'

type TimelineFilter = 'all' | TimelineItem['kind']
const FILTERS: TimelineFilter[] = ['all', 'session', 'entry', 'conversation', 'review', 'routine']
const STATUS_ORDER: TaskStatus[] = ['doing', 'todo', 'done']

function useCompact(): boolean {
  const [compact, setCompact] = useState(() => window.innerWidth < COMPACT_WIDTH)
  useEffect(() => {
    const onResize = (): void => {
      setCompact(window.innerWidth < COMPACT_WIDTH)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
    }
  }, [])
  return compact
}

export function ProjectPage({ id }: { id: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const detail = useQuery('projects.get', { id }, ['projects', 'tasks', 'sessions', 'entries', 'conversations', 'reviews'])
  const data = detail.data

  useEffect(() => {
    if (data !== null) controller.setContextLabel({ kind: 'project', id }, data.project.name)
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
  const compact = useCompact()
  const timelineId = useId()
  const main = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const refocusToggle = useRef(false)
  const [editingIntent, setEditingIntent] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [colorOpen, setColorOpen] = useState(false)
  const [addingFirst, setAddingFirst] = useState(false)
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

  const stateName = (status: TaskStatus): string => taskStatusName(locale, status)

  return (
    <section className="db-project-layout">
      <div className="db-project-main" ref={main}>
        <ProjectHead
          project={project}
          folderName={folder?.name ?? null}
          back={back}
          timelineCount={detail.timeline.length}
          timelineOpen={open}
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
                : STATUS_ORDER.map((status) => {
                  const items = active.filter(item => item.task.status === status)
                  const footer = status === 'todo' && !archived ? <AddTaskRow label={t('list.add')} projectId={project.id} /> : undefined
                  if (items.length === 0 && footer === undefined) return null
                  return <TaskGroup key={status} title={stateName(status)} items={items} footer={footer} />
                })}
            <CollapsedRows label={t('list.archivedCount', { count: archivedTasks.length })} items={archivedTasks} />
            {open || active.length === 0 ? null : <RecentTimeline items={detail.timeline} color={project.color} onOpen={openTimeline} />}
          </TaskListBody>
        </div>
      </div>
      {open
        ? <TimelineDrawer id={timelineId} project={project} items={detail.timeline} compact={compactOpen} onClose={closeTimeline} />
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
  timelineLabel: string
  timelineId: string
  toggleRef: React.RefObject<HTMLButtonElement>
  tasks: ProjectDetail['tasks']
  onEditIntent: () => void
  onRename: () => void
  onColor: () => void
}

function ProjectHead({
  project, folderName, back, timelineCount, timelineOpen, timelineLabel, timelineId, toggleRef, tasks, onEditIntent, onRename, onColor,
}: ProjectHeadProps): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const moreRef = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const archived = project.archivedAt !== null

  const archive = async (): Promise<void> => {
    // 归档含未完成任务的项目：提示数量，归档后这些任务一起从日常列表隐藏，状态不变（T-01）。
    const unfinished = tasks.filter(item => item.task.status !== 'done' && item.task.archivedAt === null).length
    const choice = await controller.confirm({
      title: t('project.archive.title', { name: project.name }),
      message: t('project.archive.message', { count: unfinished }),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'archive', label: t('project.archive'), tone: 'primary' }],
      defaultButton: 'cancel',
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
        touchesCorner={!timelineOpen}
        crumb={folderName === null ? null : <><Icon name="folder" className="db-icon-12" /><span>{folderName}</span></>}
        actions={(
          <>
            {archived ? null : <CoachButton scope={{ kind: 'project', projectId: project.id }} label={project.name} hintVisible={false} />}
            {archived
              ? null
              : (
                <Tooltip text={t('project.addEntry')} keys={formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}>
                  <Button
                    variant="quiet"
                    icon="note"
                    label={t('project.addEntry')}
                    onClick={() => {
                      controller.openComposer({ target: { kind: 'project', id: project.id }, label: project.name, allowChange: false })
                    }}
                  />
                </Tooltip>
              )}
            <button
              ref={toggleRef}
              type="button"
              className="db-btn db-btn-quiet"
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
              className="db-popover-swatches"
              trigger={(
                <button
                  type="button"
                  className="db-color-btn"
                  aria-label={t('project.color')}
                  data-tip={t('project.color')}
                  aria-haspopup="dialog"
                  aria-expanded={colorOpen}
                  onClick={() => {
                    onColorOpen(!colorOpen)
                  }}
                >
                  <span className="db-dot db-dot-lg" />
                </button>
              )}
            >
              <div className="db-menu-section-label">{t('project.color')}</div>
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
                <button
                  ref={titleButton}
                  type="button"
                  className="db-doc-title"
                  data-fk="editTitle"
                  data-tip={t('task.titleHint')}
                  onClick={() => {
                    onRenaming(true)
                  }}
                >
                  {project.name}
                </button>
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
      {detail.tasks.length === 0 ? null : <ProjectSummary detail={detail} />}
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
    <button
      ref={button}
      type="button"
      className="db-intent"
      data-empty={empty ? '' : undefined}
      data-fk="intent"
      aria-label={`${t('project.intent')}：${empty ? t('project.intentPlaceholder') : project.intent}`}
      data-tip={t('project.editIntent')}
      onClick={() => {
        onEditingChange(true)
      }}
    >
      {empty ? t('project.intentPlaceholder') : project.intent}
    </button>
  )
}

function kindOf(item: TimelineItem): TimelineFilter {
  return item.kind
}

/** 时间线栏：整高，头 52 可拖动；紧凑档是盖在内容上的抽屉（Esc、点外面、点 × 关闭）。 */
function TimelineDrawer({ id, project, items, compact, onClose }: {
  id: string
  project: Project
  items: readonly TimelineItem[]
  compact: boolean
  onClose: () => void
}): ReactElement {
  const t = useT()
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const filterButton = useRef<HTMLButtonElement>(null)
  const label = (value: TimelineFilter): string => t(`project.filter.${value}`)
  const visible = items.filter(item => filter === 'all' || kindOf(item) === filter)
  const count = (value: TimelineFilter): number => (value === 'all' ? items.length : items.filter(item => kindOf(item) === value).length)

  useEffect(() => {
    // 紧凑档打开时焦点进抽屉。
    if (compact) filterButton.current?.focus()
  }, [compact])

  const entries: MenuEntry[] = FILTERS.map(value => ({
    key: value,
    label: label(value),
    role: 'menuitemradio' as const,
    checked: filter === value,
    hint: count(value),
    onSelect: () => {
      setFilter(value)
    },
  }))

  return (
    <aside
      className="db-timeline db-drawer"
      id={id}
      aria-label={t('project.timeline')}
      onKeyDown={(event) => {
        if (compact && event.key === 'Escape' && !isComposingKey(event.nativeEvent)) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <div className="db-timeline-head db-drag db-overlay-inset-tl">
        <h2 className="db-section-title">{t('project.timeline')}</h2>
        <span className="db-count">{items.length}</span>
        <button
          type="button"
          className="db-btn db-btn-icon db-btn-sm db-head-close"
          aria-label={t('project.timeline.collapse')}
          data-tip={t('project.timeline.collapse')}
          onClick={onClose}
        >
          <Icon name="close" />
          <Icon name="chevron-right" className="db-head-close-alt" />
        </button>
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
          {filter === 'all' ? null : <span className="db-count">{visible.length}</span>}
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
      </div>
      <div className="db-timeline-list">
        {visible.length === 0 ? <div className="db-related-empty">{filter === 'all' ? t('project.timelineEmpty') : t('project.timeline.emptyKind')}</div> : null}
        {visible.map((item) => {
          const pc = colorClass(project.color)
          if (item.kind === 'entry') {
            return (
              <EntryList key={`entry:${item.entry.entry.id}`} entries={[item.entry]} showTarget variant="timeline" readOnly={project.archivedAt !== null} backLabel={t('project.timeline')} />
            )
          }
          if (item.kind === 'session') return <TimelineSessionRow key={`session:${item.session.id}`} item={item} pc={pc} />
          if (item.kind === 'conversation') {
            return (
              <div key={`conversation:${item.conversation.id}`} className={`db-tl-item db-tl-meta-item db-coach-tl ${pc}`} data-tl={`conversation:${item.conversation.id}`}>
                <span className="db-tl-mark"><ProjectIcon name="chat" className="db-tl-icon" /></span>
                <ConversationRow conversation={item.conversation} variant="timeline" backLabel={t('project.timeline')} />
              </div>
            )
          }
          if (item.kind === 'routine') return <TimelineRoutineRow key={`routine:${item.block.id}`} item={item} pc={pc} />
          return <TimelineReviewRow key={`review:${item.review.id}`} item={item} pc={pc} />
        })}
      </div>
    </aside>
  )
}

function TimelineReviewRow({ item, pc }: { item: Extract<TimelineItem, { kind: 'review' }>; pc: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  return (
    <div className={`db-tl-item db-tl-meta-item ${pc}`} data-tl={`review:${item.review.id}`}>
      <span className="db-tl-mark"><ProjectIcon name="review" className="db-tl-icon" /></span>
      <div>
        <div className="db-tl-meta">
          {dateTimeLabel(item.at, tz, today)} · {t('project.tl.review')} · {t(item.review.status === 'draft' ? 'project.tl.draft' : 'project.tl.saved')}
        </div>
        <div className="db-tl-body">
          <button
            type="button"
            className="db-tl-link"
            onClick={() => {
              controller.jump({ name: 'review', id: item.review.id }, t('project.timeline'))
            }}
          >
            {t('timeline.review', { scope: item.review.scopeLabel })}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 时间线上的一条日常块。点一下去它那一周的周视图并打开块详情：先 jump（和同一抽屉里的复盘、规划草案一样压返回栈，
 * 周视图页头有「‹ 返回」）、再开浮层。浮层锚在 [data-block]，周视图还没画出来时先落在窗口上部中间，
 * 块出现后 BlockDialogHost 会重新定位。
 */
function TimelineRoutineRow({ item, pc }: { item: Extract<TimelineItem, { kind: 'routine' }>; pc: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { block } = item
  return (
    <div className={`db-tl-item db-tl-meta-item ${pc}`} data-tl={`routine:${block.id}`}>
      <span className="db-tl-mark"><Glyph kind="plan" style={{ height: 12 }} /></span>
      <div>
        <div className="db-tl-meta">{datedRange(block.startAt, block.endAt, tz, today)}</div>
        <div className="db-tl-body">
          <button
            type="button"
            className="db-tl-link"
            aria-haspopup="dialog"
            onClick={() => {
              controller.jump({ name: 'week', date: localDateOf(block.startAt, tz) }, t('project.timeline'))
              controller.openBlockDetail(block.id)
            }}
          >
            {t('timeline.routine', { title: block.title, duration: formatDuration(locale, block.endAt - block.startAt) })}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 时间线上的一条会话。主窗口关闭只是隐藏，这一页可能一直开着，时长要跟着走。计时器放在这一行、只有运行中的才开：
 * 整条时间线不用每 30 秒重渲染（N-01），暂停、结束、待核对的时长本来也不随时间变。
 * 挂载之后才开始或恢复的会话，间隔从 null 变成 30 秒时 useNow 会马上取一次当前时间。
 */
function TimelineSessionRow({ item, pc }: { item: Extract<TimelineItem, { kind: 'session' }>; pc: string }): ReactElement | null {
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
    <div className={`db-tl-item db-tl-meta-item ${pc}`} data-tl={`session:${session.id}`}>
      <span className="db-tl-mark"><Glyph kind="actual" style={{ height: 12 }} /></span>
      <div>
        <div className="db-tl-meta">{dateTimeLabel(item.at, tz, today)}</div>
        <div className="db-tl-body">
          <button
            type="button"
            className="db-tl-link db-tl-session-link"
            aria-haspopup="dialog"
            onClick={() => {
              controller.openTaskDetails(taskId, item.taskTitle)
            }}
          >
            {t('timeline.session', { task: item.taskTitle, duration: formatDuration(locale, sessionElapsed(session, now)) })}
          </button>
        </div>
      </div>
    </div>
  )
}
