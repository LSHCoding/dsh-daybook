// 项目和文件夹的菜单与确认流程（V0.1.2 spec 5.10）：侧栏树的「⋯」、所有项目页的行和组头共用同一份，
// 菜单项、颜色色块行、移到文件夹、归档确认、删除文件夹确认都只在这里写一次。
// 写入都走 controller.api；失败走 controller.toastError 并带「没有改色 / 没有移动…」前缀。

import { type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { Id, Project, ProjectFolder } from '../../../../shared/types.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { run } from '../../api.ts'
import { colorClass } from '../../format.ts'
import type { Translate } from '../../i18n.ts'
import type { MenuEntry } from '../../ui/ContextMenu.tsx'
import { Icon } from '../../ui/icons.tsx'
import type { MainController } from '../controller.ts'
import { PROJECT_COLOR_KEYS } from '../ProjectColorPicker.tsx'
import { ProjectIcon } from '../project/ProjectIcon.tsx'

/** 挂到 .db-app 上的对话框（遮罩是 absolute 定位，放在侧栏或页面里只盖住自己那一块）。 */
export function AppPortal({ children }: { children: ReactElement }): ReactElement | null {
  const host = document.querySelector('.db-app')
  return host === null ? null : createPortal(children, host)
}

/** 有 `.one` 单数键的基键。参数限定成它：漏写 `.one` 时由 tsc 报错，不会等到英文界面只有 1 项时在运行时抛错。 */
export type PluralBase = { [K in UiKey]: `${K}.one` extends UiKey ? K : never }[UiKey]

/** 英文单数用 `.one` 键；中文两个键写一样。 */
export function pluralKey(controller: MainController, key: PluralBase, count: number): UiKey {
  return controller.state.locale === 'en' && count === 1 ? `${key}.one` : key
}

/** 项目的写入（改色、改名、移动）：成功后刷新项目，失败写出错气泡。 */
export async function updateProject(
  controller: MainController,
  patch: { id: Id; name?: string; color?: number; folderId?: Id | null },
  failure: UiKey,
): Promise<boolean> {
  try {
    await controller.api.call('projects.update', patch)
    controller.bump(['projects'])
    return true
  } catch (error: unknown) {
    controller.toastError(error, failure)
    return false
  }
}

/** 请求侧栏树起一个行内新建文件夹（所有项目页的行菜单用；detail.projectId 是建好后要移进去的项目）。 */
export const NEW_FOLDER_EVENT = 'daybook:new-folder'

/** 移到文件夹：直接执行，气泡带「撤销」（spec 4.14：移动项目走直接执行 + 撤销）。 */
export async function moveProject(controller: MainController, project: Project, folder: ProjectFolder | null): Promise<boolean> {
  const from = project.folderId ?? null
  if (!(await updateProject(controller, { id: project.id, folderId: folder?.id ?? null }, 'projects.err.move'))) return false
  controller.toast(
    controller.t('projects.page.moved', { folder: folder?.name ?? controller.t('projects.folder.none') }),
    'info',
    {
      label: controller.t('sheet.undo'),
      undo: true,
      run: () => {
        run(updateProject(controller, { id: project.id, folderId: from }, 'projects.err.move'))
      },
    },
  )
  return true
}

/** 归档确认：问句标题 + 影响表（隐藏 / 保留）+ 脚注，默认焦点「取消」。返回归档结果，取消或失败返回 null。 */
export async function archiveProjectFlow(
  controller: MainController,
  project: Project,
  unfinished: number,
): Promise<{ hiddenTaskCount: number } | null> {
  const t = controller.t.bind(controller)
  const choice = await controller.confirm({
    title: t('project.archive.title', { name: project.name }),
    impact: [
      ...(unfinished > 0
        ? [{ kind: 'none' as const, label: t('projects.archive.hideKey'), value: t(pluralKey(controller, 'projects.archive.hide', unfinished), { n: unfinished }) }]
        : []),
      { kind: 'keep' as const, value: t('projects.archive.keep') },
    ],
    footnote: t('projects.archive.note'),
    buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'archive', label: t('project.archive'), tone: 'primary' }],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice !== 'archive') return null
  try {
    const result = await controller.api.call('projects.archive', { id: project.id })
    controller.bump(['projects', 'tasks'])
    const count = result.hiddenTaskCount
    controller.toast(count === 0
      ? t('projects.archive.doneZero', { name: project.name })
      : t(pluralKey(controller, 'projects.archive.done', count), { name: project.name, n: count }))
    return result
  } catch (error: unknown) {
    controller.toastError(error, 'projects.err.archive')
    return null
  }
}

