// 所有项目（V0.1.2 spec 5.10）：按文件夹分组的项目表，「不分组」在最前，文件夹按接口返回的顺序，组内也是接口的顺序；
// 每行一个名字和一行意图，右侧写未完成数（0 时分「全部完成 / 还没有任务」）；已归档的收在底部「› 已归档 N」里，行上写归档图标和「已归档」。
// 行和文件夹组头都有「⋯」、右键和 ⇧F10 菜单，和侧栏树共用 project-actions 里的菜单；改名就地进行（回车或失焦生效，Esc 放弃）。
// 键盘：活跃项目是一个 roving 组（↑↓ Home End 跨文件夹分组），已归档的行是另一个，各占一个 Tab 停点。

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement } from 'react'
import type { Id, Project, ProjectFolder } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { ProjectFormDialog } from '../dialogs/ProjectFormDialog.tsx'
import { useBack, useController, useQuery } from '../hooks.ts'
import { archiveProjectFlow, AppPortal, deleteFolderFlow, folderMenuEntries, NEW_FOLDER_EVENT, pluralKey, projectMenuEntries } from '../projects/project-actions.tsx'

type Group = 'active' | 'archived'
type MenuState = { kind: 'project' | 'folder'; id: Id; anchor: MenuAnchor; trigger: HTMLElement | null }
interface Renaming { kind: 'project' | 'folder'; id: Id; draft: string; error: string | null }

