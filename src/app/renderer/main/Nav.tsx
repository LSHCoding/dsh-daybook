// 左侧导航（V0.1.2 spec 4.8～4.10、4.17）：顶行是红绿灯让位 + 搜索框；三组固定导航（日历 / 专注 / 收件箱，今天 / 接下来 7 天 / 无项目，
// 回顾：复盘 / 规划 / 待确认）；「项目」小标题（进所有项目）和 ＋ 菜单；项目树（role=tree，单独滚动，一组一个 Tab 停点）；会话卡；底栏设置和连接状态。
// 导航行是容器，主按钮和尾位是兄弟元素；项目树的行本身是 treeitem（aria-level、文件夹 aria-expanded / aria-owns），「⋯」是行里的子按钮。
// 计数都右对齐到同一条线。当前页整行选中底 + 字重 600 + 图标强调色，不画左侧标记条。
// 项目树并入原来的 ProjectSidebar：文件夹折叠、行内改名和新建文件夹、项目菜单（改名、颜色、移到文件夹、生成复盘、归档）、文件夹菜单。

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { addDays, dayRange } from '../../../shared/time.ts'
import type { Id, Project, ProjectFolder, UiPage } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../ui/ContextMenu.tsx'
import { Icon } from '../ui/icons.tsx'
import { Tooltip } from '../ui/Tooltip.tsx'
import { ConnectionStatus } from './ConnectionStatus.tsx'
import { dropEntriesOnProject, hasEntryDrag } from './entry-actions.ts'
import { useController, useMain, useQuery, useToday } from './hooks.ts'
import { ProjectFormDialog } from './dialogs/ProjectFormDialog.tsx'
import { AppPortal, archiveProjectFlow, deleteFolderFlow, folderMenuEntries, moveProject, NEW_FOLDER_EVENT, projectMenuEntries } from './projects/project-actions.tsx'
import { SearchField } from './SearchField.tsx'
import { SessionCard } from './SessionCard.tsx'
import { pluralUiKey } from '../../../shared/i18n/ui.ts'

// 导航行的图标（16 视框、1.5 线宽，照原型 app.js 的 ICONS）。ui/icons.tsx 补齐这几种以后可以换过去。
const S1 = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' } as const
const NAV_GLYPHS = {
  calendar: <><rect x="2.5" y="3.25" width="11" height="10.25" rx="2" {...S1} /><path d="M2.5 6.5h11M5.5 1.9v2.6M10.5 1.9v2.6" {...S1} /></>,
  focus: <><circle cx="8" cy="9" r="5" {...S1} /><path d="M8 9V6.6M6.4 1.9h3.2M12.2 4.4l.9-.9" {...S1} /></>,
  inbox: <><path d="M2.5 9.4 4 4.3a1 1 0 0 1 .96-.72h6.08a1 1 0 0 1 .96.72l1.5 5.1v3.1a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" {...S1} /><path d="M2.6 9.4h3l.9 1.6h3l.9-1.6h3" {...S1} /></>,
  star: <path d="M8 2.2l1.75 3.55 3.9.57-2.83 2.76.67 3.88L8 11.12l-3.49 1.84.67-3.88L2.35 6.32l3.9-.57z" {...S1} />,
  next7: <><rect x="2.5" y="3.25" width="11" height="10.25" rx="2" {...S1} /><path d="M2.5 6.5h11M5.5 1.9v2.6M10.5 1.9v2.6M6 10h3.8M8.6 8.7 9.9 10l-1.3 1.3" {...S1} /></>,
  noproject: <circle cx="8" cy="8" r="5.25" {...S1} strokeDasharray="2.1 1.95" />,
  review: <><path d="M2.9 8a5.1 5.1 0 1 0 1.5-3.6" {...S1} /><path d="M2.6 2.6v2.4H5M8 5.4V8l1.8 1.1" {...S1} /></>,
  plan: <><path d="M2.5 4.3 6 2.9l4 1.4 3.5-1.4v8.8L10 13.1l-4-1.4-3.5 1.4z" {...S1} /><path d="M6 2.9v8.8M10 4.3v8.8" {...S1} /></>,
  confirm: <path d="M2.5 4.4l1.2 1.2 2.1-2.2M2.5 10.1l1.2 1.2 2.1-2.2M8 4.6h5.5M8 10.3h5.5" {...S1} />,
  settings: <><circle cx="8" cy="8" r="2" {...S1} /><path d="M8 1.9v1.6M8 12.5v1.6M14.1 8h-1.6M3.5 8H1.9M12.3 3.7l-1.1 1.1M4.8 11.2l-1.1 1.1M12.3 12.3l-1.1-1.1M4.8 4.8 3.7 3.7" {...S1} /><circle cx="8" cy="8" r="4.3" {...S1} /></>,
  folder: <path d="M2.5 4.6a1 1 0 0 1 1-1h2.9l1.5 1.5h4.6a1 1 0 0 1 1 1v5.8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" {...S1} />,
  chevDown: <path d="m4.5 6.25 3.5 3.5 3.5-3.5" {...S1} />,
} as const