export async function unarchiveProject(controller: MainController, project: Project): Promise<boolean> {
  try {
    await controller.api.call('projects.unarchive', { id: project.id })
    controller.bump(['projects', 'tasks'])
    controller.toast(controller.t('projects.page.unarchived'))
    return true
  } catch (error: unknown) {
    controller.toastError(error)
    return false
  }
}

/** 删除文件夹确认：名字行 + 影响表（保留里面的项目、不受影响的任务记录复盘）+ 脚注；空文件夹省掉影响表。返回移到顶层的项目数，取消或失败返回 null。 */
export async function deleteFolderFlow(controller: MainController, folder: ProjectFolder): Promise<number | null> {
  const t = controller.t.bind(controller)
  let inside: Project[]
  try {
    inside = (await controller.api.call('projects.list', { includeArchived: true })).filter(project => project.folderId === folder.id)
  } catch (error: unknown) {
    controller.toastError(error, 'projects.err.deleteFolder')
    return null
  }
  const quote = (name: string): string => (controller.state.locale === 'en' ? `“${name}”` : `「${name}」`)
  const list = inside.map(project => `${quote(project.name)}${project.archivedAt === null ? '' : t('projects.delf.archivedMark')}`).join(controller.state.locale === 'en' ? ', ' : '、')
  const choice = await controller.confirm({
    title: t('projects.folder.deleteTitle'),
    quote: folder.name,
    ...(inside.length === 0
      ? { message: t('projects.delf.empty') }
      : {
        impact: [
          { kind: 'keep' as const, value: t(pluralKey(controller, 'projects.delf.keep', inside.length), { n: inside.length, list }) },
          { kind: 'none' as const, value: t('projects.delf.other') },
        ],
      }),
    footnote: t('projects.delf.footnote'),
    buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('confirm.folder.button'), tone: 'danger' }],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice !== 'delete') return null
  try {
    await controller.api.call('projects.deleteFolder', { id: folder.id })
    controller.bump(['projects'])
    controller.toast(inside.length === 0
      ? t('projects.delf.done', { name: folder.name })
      : t(pluralKey(controller, 'projects.delf.doneMoved', inside.length), { name: folder.name, n: inside.length }))
    return inside.length
  } catch (error: unknown) {
    controller.toastError(error, 'projects.err.deleteFolder')
    return null
  }
}

export interface ProjectMenuOptions {
  controller: MainController
  t: Translate
  project: Project
  folders: readonly ProjectFolder[]
  onRename: () => void
  /** 「新建文件夹…」；不给就没有这一项。 */
  onNewFolder?: (() => void) | undefined
  /** 移到文件夹之后（树里展开目标文件夹）。 */
  onMoved?: ((folder: ProjectFolder | null) => void) | undefined
  onArchive: () => void
  /** 已归档项目的「打开项目」；活跃项目不给。 */
  onOpen?: (() => void) | undefined
}

