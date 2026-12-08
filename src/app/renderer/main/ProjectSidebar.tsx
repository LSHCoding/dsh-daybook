// 项目区的 macOS Source List 导航列（V0.1.1 方案 A「原生精修」）：
// 智能列表（今天 / 接下来 7 天 / Inbox）与各项目、文件夹均显示待完成任务计数；未分组项目与文件夹分节排布；
// 新建文件夹、重命名项目与重命名文件夹全部在侧栏行内完成；
// 去掉常驻垃圾桶与琐碎弹窗，悬停「⋯」按钮与鼠标右键共用向右浮出的上下文菜单（内嵌 12 色圆点色板、移动到文件夹、归档/删除）。

import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import { addDays, dayRange } from '../../../shared/time.ts'
import type { Id, Project, ProjectFolder } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'
import { Popover } from '../ui/Popover.tsx'
import { useController, useMain, useQuery, useToday } from './hooks.ts'
import { ProjectColorSwatches } from './ProjectColorPicker.tsx'

const SMART_VIEWS = [
  { view: 'today', label: 'projects.smart.today', icon: 'calendar' },
  { view: 'next7', label: 'projects.smart.next7', icon: 'clock' },
  { view: 'inbox', label: 'projects.smart.inbox', icon: 'archive' },
] as const

type MenuTarget = { kind: 'project'; id: Id } | { kind: 'folder'; id: Id }
type InlineEdit = { kind: 'create-folder' } | { kind: 'rename-folder'; folder: ProjectFolder } | { kind: 'rename-project'; project: Project }