export function ProjectsPage(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const openTasks = useQuery('tasks.list', { includeDone: false }, ['tasks', 'projects'])
  const allTasks = useQuery('tasks.list', { includeDone: true }, ['tasks', 'projects'])
  const [archOpen, setArchOpen] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [renaming, setRenaming] = useState<Renaming | null>(null)
  const [creatingIn, setCreatingIn] = useState<{ folderId: Id | null } | null>(null)
  const [stops, setStops] = useState<Record<Group, Id | null>>({ active: null, archived: null })
  const root = useRef<HTMLDivElement>(null)
  const archToggle = useRef<HTMLButtonElement>(null)
  const menuTrigger = useRef<HTMLElement | null>(null)

  const all = projects.data ?? []
  const folderList = folders.data ?? []
  const active = all.filter(project => project.archivedAt === null)
  const archived = all.filter(project => project.archivedAt !== null)
  const failed = projects.error ?? folders.error
  const loading = failed === null && (projects.data === null || folders.data === null)

  const openCounts = useMemo(() => {
    const counts = new Map<Id, number>()
    for (const item of openTasks.data ?? []) {
      const { projectId } = item.task
      if (projectId !== null) counts.set(projectId, (counts.get(projectId) ?? 0) + 1)
    }
    return counts
  }, [openTasks.data])
  const totalCounts = useMemo(() => {
    const counts = new Map<Id, number>()
    for (const item of allTasks.data ?? []) {
      const { projectId } = item.task
      if (projectId !== null) counts.set(projectId, (counts.get(projectId) ?? 0) + 1)
    }
    return counts
  }, [allTasks.data])

  const groups: Array<{ folder: ProjectFolder | null; items: Project[] }> = []
  const ungrouped = active.filter(project => project.folderId === null || !folderList.some(folder => folder.id === project.folderId))
  if (ungrouped.length > 0) groups.push({ folder: null, items: ungrouped })
  for (const folder of folderList) groups.push({ folder, items: active.filter(project => project.folderId === folder.id) })

  const folderOf = (id: Id | null): ProjectFolder | undefined => folderList.find(folder => folder.id === id)

  const stopOf = (group: Group, list: Project[]): Id | null => {
    const remembered = stops[group]
    return remembered !== null && list.some(project => project.id === remembered) ? remembered : (list[0]?.id ?? null)
  }
  const activeStop = stopOf('active', active)
  const archivedStop = stopOf('archived', archived)

  const rowButtons = (group: Group): HTMLElement[] => [...(root.current?.querySelectorAll<HTMLElement>(`.db-projects-row-btn[data-roving="${group}"]`) ?? [])]

  const focusRow = (id: Id): void => {
    requestAnimationFrame(() => {
      root.current?.querySelector<HTMLElement>(`[data-ap-row="${id}"] .db-projects-row-btn`)?.focus()
    })
  }

  // ───── 菜单 ─────
  const openMenu = (state: MenuState): void => {
    menuTrigger.current = state.trigger
    setMenu(state)
  }
  const menuAtButton = (kind: 'project' | 'folder', id: Id, button: HTMLElement): void => {
    openMenu({ kind, id, anchor: { rect: button.getBoundingClientRect() }, trigger: button })
  }
  const onContextMenu = (kind: 'project' | 'folder', id: Id, trigger: HTMLElement | null) => (event: MouseEvent): void => {
    if ((event.target as HTMLElement).closest('input') !== null) return
    event.preventDefault()
    openMenu({ kind, id, anchor: { x: event.clientX, y: event.clientY }, trigger })
  }

  const startRename = (kind: 'project' | 'folder', id: Id): void => {
    const name = kind === 'project' ? all.find(project => project.id === id)?.name : folderOf(id)?.name
    if (name === undefined) return
    setRenaming({ kind, id, draft: name, error: null })
  }

  const archiveFromPage = async (project: Project): Promise<void> => {
    const result = await archiveProjectFlow(controller, project, openCounts.get(project.id) ?? 0)
    if (result !== null) requestAnimationFrame(() => archToggle.current?.focus())
  }

  const menuItems = (state: MenuState): MenuEntry[] => {
    if (state.kind === 'folder') {
      const folder = folderOf(state.id)
      if (folder === undefined) return []
      return folderMenuEntries({
        t,
        onRename: () => { startRename('folder', folder.id) },
        onNewProject: () => { setCreatingIn({ folderId: folder.id }) },
        onDelete: () => {
          run((async () => {
            const first = projects.data?.find(project => project.folderId === folder.id && project.archivedAt === null)
            if ((await deleteFolderFlow(controller, folder)) !== null && first !== undefined) focusRow(first.id)
          })())
        },
      })
    }
    const project = all.find(item => item.id === state.id)
    if (project === undefined) return []
    return projectMenuEntries({
      controller,
      t,
      project,
      folders: folderList,
      onRename: () => { startRename('project', project.id) },
      // 等菜单收起、焦点回到行之后再让侧栏起行内输入，否则输入框一拿到焦点就被菜单的焦点归还抢走而失焦放弃
      onNewFolder: () => {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent(NEW_FOLDER_EVENT, { detail: { projectId: project.id } }))
        }, 0)
      },
      onArchive: () => { run(archiveFromPage(project)) },
      onOpen: () => { controller.navigate({ name: 'project', id: project.id }) },
    })
  }

  // ───── 就地改名 ─────
  const renameRef = useRef(renaming)
  renameRef.current = renaming
  const settled = useRef(false)
  const finishRename = async (how: 'enter' | 'blur' | 'cancel'): Promise<void> => {
    const current = renameRef.current
    if (current === null || settled.current) return
    const back = (): void => {
      if (how === 'blur') return
      if (current.kind === 'project') focusRow(current.id)
      else requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-ap-folder="${current.id}"] .db-projects-fmore`)?.focus())
    }
    if (how === 'cancel') {
      settled.current = true
      setRenaming(null)
      back()
      return
    }
    const value = current.draft.trim()
    if (value === '') {
      if (how === 'blur') {
        settled.current = true
        setRenaming(null)
        return
      }
      setRenaming({ ...current, error: current.kind === 'project' ? describeError(locale, { code: 'daybook/project/name-required' }) : t('projects.page.errFolderName') })
      return
    }
    const original = current.kind === 'project' ? all.find(project => project.id === current.id)?.name : folderOf(current.id)?.name
    settled.current = true
    if (value === original) {
      setRenaming(null)
      back()
      return
    }
    try {
      if (current.kind === 'project') await controller.api.call('projects.update', { id: current.id, name: value })
      else await controller.api.call('projects.renameFolder', { id: current.id, name: value })
      controller.bump(['projects'])
      setRenaming(null)
      if (current.kind === 'folder') controller.toast(t('projects.folder.renamed'))
      back()
    } catch (error: unknown) {
      settled.current = false
      setRenaming({ ...current, error: t('projects.page.renameFailed', { reason: describeError(locale, errorInfoOf(error)) }) })
      requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>('.db-projects-rename-input')?.focus())
    }
  }
  useEffect(() => {
    if (renaming === null) {
      settled.current = false
      return
    }
    const input = root.current?.querySelector<HTMLInputElement>('.db-projects-rename-input')
    if (input !== null && input !== undefined && document.activeElement !== input) {
      input.focus()
      input.select()
    }
    // 只在开始改名时聚焦并全选；之后键入、出错都不再抢焦点。
  }, [renaming?.kind, renaming?.id])

  const renameInput = (label: string, className: string): ReactElement => (
    <input
      className={`db-input-bare db-projects-rename-input ${className}`}
      value={renaming?.draft ?? ''}
      placeholder={label}
      aria-label={label}
      aria-invalid={renaming?.error === null || renaming === null ? undefined : true}
      aria-describedby={renaming?.error === null || renaming === null ? undefined : 'db-projects-rename-err'}
      spellCheck={false}
      autoComplete="off"
      onChange={(event) => {
        const value = event.target.value
        setRenaming(current => (current === null ? current : { ...current, draft: value, error: null }))
      }}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        if (event.key === 'Enter') {
          event.preventDefault()
          run(finishRename('enter'))
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          run(finishRename('cancel'))
        }
      }}
      onBlur={() => {
        run(finishRename('blur'))
      }}
    />
  )

  // ───── 行 ─────
  const onRowKeyDown = (group: Group, project: Project) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault()
      const tools = event.currentTarget.parentElement?.querySelector<HTMLElement>('.db-projects-row-tools button') ?? event.currentTarget
      openMenu({ kind: 'project', id: project.id, anchor: { rect: tools.getBoundingClientRect() }, trigger: event.currentTarget })
      return
    }
    const rows = rowButtons(group)
    const at = rows.indexOf(event.currentTarget)
    let next: HTMLElement | undefined
    if (event.key === 'ArrowDown') {
      next = rows[at + 1]
    } else if (event.key === 'ArrowUp') {
      if (at === 0 && group === 'archived') {
        event.preventDefault()
        archToggle.current?.focus()
        return
      }
      next = rows[at - 1]
    } else if (event.key === 'Home') next = rows[0]
    else if (event.key === 'End') next = rows[rows.length - 1]
    else return
    event.preventDefault()
    next?.focus()
  }

  const rowRight = (project: Project, isArchived: boolean): ReactElement => {
    if (isArchived) {
      return (
        <span className="db-projects-row-arch">
          <Icon name="archive" className="db-icon-12" />
          <span>{t('projects.page.archivedRow')}</span>
        </span>
      )
    }
    const open = openCounts.get(project.id) ?? 0
    const text = open > 0
      ? t(pluralKey(controller, 'projects.page.rowOpen', open), { n: open })
      : t((totalCounts.get(project.id) ?? 0) > 0 ? 'projects.page.allDone' : 'projects.page.noTasks')
    const aria = open > 0 ? t(pluralKey(controller, 'projects.page.rowOpenAria', open), { n: open }) : text
    return <span className="db-projects-row-open" aria-label={aria}>{text}</span>
  }

  // 行和组头是渲染函数而不是组件：改名时输入框不能因为重画而重新挂载（会丢焦点）。
  const projectRow = (project: Project, group: Group): ReactElement => {
    const isArchived = group === 'archived'
    const intent = project.intent.trim()
    const where = isArchived ? folderOf(project.folderId ?? null) : undefined
    const intentNode = (
      <span className="db-projects-row-intent" {...(intent === '' ? { 'data-empty': '' } : {})}>
        {where === undefined
          ? null
          : (
            <>
              <span className="db-projects-row-where"><Icon name="folder" className="db-icon-12" />{where.name}</span>
              <span aria-hidden="true"> · </span>
            </>
          )}
        {intent === '' ? t('projects.page.intentEmpty') : intent}
      </span>
    )
    if (renaming?.kind === 'project' && renaming.id === project.id) {
      return (
        <div key={project.id} className={`db-projects-row db-projects-row-editing ${colorClass(project.color)}`} role="listitem" data-ap-row={project.id}>
          <div className="db-projects-row-btn">
            <span className="db-dot" />
            <span className="db-projects-row-text">
              {renameInput(t('projects.page.renameProject'), 'db-projects-row-name')}
              {intentNode}
            </span>
            {rowRight(project, isArchived)}
          </div>
          {renaming.error === null ? null : <span className="db-field-error db-projects-rename-err" id="db-projects-rename-err" role="alert">{renaming.error}</span>}
        </div>
      )
    }
    const menuOpen = menu?.kind === 'project' && menu.id === project.id
    const stop = group === 'active' ? activeStop : archivedStop
    return (
      <div key={project.id} className={`db-projects-row ${colorClass(project.color)}`} role="listitem" data-ap-row={project.id} {...(isArchived ? { 'data-archived': '' } : {})} {...(menuOpen ? { 'data-menu-open': '' } : {})}>
        <button
          type="button"
          className="db-projects-row-btn db-focus-inset"
          data-roving={group}
          tabIndex={stop === project.id ? 0 : -1}
          title={project.name}
          aria-keyshortcuts="Enter Shift+F10"
          onFocus={() => {
            setStops(current => (current[group] === project.id ? current : { ...current, [group]: project.id }))
          }}
          onClick={() => {
            controller.navigate({ name: 'project', id: project.id })
          }}
          onKeyDown={onRowKeyDown(group, project)}
          onContextMenu={onContextMenu('project', project.id, null)}
        >
          <span className="db-dot" />
          <span className="db-projects-row-text">
            <span className="db-projects-row-name">{project.name}</span>
            {intentNode}
          </span>
          {rowRight(project, isArchived)}
        </button>
        <span className="db-projects-row-tools">
          <Button
            iconOnly
            icon="more"
            tabIndex={-1}
            label={t('projects.menu.project', { name: project.name })}
            tip={t('projects.page.moreTip')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              if (menuOpen) setMenu(null)
              else menuAtButton('project', project.id, event.currentTarget)
            }}
          />
        </span>
      </div>
    )
  }

  const groupHead = (folder: ProjectFolder | null): ReactElement => {
    if (folder === null) {
      return (
        <div className="db-task-group-head db-projects-group-head">
          <h2 className="db-task-group-title db-projects-group-title">
            <svg className="db-icon db-icon-12" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <circle cx="8" cy="8" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.1 1.95" />
            </svg>
            <span>{t('projects.page.groupNone')}</span>
          </h2>
        </div>
      )
    }
    if (renaming?.kind === 'folder' && renaming.id === folder.id) {
      return (
        <>
          <div className="db-task-group-head db-projects-group-head db-projects-group-editing" data-ap-folder={folder.id}>
            <Icon name="folder" className="db-icon-12" />
            {renameInput(t('projects.folder.name'), 'db-projects-folder-input')}
          </div>
          {renaming.error === null ? null : <span className="db-field-error db-projects-rename-err db-projects-rename-err-head" id="db-projects-rename-err" role="alert">{renaming.error}</span>}
        </>
      )
    }
    const menuOpen = menu?.kind === 'folder' && menu.id === folder.id
    return (
      <div
        className="db-task-group-head db-projects-group-head"
        data-ap-folder={folder.id}
        {...(menuOpen ? { 'data-menu-open': '' } : {})}
        onContextMenu={onContextMenu('folder', folder.id, null)}
      >
        <h2 className="db-task-group-title db-projects-group-title">
          <Icon name="folder" className="db-icon-12" />
          <span>{folder.name}</span>
        </h2>
        <Tooltip text={t('projects.page.folderTip')}>
          <Button
            iconOnly
            icon="more"
            size="sm"
            className="db-projects-fmore"
            label={t('projects.menu.folder', { name: folder.name })}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              if (menuOpen) setMenu(null)
              else menuAtButton('folder', folder.id, event.currentTarget)
            }}
          />
        </Tooltip>
      </div>
    )
  }

  // ───── 页面 ─────
  const noun = (key: 'projects.page.countProjects' | 'projects.page.countFolders', n: number): string => t(pluralKey(controller, key, n), { n })
  const sub = failed === null && !loading && (all.length > 0 || folderList.length > 0)
    ? `${noun('projects.page.countProjects', active.length)} · ${noun('projects.page.countFolders', folderList.length)}`
    : undefined
  const newProject = (): void => {
    setCreatingIn({ folderId: null })
  }
  const empty = all.length === 0 && folderList.length === 0

  let body: ReactElement
  if (failed !== null) {
    body = (
      <div className="db-inline-error" role="alert">
        <Icon name="warning" />
        <span>{t('common.loadFailed', { reason: describeError(locale, failed) })}</span>
        <Button size="sm" label={t('projects.page.retry')} onClick={() => { projects.reload(); folders.reload() }} />
      </div>
    )
  } else if (loading) {
    const row = (a: number, b: number, key: number): ReactElement => (
      <div className="db-projects-skel-row" key={key}>
        <Skeleton width={8} height={8} style={{ borderRadius: '50%', justifySelf: 'center' }} />
        <div className="db-projects-skel-text"><Skeleton width={a} height={12} /><Skeleton width={b} height={10} /></div>
        <Skeleton width={52} height={10} />
      </div>
    )
    body = (
      <div className="db-projects-loading" role="status" aria-label={t('projects.page.loading')}>
        {[[56, [[120, 280]]], [48, [[96, 200]]], [48, [[140, 340], [88, 240]]]].map(([width, rows], index) => (
          <section className="db-task-group" key={index}>
            <div className="db-task-group-head db-projects-group-head"><Skeleton width={width as number} height={12} style={{ alignSelf: 'center' }} /></div>
            {(rows as number[][]).map(([a, b], i) => row(a as number, b as number, i))}
          </section>
        ))}
      </div>
    )
  } else if (empty) {
    body = (
      <EmptyState
        icon={<Icon name="folder" className="db-icon-20" />}
        title={t('projects.page.emptyTitle')}
        text={t('projects.page.emptyText')}
        action={<Button variant="primary" icon="plus" label={t('projects.new')} onClick={newProject} />}
      />
    )
  } else {
    body = (
      <>
        {groups.map((group) => {
          const name = group.folder?.name ?? t('projects.page.groupNone')
          const label = t('projects.page.groupLabel', { name, count: noun('projects.page.countProjects', group.items.length) })
          const archivedHere = group.folder !== null && archived.some(project => project.folderId === group.folder?.id)
          return (
            <section className="db-task-group db-projects-group" key={group.folder?.id ?? 'none'} aria-label={label}>
              {groupHead(group.folder)}
              <div role="list" aria-label={name}>
                {group.items.length > 0
                  ? group.items.map(project => projectRow(project, 'active'))
                  : (
                    <div className="db-projects-empty-row" role="listitem">
                      <span>{t(archivedHere ? 'projects.page.folderAllArchived' : 'projects.page.folderEmpty')}</span>
                      <Button
                        variant="quiet"
                        size="sm"
                        icon="plus"
                        label={t('projects.page.folderNewHere')}
                        onClick={() => {
                          setCreatingIn({ folderId: group.folder?.id ?? null })
                        }}
                      />
                    </div>
                  )}
              </div>
            </section>
          )
        })}
        {archived.length === 0
          ? null
          : (
            <>
              <button
                ref={archToggle}
                type="button"
                className="db-collapsed-toggle db-projects-arch-toggle"
                aria-expanded={archOpen}
                aria-label={t(pluralKey(controller, archOpen ? 'projects.page.archivedHide' : 'projects.page.archivedShow', archived.length), { n: archived.length })}
                onClick={() => {
                  setArchOpen(value => !value)
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown' || !archOpen) return
                  event.preventDefault()
                  rowButtons('archived')[0]?.focus()
                }}
              >
                <Icon name="chevron-right" className="db-icon-12" />
                {t('projects.page.archivedToggle')} {archived.length}
              </button>
              {archOpen
                ? (
                  <div className="db-collapsed-group" role="list" aria-label={t('projects.page.archivedToggle')}>
                    {archived.map(project => projectRow(project, 'archived'))}
                  </div>
                )
                : null}
            </>
          )}
      </>
    )
  }

  return (
    <>
      <PageHead
        column
        back={useBack()}
        title={t('projects.title')}
        sub={sub}
        actions={loading
          ? undefined
          : (
            <Tooltip text={t('projects.new')}>
              <Button variant="quiet" icon="plus" label={t('projects.new')} onClick={newProject} />
            </Tooltip>
          )}
      />
      <div className="db-page-scroll">
        <div className="db-projects-page db-col" ref={root}>
          {body}
        </div>
      </div>
      {menu === null
        ? null
        : (
          <ContextMenu
            key={`${menu.kind}:${menu.id}`}
            anchor={menu.anchor}
            items={menuItems(menu)}
            label={menu.kind === 'folder'
              ? t('projects.menu.folder', { name: folderOf(menu.id)?.name ?? '' })
              : t('projects.menu.project', { name: all.find(project => project.id === menu.id)?.name ?? '' })}
            triggerRef={menuTrigger}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
      {creatingIn === null
        ? null
        : (
          <AppPortal>
            <ProjectFormDialog
              folderId={creatingIn.folderId}
              onClose={() => {
                setCreatingIn(null)
              }}
            />
          </AppPortal>
        )}
    </>
  )
}