/** 项目菜单：改名 / 颜色（色块行）/ 移到文件夹 › / 生成复盘… / 归档项目…；已归档的项目只有打开 / 生成复盘 / 取消归档。 */
export function projectMenuEntries(options: ProjectMenuOptions): MenuEntry[] {
  const { controller, t, project, folders, onRename, onNewFolder, onMoved, onArchive, onOpen } = options
  const review: MenuEntry = {
    key: 'review',
    label: t('nav.menu.generateReview'),
    icon: <ProjectIcon name="review" />,
    onSelect: () => {
      controller.openReviewComposer({ scope: { kind: 'project', projectId: project.id }, label: project.name })
    },
  }
  if (project.archivedAt !== null) {
    return [
      ...(onOpen === undefined ? [] : [{ key: 'open', label: t('projects.page.menuOpen'), icon: <ProjectIcon name="arrow-right" />, onSelect: onOpen } satisfies MenuEntry]),
      review,
      { separator: true },
      { key: 'unarchive', label: t('projects.page.menuUnarchive'), icon: <Icon name="archive" />, onSelect: () => { run(unarchiveProject(controller, project)) } },
    ]
  }
  const folderId = project.folderId ?? null
  const move = (folder: ProjectFolder | null) => (): void => {
    if ((folder?.id ?? null) === folderId) return
    run((async () => {
      if (await moveProject(controller, project, folder)) onMoved?.(folder)
    })())
  }
  return [
    { key: 'rename', label: t('project.rename'), ariaLabel: t('project.rename'), icon: <Icon name="pencil" />, hint: '↩', onSelect: onRename },
    { heading: t('nav.menu.color') },
    {
      swatchRow: {
        label: t('project.color'),
        value: project.color,
        swatches: PROJECT_COLOR_KEYS.map((key, index) => ({ className: colorClass(index), label: t(key) })),
        onPick: (index) => {
          if (project.color !== index) run(updateProject(controller, { id: project.id, color: index }, 'projects.err.color'))
        },
      },
    },
    {
      key: 'move',
      label: t('projects.folder.destination'),
      icon: <Icon name="folder" />,
      items: [
        { key: 'none', label: t('projects.folder.none'), role: 'menuitemradio', checked: folderId === null, onSelect: move(null) },
        ...(folders.length === 0 ? [] : [{ separator: true } as const]),
        ...folders.map(folder => ({
          key: folder.id,
          label: folder.name,
          role: 'menuitemradio' as const,
          checked: folderId === folder.id,
          onSelect: move(folder),
        })),
        ...(onNewFolder === undefined
          ? []
          : [{ separator: true } as const, { key: 'new-folder', label: t('nav.newFolder'), icon: <Icon name="plus" />, onSelect: onNewFolder }]),
      ],
    },
    { separator: true },
    review,
    { key: 'archive', label: t('nav.menu.archive'), icon: <Icon name="archive" />, onSelect: onArchive },
  ]
}

export interface FolderMenuOptions {
  t: Translate
  onRename: () => void
  onNewProject: () => void
  /** 收起 / 展开（只在树里有）。 */
  toggle?: { open: boolean; run: () => void } | undefined
  onDelete: () => void
}

/** 文件夹菜单：重命名文件夹 / 在这里新建项目… /（树里才有）收起或展开 / 删除文件夹…。 */
export function folderMenuEntries({ t, onRename, onNewProject, toggle, onDelete }: FolderMenuOptions): MenuEntry[] {
  return [
    { key: 'rename', label: t('projects.folder.rename'), ariaLabel: t('projects.folder.rename'), icon: <Icon name="pencil" />, hint: '↩', onSelect: onRename },
    { key: 'new-here', label: t('projects.page.menuNewHere'), icon: <Icon name="plus" />, onSelect: onNewProject },
    ...(toggle === undefined
      ? []
      : [{ key: 'toggle', label: toggle.open ? t('nav.menu.collapse') : t('nav.menu.expand'), icon: <Icon name="chevron-down" />, onSelect: toggle.run } satisfies MenuEntry]),
    { separator: true },
    { key: 'delete', label: t('projects.folder.deleteItem'), icon: <Icon name="trash" />, danger: true, onSelect: onDelete },
  ]
}