type GlyphName = keyof typeof NAV_GLYPHS

function NavGlyph({ name, className = 'db-nav-icon' }: { name: GlyphName; className?: string }): ReactElement {
  return <svg className={`db-icon ${className}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">{NAV_GLYPHS[name]}</svg>
}

/** 导航行：行是容器，主按钮占满，后面是同宽的尾位（导航行留空，计数都对齐到同一条线）。 */
function NavItem({ current, glyph, label, extra, onClick, className, focusKey }: {
  current: boolean
  glyph: GlyphName
  label: string
  extra?: ReactNode
  onClick: () => void
  className?: string
  /** data-fk：快速查找打开收件箱记录后把焦点交给这一行（spec/search.md 4.1）。 */
  focusKey?: string
}): ReactElement {
  return (
    <div className={`db-nav-item${className === undefined ? '' : ` ${className}`}`} aria-current={current ? 'page' : undefined}>
      <button type="button" className="db-nav-btn db-focus-inset" data-fk={focusKey} aria-current={current ? 'page' : undefined} onClick={onClick}>
        <NavGlyph name={glyph} />
        <span className="db-nav-label">{label}</span>
        {extra}
      </button>
      <span className="db-nav-trail" />
    </div>
  )
}

function Count({ value }: { value: number | null | undefined }): ReactElement | null {
  return value === null || value === undefined || value === 0 ? null : <span className="db-count">{value}</span>
}

type MenuState =
  | { kind: 'project'; id: Id; anchor: MenuAnchor }
  | { kind: 'folder'; id: Id; anchor: MenuAnchor }
  | { kind: 'new'; anchor: MenuAnchor }

type InlineEdit = { kind: 'create-folder'; moveProjectId?: Id } | { kind: 'rename-folder'; id: Id } | { kind: 'rename-project'; id: Id }

export function Nav(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const page = useMain(state => state.page)
  const tz = useMain(state => state.tz)
  const today = useToday()
  const inboxCount = useMain(state => state.inboxCount)
  const pending = useMain(state => state.status?.pendingProposals ?? 0)
  // 复盘生成结果还没看的小点（reviews 组）：完成、失败、解析失败算，用户自己取消的不算；有没生成成的画橙色，否则是 AI 色。
  const unseenReviews = (state: { jobs: ReadonlyArray<{ kind: string; state: string; seen: boolean }> }): Array<{ state: string }> => state.jobs.filter(job => job.kind === 'review' && job.state !== 'streaming' && job.state !== 'cancelled' && !job.seen)
  const reviewResults = useMain(state => unseenReviews(state).length)
  const reviewFailed = useMain(state => unseenReviews(state).filter(job => job.state !== 'done').length)
  // 规划生成结果还没看的小点（plan 组），做法同复盘；人在规划页上时不画（结果就在眼前）。
  const unseenPlans = (state: { jobs: ReadonlyArray<{ kind: string; state: string; seen: boolean }> }): Array<{ state: string }> => state.jobs.filter(job => job.kind === 'plan' && job.state !== 'streaming' && job.state !== 'cancelled' && !job.seen)
  const planResults = useMain(state => unseenPlans(state).length)
  const planFailed = useMain(state => unseenPlans(state).filter(job => job.state !== 'done').length)
  const dataError = useMain(state => state.status?.dataError ?? null)
  const current = useMain(state => state.current)
  // 带归档的：正打开的已归档项目要留在树里（inTree），默认的列表不含它。
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const activeTasks = useQuery('tasks.list', { includeDone: false }, ['tasks', 'projects'])
  const windowRange = useMemo(() => dayRange(today, addDays(today, 7), tz), [today, tz])
  const calendarWindow = useQuery('blocks.range', { from: windowRange.start, to: windowRange.end }, ['blocks', 'tasks', 'projects'])
  const conversation = useQuery('conversations.get', page.name === 'conversation' ? { id: page.id } : null, ['conversations'])
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [inlineEdit, setInlineEdit] = useState<InlineEdit | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<Id>>(() => new Set())
  const [newProject, setNewProject] = useState<{ folderId: Id | null } | null>(null)
  const [lastFocused, setLastFocused] = useState<string | null>(null)
  const menuTrigger = useRef<HTMLElement | null>(null)
  const tree = useRef<HTMLDivElement>(null)
  const navId = useId()

  // 所有项目页行菜单的「移到文件夹 › 新建文件夹…」：在侧栏树里起一个行内新建，建好后把那个项目移进去
  useEffect(() => {
    const onRequest = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: Id }>).detail
      setInlineEdit(detail.projectId === undefined ? { kind: 'create-folder' } : { kind: 'create-folder', moveProjectId: detail.projectId })
    }
    window.addEventListener(NEW_FOLDER_EVENT, onRequest)
    return () => { window.removeEventListener(NEW_FOLDER_EVENT, onRequest) }
  }, [])

  const calendar = page.name === 'week' || page.name === 'month'
  const go = (target: UiPage) => () => {
    controller.navigate(target)
  }

  // 计数（原 ProjectSidebar）：今天 = 今天截止或今天有计划块；接下来 7 天 = 明天到第 7 天截止或有计划块；无项目 = 没有项目的未完成任务。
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
    let noProject = 0
    for (const item of activeTasks.data ?? []) {
      const { task } = item
      if (task.projectId === null) noProject += 1
      else projectCounts.set(task.projectId, (projectCounts.get(task.projectId) ?? 0) + 1)
      if (task.dueDate === today || todayScheduled.has(task.id)) todayCount += 1
      if ((task.dueDate !== null && task.dueDate >= tomorrow && task.dueDate <= day7) || next7Scheduled.has(task.id)) next7Count += 1
    }
    return { projectCounts, today: todayCount, next7: next7Count, noProject }
  }, [activeTasks.data, calendarWindow.data, today, tz])

  // 数据文件打不开时计数读不出来，一个都不画（spec 4.21）。
  const count = (value: number | null): ReactElement | null => (dataError === null ? <Count value={value} /> : null)

  // 当前项目：项目页本身；对话记录页是它所属的项目（任务范围取任务所在项目，未附加范围的没有当前项）。
  let currentProject: Id | null = page.name === 'project' ? page.id : null
  if (page.name === 'conversation' && conversation.data !== null) {
    const { summary } = conversation.data
    const taskItem = summary.taskId === null ? undefined : activeTasks.data?.find(item => item.task.id === summary.taskId)
    const taskProject = taskItem?.task.projectId ?? null
    currentProject = summary.projectId ?? taskProject
  }

  const folderList = folders.data ?? []
  const allProjects = projects.data ?? []
  // 已归档的项目不进树，正打开着的那一个留在原位、带归档图标。
  const inTree = (project: Project): boolean => project.archivedAt === null || project.id === currentProject
  const byFolder = new Map<Id, Project[]>(folderList.map(folder => [folder.id, []]))
  const ungrouped: Project[] = []
  for (const project of allProjects) {
    if (!inTree(project)) continue
    const group = byFolder.get(project.folderId ?? '') ?? ungrouped
    group.push(project)
  }
  const failure = dataError ?? projects.error ?? folders.error
  const projectById = (id: Id): Project | undefined => allProjects.find(project => project.id === id)
  const folderById = (id: Id): ProjectFolder | undefined => folderList.find(folder => folder.id === id)

  // 树的 Tab 停点：上次在树里聚焦过的行，没有就当前项目，都没有用第一行（spec 4.17）。
  const visibleRows: string[] = []
  for (const project of ungrouped) visibleRows.push(project.id)
  for (const folder of folderList) {
    visibleRows.push(folder.id)
    if (!collapsed.has(folder.id)) for (const project of byFolder.get(folder.id) ?? []) visibleRows.push(project.id)
  }
  const tabStop = lastFocused !== null && visibleRows.includes(lastFocused)
    ? lastFocused
    : currentProject !== null && visibleRows.includes(currentProject) ? currentProject : (visibleRows[0] ?? null)

  // 滚动区高度取整到整行（spec 4.8）：最后一行不会被会话卡或底栏截成半行。
  useLayoutEffect(() => {
    const element = tree.current
    if (element === null || typeof ResizeObserver === 'undefined') return undefined
    const fit = (): void => {
      element.style.maxHeight = ''
      const rowHeight = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--db-nav-row-height')) || 28
      const available = element.getBoundingClientRect().height
      if (available <= 0) return
      element.style.maxHeight = `${Math.floor((available - 12) / rowHeight) * rowHeight + 12}px`
    }
    const observer = new ResizeObserver(fit)
    observer.observe(element.parentElement ?? element)
    fit()
    return () => {
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    if (currentProject === null) return
    const row = tree.current?.querySelector<HTMLElement>(`[data-row="${currentProject}"]`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [currentProject])

  const toggleFolder = (id: Id, open?: boolean): void => {
    setCollapsed((previous) => {
      const isOpen = !previous.has(id)
      if (open !== undefined && open === isOpen) return previous
      const next = new Set(previous)
      if (isOpen) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const archiveProject = async (project: Project): Promise<void> => {
    const result = await archiveProjectFlow(controller, project, counts.projectCounts.get(project.id) ?? 0)
    if (result !== null && page.name === 'project' && page.id === project.id) controller.navigate({ name: 'projects' })
  }

  const deleteFolder = async (folder: ProjectFolder): Promise<void> => {
    await deleteFolderFlow(controller, folder)
  }

  const menuItems = (state: MenuState): MenuEntry[] => {
    if (state.kind === 'new') {
      return [
        { key: 'project', label: t('nav.newProject'), icon: <Icon name="plus" />, onSelect: () => { setNewProject({ folderId: null }) } },
        { key: 'folder', label: t('nav.newFolder'), icon: <NavGlyph name="folder" className="" />, onSelect: () => { setInlineEdit({ kind: 'create-folder' }) } },
      ]
    }
    if (state.kind === 'folder') {
      const folder = folderById(state.id)
      if (folder === undefined) return []
      return folderMenuEntries({
        t,
        onRename: () => { setInlineEdit({ kind: 'rename-folder', id: folder.id }) },
        onNewProject: () => { setNewProject({ folderId: folder.id }) },
        toggle: { open: !collapsed.has(folder.id), run: () => { toggleFolder(folder.id) } },
        onDelete: () => { run(deleteFolder(folder)) },
      })
    }
    const project = projectById(state.id)
    if (project === undefined) return []
    return projectMenuEntries({
      controller,
      t,
      project,
      folders: folderList,
      onRename: () => { setInlineEdit({ kind: 'rename-project', id: project.id }) },
      onNewFolder: () => { setInlineEdit({ kind: 'create-folder' }) },
      onMoved: (folder) => {
        if (folder !== null) toggleFolder(folder.id, true)
      },
      onArchive: () => { run(archiveProject(project)) },
      onOpen: () => { controller.navigate({ name: 'project', id: project.id }) },
    })
  }

  const openMenu = (state: MenuState, trigger: HTMLElement | null): void => {
    menuTrigger.current = trigger
    setMenu(state)
  }

  const rectOf = (element: HTMLElement): MenuAnchor => ({ rect: element.getBoundingClientRect() })

  /** 树的键盘（spec 4.17）：↑↓ Home End 在可见行之间移动，→ 展开、← 收起文件夹，⇧F10 / 菜单键打开这一行的菜单。 */
  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    const target = event.target
    if (!(target instanceof HTMLElement) || target.dataset.roving !== 'tree') return
    const rows = [...(tree.current?.querySelectorAll<HTMLElement>('[data-roving="tree"]') ?? [])]
    const index = rows.indexOf(target)
    const row = target.closest<HTMLElement>('[data-row]')
    const id = row?.dataset.row ?? null
    const move = (to: number): void => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))]
      if (next === undefined) return
      event.preventDefault()
      next.focus()
    }
    if (event.key === 'ArrowDown') move(index + 1)
    else if (event.key === 'ArrowUp') move(index - 1)
    else if (event.key === 'Home') move(0)
    else if (event.key === 'End') move(rows.length - 1)
    else if (event.key === 'Enter' || event.key === ' ') {
      // 行本身是 treeitem（不是原生按钮），回车和空格要自己转成点击：项目行进项目页，文件夹行展开 / 收起。
      event.preventDefault()
      target.click()
    } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && id !== null && row?.dataset.ctx === 'folder') {
      event.preventDefault()
      toggleFolder(id, event.key === 'ArrowRight')
    } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      if (id === null || row === null) return
      event.preventDefault()
      const kind = row.dataset.ctx === 'folder' ? 'folder' : 'project'
      openMenu({ kind, id, anchor: rectOf(row) }, row.querySelector<HTMLElement>('.db-tree-more'))
    }
  }

  const treeRow = (project: Project, indent: boolean): ReactElement => {
    if (inlineEdit?.kind === 'rename-project' && inlineEdit.id === project.id) {
      return (
        <div role="treeitem" aria-level={indent ? 2 : 1} className={`db-nav-item db-tree-row db-renaming${indent ? ' db-tree-indent' : ''} ${colorClass(project.color)}`} data-row={project.id} key={project.id}>
          <span className="db-dot" aria-hidden="true" />
          <InlineName
            label={t('nav.projectName')}
            initial={project.name}
            onSave={async (value) => {
              if (value !== project.name) {
                await controller.api.call('projects.update', { id: project.id, name: value })
                controller.bump(['projects'])
              }
            }}
            onDone={() => {
              setInlineEdit(null)
            }}
            focusKey={project.id}
          />
        </div>
      )
    }
    const isCurrent = currentProject === project.id
    const archived = project.archivedAt !== null
    const n = archived ? 0 : (counts.projectCounts.get(project.id) ?? 0)
    const menuOpen = menu?.kind === 'project' && menu.id === project.id
    const manage = t('projects.menu.project', { name: project.name })
    return (
      // 整行是 treeitem（spec 4.9 的树，读屏要能按树导航）：焦点、名字、当前态都在行上，「⋯」是行里的子按钮。
      // treeitem 的子元素不是纯展示，里面放按钮是允许的；原生 button 不能当 treeitem，所以行用 div 加 tabIndex。
      <div
        role="treeitem"
        aria-level={indent ? 2 : 1}
        className={`db-nav-item db-tree-row db-focus-inset${indent ? ' db-tree-indent' : ''} ${colorClass(project.color)}`}
        data-row={project.id}
        data-ctx="project"
        data-roving="tree"
        data-fk={`tree:${project.id}`}
        tabIndex={tabStop === project.id ? 0 : -1}
        aria-current={isCurrent ? 'page' : undefined}
        aria-label={n > 0 && dataError === null ? t(pluralUiKey(locale, 'nav.projectCount', n), { name: project.name, count: n }) : project.name}
        aria-keyshortcuts="Shift+F10"
        title={project.name}
        key={project.id}
        onFocus={() => {
          setLastFocused(project.id)
        }}
        onClick={(event) => {
          if ((event.target as Element).closest('.db-tree-more') !== null) return
          go({ name: 'project', id: project.id })()
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          openMenu({ kind: 'project', id: project.id, anchor: { x: event.clientX, y: event.clientY } }, null)
        }}
        // 收件箱里拖来的记录：项目行亮成拖放目标，松手归到这个项目（已归档的项目不接收）。
        onDragOver={archived
          ? undefined
          : (event) => {
            if (!hasEntryDrag(event.dataTransfer)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            event.currentTarget.setAttribute('data-drop-target', '')
          }}
        onDragLeave={(event) => {
          const next = event.relatedTarget
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) event.currentTarget.removeAttribute('data-drop-target')
        }}
        onDrop={archived
          ? undefined
          : (event) => {
            if (!hasEntryDrag(event.dataTransfer)) return
            event.preventDefault()
            event.currentTarget.removeAttribute('data-drop-target')
            run(dropEntriesOnProject(controller, t, project, event.dataTransfer))
          }}
      >
        <span className="db-nav-btn">
          <span className="db-dot" aria-hidden="true" />
          <span className="db-nav-label">{project.name}</span>
          {archived
            ? <span className="db-count" role="img" aria-label={t('nav.archived')} title={t('nav.archived')}><Icon name="archive" className="db-icon-12" /></span>
            : count(n)}
        </span>
        <button
          type="button"
          className="db-tree-more"
          tabIndex={-1}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={manage}
          aria-keyshortcuts="Shift+F10"
          onClick={(event) => {
            if (menuOpen) {
              setMenu(null)
              return
            }
            openMenu({ kind: 'project', id: project.id, anchor: rectOf(event.currentTarget) }, event.currentTarget)
          }}
        >
          <Icon name="more" />
        </button>
      </div>
    )
  }

  const folderRows = (folder: ProjectFolder): ReactElement => {
    const open = !collapsed.has(folder.id)
    const children = byFolder.get(folder.id) ?? []
    const childrenId = `${navId}-${folder.id}`
    const sum = children.reduce((total, child) => total + (child.archivedAt === null ? (counts.projectCounts.get(child.id) ?? 0) : 0), 0)
    const menuOpen = menu?.kind === 'folder' && menu.id === folder.id
    const manage = t('projects.menu.folder', { name: folder.name })
    const head = inlineEdit?.kind === 'rename-folder' && inlineEdit.id === folder.id
      ? (
        <div role="treeitem" aria-level={1} className="db-nav-item db-tree-row db-renaming" data-row={folder.id}>
          <NavGlyph name="folder" />
          <InlineName
            label={t('projects.folder.name')}
            initial={folder.name}
            onSave={async (value) => {
              if (value !== folder.name) {
                await controller.api.call('projects.renameFolder', { id: folder.id, name: value })
                controller.bump(['projects'])
                controller.toast(t('projects.folder.renamed'))
              }
            }}
            onDone={() => {
              setInlineEdit(null)
            }}
            focusKey={folder.id}
          />
        </div>
      )
      : (
        <div
          role="treeitem"
          aria-level={1}
          aria-expanded={open}
          aria-owns={childrenId}
          className="db-nav-item db-tree-row db-tree-folder db-focus-inset"
          data-row={folder.id}
          data-ctx="folder"
          data-roving="tree"
          data-fk={`tree:${folder.id}`}
          tabIndex={tabStop === folder.id ? 0 : -1}
          aria-label={dataError === null && sum > 0 ? t(pluralUiKey(locale, 'nav.projectCount', sum), { name: folder.name, count: sum }) : folder.name}
          aria-keyshortcuts="Shift+F10"
          title={folder.name}
          onFocus={() => {
            setLastFocused(folder.id)
          }}
          onClick={(event) => {
            if ((event.target as Element).closest('.db-tree-more') !== null) return
            toggleFolder(folder.id)
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            openMenu({ kind: 'folder', id: folder.id, anchor: { x: event.clientX, y: event.clientY } }, null)
          }}
        >
          <span className="db-nav-btn">
            <NavGlyph name="folder" />
            <span className="db-nav-label">{folder.name}</span>
            <NavGlyph name="chevDown" className="db-icon-12 db-chev" />
            {dataError === null && sum > 0 ? <span className="db-count">{sum}</span> : <span className="db-count" />}
          </span>
          <button
            type="button"
            className="db-tree-more"
            tabIndex={-1}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={manage}
            onClick={(event) => {
              if (menuOpen) {
                setMenu(null)
                return
              }
              openMenu({ kind: 'folder', id: folder.id, anchor: rectOf(event.currentTarget) }, event.currentTarget)
            }}
          >
            <Icon name="more" />
          </button>
        </div>
      )
    return (
      <div key={folder.id} role="none">
        {head}
        <div role="group" id={childrenId} hidden={!open}>
          {children.length === 0 ? <div className="db-tree-empty">{t('projects.folder.empty')}</div> : children.map(child => treeRow(child, true))}
        </div>
      </div>
    )
  }

  let treeBody: ReactNode
  if (failure !== null) {
    treeBody = <div className="db-tree-empty db-tree-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, failure) })}</div>
  } else if (projects.data !== null && ungrouped.length === 0 && folderList.length === 0 && inlineEdit?.kind !== 'create-folder') {
    treeBody = <div className="db-tree-empty">{t('nav.noProjects')}</div>
  } else {
    treeBody = (
      <>
        {inlineEdit?.kind === 'create-folder'
          ? (
            <div role="treeitem" aria-level={1} className="db-nav-item db-tree-row db-renaming">
              <NavGlyph name="folder" />
              <InlineName
                label={t('projects.folder.name')}
                initial=""
                onSave={async (value) => {
                  const folder = await controller.api.call('projects.createFolder', { name: value })
                  toggleFolder(folder.id, true)
                  controller.bump(['projects'])
                  const moving = inlineEdit.moveProjectId === undefined ? undefined : projectById(inlineEdit.moveProjectId)
                  if (moving !== undefined) await moveProject(controller, moving, folder)
                }}
                onDone={() => {
                  setInlineEdit(null)
                }}
                focusKey={null}
              />
            </div>
          )
          : null}
        {ungrouped.map(project => treeRow(project, false))}
        {folderList.map(folderRows)}
      </>
    )
  }

  const sessionTaskProject = current?.session.taskId === undefined || current.session.taskId === null
    ? null
    : (activeTasks.data?.find(item => item.task.id === current.session.taskId)?.task.projectId ?? null)
  const sessionColor = sessionTaskProject === null ? null : (projectById(sessionTaskProject)?.color ?? null)
  const liveState = current === null ? null : current.session.reconcilePending ? 'reconcile' : current.session.status === 'paused' ? 'paused' : 'running'
  const projectsHeadCurrent = page.name === 'projects'
  const newMenuOpen = menu?.kind === 'new'

  return (
    <nav className="db-sidebar" aria-label={t('nav.label')}>
      <button
        type="button"
        className="db-skip"
        onClick={() => {
          const main = document.querySelector<HTMLElement>('.db-main')
          const first = main?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
          first?.focus()
        }}
      >
        {t('shell.skip')}
      </button>
      <div className="db-sidebar-top db-drag">
        <SearchField projects={allProjects} />
      </div>
      <div className="db-nav">
        <div className="db-nav-fixed">
          <div className="db-nav-group">
            <NavItem current={calendar} glyph="calendar" label={t('nav.calendar')} onClick={go((page.name === 'week' || page.name === 'month') && page.date !== undefined ? { name: 'week', date: page.date } : { name: 'week' })} />
            <NavItem
              current={page.name === 'focus'}
              glyph="focus"
              label={t('nav.focus')}
              extra={liveState === null ? null : <span className="db-nav-live" data-state={liveState} role="img" aria-label={t(`nav.live.${liveState}`)} />}
              onClick={go({ name: 'focus' })}
            />
            <NavItem current={page.name === 'inbox'} glyph="inbox" label={t('nav.inbox')} extra={count(inboxCount)} onClick={go({ name: 'inbox' })} focusKey="nav:inbox" />
          </div>
          <div className="db-nav-group">
            <NavItem current={page.name === 'project-tasks' && page.view === 'today'} glyph="star" label={t('nav.today')} extra={count(counts.today)} onClick={go({ name: 'project-tasks', view: 'today' })} />
            <NavItem current={page.name === 'project-tasks' && page.view === 'next7'} glyph="next7" label={t('nav.next7')} extra={count(counts.next7)} onClick={go({ name: 'project-tasks', view: 'next7' })} />
            <NavItem current={page.name === 'project-tasks' && page.view === 'inbox'} glyph="noproject" label={t('nav.noproject')} extra={count(counts.noProject)} onClick={go({ name: 'project-tasks', view: 'inbox' })} />
          </div>
          <div className="db-nav-heading"><span>{t('nav.reviewGroup')}</span></div>
          <NavItem
            current={page.name === 'reviews' || page.name === 'review'}
            glyph="review"
            label={t('nav.reviews')}
            extra={reviewResults === 0
              ? null
              : (
                <span
                  className="db-nav-badge"
                  {...(reviewFailed > 0 ? { 'data-tone': 'orange' } : {})}
                  role="img"
                  aria-label={reviewFailed > 0
                    ? t(pluralUiKey(locale, 'reviews.dotFailed', reviewResults), { n: reviewResults, failed: reviewFailed })
                    : t(pluralUiKey(locale, 'reviews.dot', reviewResults), { n: reviewResults })}
                />
              )}
            onClick={go({ name: 'reviews' })}
          />
          <NavItem
            current={page.name === 'plan'}
            glyph="plan"
            label={t('nav.plan')}
            extra={planResults === 0 || page.name === 'plan'
              ? null
              : (
                <span
                  className="db-nav-badge"
                  {...(planFailed > 0 ? { 'data-tone': 'orange' } : {})}
                  role="img"
                  aria-label={planFailed > 0 ? t('plan.navDotFailed') : t('plan.navDot')}
                />
              )}
            onClick={go({ name: 'plan' })}
          />
          <NavItem current={page.name === 'proposals'} glyph="confirm" label={t('nav.proposals')} extra={count(pending)} onClick={go({ name: 'proposals' })} />
          <div className="db-nav-heading">
            <button type="button" className="db-nav-heading-btn" aria-current={projectsHeadCurrent ? 'page' : undefined} onClick={go({ name: 'projects' })}>
              {t('nav.projects')}
            </button>
            <Tooltip text={t('nav.newMenu')}>
              <button
                type="button"
                className="db-btn db-btn-icon"
                aria-label={t('nav.newMenu')}
                aria-haspopup="menu"
                aria-expanded={newMenuOpen}
                onClick={(event) => {
                  if (newMenuOpen) {
                    setMenu(null)
                    return
                  }
                  openMenu({ kind: 'new', anchor: rectOf(event.currentTarget) }, event.currentTarget)
                }}
              >
                <Icon name="plus" className="db-icon-12" />
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="db-nav-scroll" role="tree" aria-label={t('nav.projects')} ref={tree} onKeyDown={onTreeKeyDown}>
          {treeBody}
        </div>
      </div>
      <SessionCard projectColor={sessionColor} />
      <div className="db-sidebar-foot">
        <NavItem current={page.name === 'settings'} glyph="settings" label={t('nav.settings')} className="db-foot-item" onClick={go({ name: 'settings' })} />
        <span className="db-spacer" />
        <ConnectionStatus />
      </div>
      {menu === null
        ? null
        : (
          <ContextMenu
            key={`${menu.kind}:${'id' in menu ? menu.id : ''}`}
            anchor={menu.anchor}
            items={menuItems(menu)}
            label={menu.kind === 'new'
              ? t('nav.newMenu')
              : menu.kind === 'folder'
                ? t('projects.menu.folder', { name: folderById(menu.id)?.name ?? '' })
                : t('projects.menu.project', { name: projectById(menu.id)?.name ?? '' })}
            triggerRef={menuTrigger}
            alignStart={menu.kind === 'new'}
            onClose={() => {
              setMenu(null)
            }}
          />
        )}
      {newProject === null
        ? null
        : (
          <AppPortal>
            <ProjectFormDialog
              folderId={newProject.folderId}
              onClose={() => {
                setNewProject(null)
              }}
            />
          </AppPortal>
        )}
    </nav>
  )
}

/**
 * 行内改名 / 新建文件夹（spec 4.9）：无框输入框，回车保存，Esc 取消，失焦保存；保存或放弃后焦点回到这一行。
 * 新建时空名字等于放弃；改名时空名字报错、留在框里。
 */
function InlineName({ label, initial, onSave, onDone, focusKey }: {
  label: string
  initial: string
  onSave: (value: string) => Promise<void>
  onDone: () => void
  /** 结束后焦点回到的那一行（树里的 data-row）；新建时为 null，焦点回到「项目」旁的 ＋。 */
  focusKey: string | null
}): ReactElement {
  const locale = useLocale()
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const settled = useRef(false)
  const field = useRef<HTMLInputElement>(null)

  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [])

  const finish = (): void => {
    onDone()
    setTimeout(() => {
      const target = focusKey === null
        ? null
        : document.querySelector<HTMLElement>(`.db-nav-scroll [data-row="${focusKey}"] [data-roving="tree"]`)
      target?.focus()
    }, 0)
  }

  const submit = async (how: 'enter' | 'blur'): Promise<void> => {
    if (settled.current) return
    const trimmed = value.trim()
    if (trimmed === '') {
      if (initial === '' || how === 'blur') {
        // 失焦时名字是空的就放弃改名、保留原名（和所有项目页的失焦一致）；
        // 否则空输入框会在用户离开去别的页后还留在树里。
        settled.current = true
        if (how === 'blur') onDone()
        else finish()
      } else {
        setError(describeError(locale, { code: 'daybook/project/name-required' }))
      }
      return
    }
    settled.current = true
    try {
      await onSave(trimmed)
      finish()
    } catch (failure: unknown) {
      settled.current = false
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  return (
    <>
      <input
        ref={field}
        className="db-input-bare"
        aria-label={label}
        aria-invalid={error === null ? undefined : true}
        value={value}
        onChange={(event) => {
          setValue(event.target.value)
          setError(null)
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if (event.key === 'Enter') {
            event.preventDefault()
            run(submit('enter'))
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            settled.current = true
            finish()
          }
        }}
        onBlur={() => {
          run(submit('blur'))
        }}
      />
      {error === null ? null : <span className="db-field-error db-nav-name-error" role="alert">{error}</span>}
    </>
  )
}