export function ProjectSidebar(): ReactElement {
  const controller = useController()
  const page = useMain(state => state.page)
  const tz = useMain(state => state.tz)
  const today = useToday()
  const t = useT()
  const locale = useLocale()
  const navId = useId()
  const projects = useQuery('projects.list', {}, ['projects'])
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const activeTasks = useQuery('tasks.list', { includeDone: false }, ['tasks', 'projects'])
  const windowRange = useMemo(() => dayRange(today, addDays(today, 7), tz), [today, tz])
  const calendarWindow = useQuery('blocks.range', { from: windowRange.start, to: windowRange.end }, ['blocks', 'tasks', 'projects'])
  const [collapsed, setCollapsed] = useState<ReadonlySet<Id>>(() => new Set())
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  const [inlineEdit, setInlineEdit] = useState<InlineEdit | null>(null)

  const folderList = folders.data ?? []
  const byFolder = new Map<Id, Project[]>(folderList.map(folder => [folder.id, []]))
  const ungrouped: Project[] = []
  for (const project of projects.data ?? []) {
    if (project.archivedAt !== null) continue
    const group = byFolder.get(project.folderId ?? '') ?? ungrouped
    group.push(project)
  }
  const failure = projects.error ?? folders.error

  const counts = useMemo(() => {
    const projectCounts = new Map<Id, number>()
    const tomorrow = addDays(today, 1)
    const day7 = addDays(today, 7)
    const todayRange = dayRange(today, today, tz)
    const next7Range = dayRange(tomorrow, day7, tz)
    const todayScheduled = new Set<Id>()
    const next7Scheduled = new Set<Id>()
    for (const entry of calendarWindow.data?.blocks ?? []) {
      const { block } = entry
      if (block.kind !== 'task' || block.taskId === null || entry.archived) continue
      if (block.endAt > todayRange.start && block.startAt < todayRange.end) todayScheduled.add(block.taskId)
      if (block.endAt > next7Range.start && block.startAt < next7Range.end) next7Scheduled.add(block.taskId)
    }
    let todayCount = 0
    let next7Count = 0
    let inboxCount = 0
    for (const item of activeTasks.data ?? []) {
      const { task } = item
      if (task.projectId === null) inboxCount += 1
      else projectCounts.set(task.projectId, (projectCounts.get(task.projectId) ?? 0) + 1)
      if (task.dueDate === today || todayScheduled.has(task.id)) todayCount += 1
      if ((task.dueDate !== null && task.dueDate >= tomorrow && task.dueDate <= day7) || next7Scheduled.has(task.id)) next7Count += 1
    }
    return { projectCounts, smart: { today: todayCount, next7: next7Count, inbox: inboxCount } }
  }, [activeTasks.data, calendarWindow.data, today, tz])

  const changeColor = async (project: Project, color: number): Promise<void> => {
    setMenu(null)
    if (color === project.color) return
    try {
      await controller.api.call('projects.update', { id: project.id, color })
      controller.bump(['projects'])
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const moveToFolder = async (project: Project, folderId: Id | null): Promise<void> => {
    setMenu(null)
    const current = project.folderId ?? null
    if (folderId === current) return
    try {
      await controller.api.call('projects.update', { id: project.id, folderId })
      if (folderId !== null) {
        setCollapsed((previous) => {
          if (!previous.has(folderId)) return previous
          const next = new Set(previous)
          next.delete(folderId)
          return next
        })
      }
      controller.bump(['projects'])
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const archiveProject = async (project: Project): Promise<void> => {
    setMenu(null)
    const unfinished = counts.projectCounts.get(project.id) ?? 0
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
      if (page.name === 'project' && page.id === project.id) controller.navigate({ name: 'projects' })
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const deleteFolder = async (folder: ProjectFolder): Promise<void> => {
    setMenu(null)
    const choice = await controller.confirm({
      title: t('projects.folder.deleteTitle'),
      message: t('projects.folder.deleteMessage', { name: folder.name }),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('projects.deleteFolder', { id: folder.id })
      setCollapsed((previous) => {
        if (!previous.has(folder.id)) return previous
        const next = new Set(previous)
        next.delete(folder.id)
        return next
      })
      controller.bump(['projects'])
      controller.toast(t('projects.folder.deleted'))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const projectLink = (project: Project): ReactElement => {
    if (inlineEdit?.kind === 'rename-project' && inlineEdit.project.id === project.id) {
      return (
        <li className="db-project-sidebar-edit-item" key={project.id}>
          <SidebarInlineForm
            label={t('project.form.name')}
            initial={project.name}
            onSave={async (value) => {
              if (value !== project.name) {
                await controller.api.call('projects.update', { id: project.id, name: value })
                controller.bump(['projects'])
              }
              setInlineEdit(null)
            }}
            onCancel={() => {
              setInlineEdit(null)
            }}
          />
        </li>
      )
    }
    const menuOpen = menu?.kind === 'project' && menu.id === project.id
    const count = counts.projectCounts.get(project.id) ?? 0
    const currentFolder = project.folderId ?? null
    const menuLabel = t('projects.menu.project', { name: project.name })
    return (
      <li
        className="db-project-sidebar-row"
        data-menu-open={menuOpen || undefined}
        key={project.id}
        onContextMenu={(event) => {
          event.preventDefault()
          setMenu({ kind: 'project', id: project.id })
        }}
      >
        <button
          type="button"
          className="db-nav-item"
          aria-current={page.name === 'project' && page.id === project.id ? 'page' : undefined}
          title={project.name}
          onClick={() => {
            controller.navigate({ name: 'project', id: project.id })
          }}
        >
          <span className={`db-dot ${colorClass(project.color)}`} aria-hidden="true" />
          <span className="db-nav-label">{project.name}</span>
        </button>
        <span className="db-project-sidebar-tail">
          {count > 0 ? <span className="db-project-sidebar-badge db-sidebar-hide-hover" aria-label={t('nav.count', { count })}>{count}</span> : null}
          <Popover
            open={menuOpen}
            onClose={() => {
              setMenu(null)
            }}
            label={menuLabel}
            role="menu"
            floating="right"
            className="db-popover-menu"
            trigger={(
              <button
                type="button"
                className="db-icon-button db-project-sidebar-more"
                aria-label={menuLabel}
                title={menuLabel}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => {
                  setMenu(menuOpen ? null : { kind: 'project', id: project.id })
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
                setMenu(null)
                setInlineEdit({ kind: 'rename-project', project })
              }}
            >
              <Icon name="pencil" />
              {t('project.rename')}
            </button>
            <div className="db-menu-sep" role="separator" />
            <div className="db-menu-section-label">{t('project.color')}</div>
            <div className="db-menu-swatches">
              <ProjectColorSwatches
                color={project.color}
                onChange={(nextColor) => {
                  if (nextColor !== null) run(changeColor(project, nextColor))
                }}
              />
            </div>
            {folderList.length === 0 && currentFolder === null ? null : (
              <>
                <div className="db-menu-sep" role="separator" />
                <div className="db-menu-section-label">{t('projects.folder.destination')}</div>
                <button
                  type="button"
                  className="db-menu-item"
                  role="menuitemradio"
                  aria-checked={currentFolder === null}
                  onClick={() => {
                    run(moveToFolder(project, null))
                  }}
                >
                  <span>{t('projects.folder.none')}</span>
                  {currentFolder === null ? <Icon name="check" className="db-menu-check" /> : null}
                </button>
                {folderList.map(folder => (
                  <button
                    key={folder.id}
                    type="button"
                    className="db-menu-item"
                    role="menuitemradio"
                    aria-checked={currentFolder === folder.id}
                    onClick={() => {
                      run(moveToFolder(project, folder.id))
                    }}
                  >
                    <Icon name="folder" />
                    <span>{folder.name}</span>
                    {currentFolder === folder.id ? <Icon name="check" className="db-menu-check" /> : null}
                  </button>
                ))}
              </>
            )}
            <div className="db-menu-sep" role="separator" />
            <button
              type="button"
              className="db-menu-item"
              role="menuitem"
              onClick={() => {
                run(archiveProject(project))
              }}
            >
              <Icon name="archive" />
              {t('project.archive')}
            </button>
          </Popover>
        </span>
      </li>
    )
  }

  return (
    <nav className="db-project-sidebar" aria-label={t('projects.navigation')}>
      <ul className="db-project-sidebar-list">
        {SMART_VIEWS.map(({ view, label, icon }) => {
          const count = counts.smart[view]
          return (
            <li className="db-project-sidebar-row" key={view}>
              <button
                type="button"
                className="db-nav-item"
                aria-current={page.name === 'project-tasks' && page.view === view ? 'page' : undefined}
                onClick={() => {
                  controller.navigate({ name: 'project-tasks', view })
                }}
              >
                <Icon name={icon} />
                <span className="db-nav-label">{t(label)}</span>
              </button>
              {count > 0 ? <span className="db-project-sidebar-badge" aria-label={t('nav.count', { count })}>{count}</span> : null}
            </li>
          )
        })}
      </ul>

      <div className="db-project-sidebar-heading db-project-sidebar-row">
        <button
          type="button"
          className="db-nav-item"
          aria-current={page.name === 'projects' ? 'page' : undefined}
          onClick={() => {
            controller.navigate({ name: 'projects' })
          }}
        >
          <span className="db-nav-label">{t('projects.all')}</span>
        </button>
        <button
          type="button"
          className="db-icon-button"
          aria-label={t('projects.folder.create')}
          title={t('projects.folder.create')}
          onClick={() => {
            setMenu(null)
            setInlineEdit({ kind: 'create-folder' })
          }}
        >
          <Icon name="plus" />
        </button>
      </div>

      {inlineEdit?.kind === 'create-folder' ? (
        <div className="db-project-sidebar-edit-item">
          <SidebarInlineForm
            label={t('projects.folder.name')}
            initial=""
            onSave={async (value) => {
              const folder = await controller.api.call('projects.createFolder', { name: value })
              setCollapsed((previous) => {
                if (!previous.has(folder.id)) return previous
                const next = new Set(previous)
                next.delete(folder.id)
                return next
              })
              controller.bump(['projects'])
              setInlineEdit(null)
            }}
            onCancel={() => {
              setInlineEdit(null)
            }}
          />
        </div>
      ) : null}

      {failure === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, failure) })}</p>}
      {projects.data !== null && ungrouped.length === 0 && folderList.length === 0
        ? <p className="db-nav-empty">{t('nav.noProjects')}</p>
        : null}

      {ungrouped.length === 0 ? null : (
        <ul className="db-project-sidebar-list">
          {ungrouped.map(projectLink)}
        </ul>
      )}

      {folderList.length === 0 ? null : (
        <div className="db-project-sidebar-group">
          {ungrouped.length > 0 ? <div className="db-project-sidebar-subhead">{t('projects.section.folders')}</div> : null}
          <ul className="db-project-sidebar-list">
            {folderList.map((folder) => {
              const expanded = !collapsed.has(folder.id)
              const children = byFolder.get(folder.id) ?? []
              const childrenId = `${navId}-${folder.id}`
              const menuOpen = menu?.kind === 'folder' && menu.id === folder.id
              const menuLabel = t('projects.menu.folder', { name: folder.name })
              const folderTaskCount = children.reduce((sum, child) => sum + (counts.projectCounts.get(child.id) ?? 0), 0)
              const renamingThis = inlineEdit?.kind === 'rename-folder' && inlineEdit.folder.id === folder.id
              return (
                <li key={folder.id}>
                  {renamingThis ? (
                    <div className="db-project-sidebar-edit-item">
                      <SidebarInlineForm
                        label={t('projects.folder.name')}
                        initial={folder.name}
                        onSave={async (value) => {
                          if (value !== folder.name) {
                            await controller.api.call('projects.renameFolder', { id: folder.id, name: value })
                            controller.bump(['projects'])
                            controller.toast(t('projects.folder.renamed'))
                          }
                          setInlineEdit(null)
                        }}
                        onCancel={() => {
                          setInlineEdit(null)
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      className="db-project-sidebar-row"
                      data-menu-open={menuOpen || undefined}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setMenu({ kind: 'folder', id: folder.id })
                      }}
                    >
                      <button
                        type="button"
                        className="db-nav-item db-project-sidebar-folder"
                        aria-expanded={expanded}
                        aria-controls={childrenId}
                        title={folder.name}
                        onClick={() => {
                          setCollapsed((previous) => {
                            const next = new Set(previous)
                            if (next.has(folder.id)) next.delete(folder.id)
                            else next.add(folder.id)
                            return next
                          })
                        }}
                      >
                        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
                        <Icon name="folder" />
                        <span className="db-nav-label">{folder.name}</span>
                      </button>
                      <span className="db-project-sidebar-tail">
                        {folderTaskCount > 0
                          ? <span className="db-project-sidebar-badge db-sidebar-hide-hover" aria-label={t('nav.count', { count: folderTaskCount })}>{folderTaskCount}</span>
                          : null}
                        <Popover
                          open={menuOpen}
                          onClose={() => {
                            setMenu(null)
                          }}
                          label={menuLabel}
                          role="menu"
                          floating="right"
                          className="db-popover-menu"
                          trigger={(
                            <button
                              type="button"
                              className="db-icon-button db-project-sidebar-more"
                              aria-label={menuLabel}
                              title={menuLabel}
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              onClick={() => {
                                setMenu(menuOpen ? null : { kind: 'folder', id: folder.id })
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
                              setMenu(null)
                              setInlineEdit({ kind: 'rename-folder', folder })
                            }}
                          >
                            <Icon name="pencil" />
                            {t('projects.folder.rename')}
                          </button>
                          <div className="db-menu-sep" role="separator" />
                          <button
                            type="button"
                            className="db-menu-item db-menu-item-danger"
                            role="menuitem"
                            onClick={() => {
                              run(deleteFolder(folder))
                            }}
                          >
                            <Icon name="trash" />
                            {t('projects.folder.deleteItem')}
                          </button>
                        </Popover>
                      </span>
                    </div>
                  )}
                  <ul className="db-project-sidebar-children" id={childrenId} hidden={!expanded}>
                    {children.length === 0 ? <li className="db-nav-empty">{t('projects.folder.empty')}</li> : children.map(projectLink)}
                  </ul>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </nav>
  )
}

function SidebarInlineForm({ label, initial, onSave, onCancel }: {
  label: string
  initial: string
  onSave: (value: string) => Promise<void>
  onCancel: () => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [value, setValue] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const settled = useRef(false)

  const submit = async (): Promise<void> => {
    if (settled.current || saving) return
    const trimmed = value.trim()
    if (trimmed === '') {
      if (initial === '') {
        settled.current = true
        onCancel()
      } else {
        setError(describeError(locale, { code: 'daybook/project/name-required' }))
      }
      return
    }
    settled.current = true
    setSaving(true)
    setError(null)
    try {
      await onSave(trimmed)
    } catch (failure: unknown) {
      settled.current = false
      setSaving(false)
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  const onFormSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(submit())
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      settled.current = true
      onCancel()
    }
  }

  return (
    <form className="db-sidebar-inline-form" onSubmit={onFormSubmit}>
      <div className="db-sidebar-inline-row">
        <input
          className="db-input db-input-small"
          aria-label={label}
          placeholder={label}
          value={value}
          disabled={saving}
          autoFocus
          onChange={(event) => {
            setValue(event.target.value)
            setError(null)
          }}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="db-button db-button-small db-button-primary" disabled={saving || value.trim() === ''}>
          {t('common.save')}
        </button>
      </div>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </form>
  )
}
