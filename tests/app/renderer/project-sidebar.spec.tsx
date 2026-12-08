// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ProjectFolder } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle, task, taskItem } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

function sidebar() {
  return within(screen.getByRole('navigation', { name: '项目导航' }))
}

describe('项目导航', () => {
  it('把快捷列表放在项目之前，显示待办计数，切换时保留项目导航', async () => {
    const active = project({ id: 'prj_active', name: '论文' })
    const archived = project({ id: 'prj_archived', name: '旧项目', archivedAt: 1 })
    const inboxTask = task({ id: 'tsk_inbox', title: '收集文献', projectId: null })
    const projectTask = task({ id: 'tsk_paper', title: '写引言', projectId: active.id, dueDate: '2026-11-11' })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([active, archived]))
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.list', () => ok([taskItem(inboxTask), taskItem(projectTask)]))
      .handle('tasks.forProjectView', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'projects' })

    expect(sidebar().getAllByRole('button').slice(0, 3).map(button => button.textContent)).toEqual(['今天', '接下来 7 天', 'Inbox'])
    expect(sidebar().getAllByLabelText('1 项').length).toBeGreaterThanOrEqual(2)
    expect(sidebar().queryByRole('button', { name: '旧项目' })).toBeNull()
    fireEvent.click(sidebar().getByRole('button', { name: '接下来 7 天' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'project-tasks', view: 'next7' })
    expect(sidebar().getByRole('button', { name: '接下来 7 天' }).getAttribute('aria-current')).toBe('page')
    expect(sidebar().getByRole('button', { name: '论文' })).toBeTruthy()
  })

  it('行内新建与重命名文件夹，经上下文菜单移动项目、折叠保留当前页并移回未分组', async () => {
    let value = project({ id: 'prj_paper', name: '论文' })
    const folders: ProjectFolder[] = []
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.get', () => ok({ project: value, tasks: [], timeline: [], duplicateName: false }))
      .handle('projects.listFolders', () => ok([...folders]))
      .handle('projects.createFolder', ({ name }) => {
        const folder = { id: 'pfd_research', name }
        folders.push(folder)
        return ok(folder)
      })
      .handle('projects.renameFolder', ({ id, name }) => {
        const found = folders.find(item => item.id === id)
        if (found !== undefined) found.name = name
        return ok({ id, name })
      })
      .handle('projects.update', ({ name, folderId }) => {
        value = {
          ...value,
          ...(name === undefined ? {} : { name }),
          ...(folderId === undefined ? {} : { folderId }),
        }
        return ok(value)
      })
    const { controller } = await mountMain(bridge, { name: 'project', id: value.id })
    expect(sidebar().getByRole('button', { name: '论文' }).getAttribute('aria-current')).toBe('page')

    // 行内新建文件夹（不再弹窗）
    fireEvent.click(sidebar().getByRole('button', { name: '新建文件夹' }))
    fireEvent.change(sidebar().getByRole('textbox', { name: '文件夹名称' }), { target: { value: '  科研  ' } })
    fireEvent.click(sidebar().getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('projects.createFolder')).toEqual([{ name: '科研' }])

    // 经项目上下文菜单移入文件夹
    fireEvent.click(sidebar().getByRole('button', { name: '管理项目「论文」' }))
    const projectMenu = within(sidebar().getByRole('menu', { name: '管理项目「论文」' }))
    fireEvent.click(projectMenu.getByRole('menuitemradio', { name: '科研' }))
    await settle()

    const folder = sidebar().getByRole('button', { name: '科研' })
    const children = document.getElementById(folder.getAttribute('aria-controls') ?? '')!
    expect(within(children).getByRole('button', { name: '论文' })).toBeTruthy()
    fireEvent.click(folder)
    expect(sidebar().queryByRole('button', { name: '论文' })).toBeNull()
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
    fireEvent.click(folder)

    // 文件夹右键菜单行内重命名
    fireEvent.contextMenu(folder)
    fireEvent.click(within(sidebar().getByRole('menu', { name: '管理文件夹「科研」' })).getByRole('menuitem', { name: '重命名文件夹' }))
    fireEvent.change(sidebar().getByRole('textbox', { name: '文件夹名称' }), { target: { value: '核心科研' } })
    fireEvent.click(sidebar().getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('projects.renameFolder')).toEqual([{ id: 'pfd_research', name: '核心科研' }])
    expect(sidebar().getByRole('button', { name: '核心科研' })).toBeTruthy()

    // 移回未分组
    fireEvent.click(sidebar().getByRole('button', { name: '管理项目「论文」' }))
    fireEvent.click(within(sidebar().getByRole('menu', { name: '管理项目「论文」' })).getByRole('menuitemradio', { name: '不分组' }))
    await settle()
    expect(within(children).queryByRole('button', { name: '论文' })).toBeNull()
    expect(sidebar().getByRole('button', { name: '论文' })).toBeTruthy()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: value.id, folderId: 'pfd_research' }, { id: value.id, folderId: null }])
  })

  it('经文件夹菜单确认删除后把项目移回顶层，保留当前打开的项目', async () => {
    const folder = { id: 'pfd_research', name: '科研' }
    let folders = [folder]
    let value = project({ id: 'prj_paper', name: '论文', folderId: folder.id })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.get', () => ok({ project: value, tasks: [], timeline: [], duplicateName: false }))
      .handle('projects.listFolders', () => ok(folders))
      .handle('projects.deleteFolder', () => {
        folders = []
        value = { ...value, folderId: null }
        return ok({})
      })
    const { controller } = await mountMain(bridge, { name: 'project', id: value.id })

    const openDeleteConfirm = (): void => {
      fireEvent.click(sidebar().getByRole('button', { name: '管理文件夹「科研」' }))
      fireEvent.click(within(sidebar().getByRole('menu', { name: '管理文件夹「科研」' })).getByRole('menuitem', { name: '删除文件夹…' }))
    }

    openDeleteConfirm()
    const dialog = () => within(screen.getByRole('dialog', { name: '删除文件夹' }))
    expect(dialog().getByText(/里面的项目会保留，并移到项目列表顶层/)).toBeTruthy()
    fireEvent.click(dialog().getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([])
    const folderButton = sidebar().getByRole('button', { name: '科研' })
    expect(within(document.getElementById(folderButton.getAttribute('aria-controls')!)!).getByRole('button', { name: '论文' })).toBeTruthy()

    fireEvent.click(folderButton)
    openDeleteConfirm()
    fireEvent.click(dialog().getByRole('button', { name: '删除' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([{ id: folder.id }])
    expect(sidebar().queryByRole('button', { name: '科研' })).toBeNull()
    expect(sidebar().getByRole('button', { name: '论文' }).getAttribute('aria-current')).toBe('page')
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
  })
})
