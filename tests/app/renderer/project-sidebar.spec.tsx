// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ProjectFolder } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle, status, task, taskItem } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

// 项目树并入「导航」（V0.1.2 spec 4.8、4.9）：导航里的 role=tree「项目」。
function nav() {
  return within(screen.getByRole('navigation', { name: '导航' }))
}

function tree() {
  return within(nav().getByRole('tree', { name: '项目' }))
}

function menu(name: string) {
  return within(screen.getByRole('menu', { name }))
}

describe('侧栏项目树', () => {
  it('今天是第一项，接下来 7 天 / 无项目在项目之前，带计数；项目行读屏名带计数，归档项目不在树里', async () => {
    const active = project({ id: 'prj_active', name: '论文' })
    const archived = project({ id: 'prj_archived', name: '旧项目', archivedAt: 1 })
    const inboxTask = task({ id: 'tsk_inbox', title: '收集文献', projectId: null })
    const projectTask = task({ id: 'tsk_paper', title: '写引言', projectId: active.id, dueDate: '2026-11-11' })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([active, archived]))
      .handle('tasks.list', () => ok([taskItem(inboxTask), taskItem(projectTask)]))
    const { controller } = await mountMain(bridge, { name: 'projects' })

    const smart = nav().getAllByRole('button').map(button => button.textContent)
    // V0.1.9：「今天」是首页，排在日历前面；原来的「今天」任务列表并进去了，不再单列
    expect(smart.indexOf('今天1')).toBe(smart.indexOf('日历') - 1)
    expect(smart.filter(text => text === '今天1')).toHaveLength(1)
    expect(smart.indexOf('无项目1')).toBe(smart.indexOf('接下来 7 天') + 1)
    expect(tree().getByRole('treeitem', { name: '论文，1 项' })).toBeTruthy()
    expect(tree().queryByRole('treeitem', { name: /旧项目/ })).toBeNull()
    fireEvent.click(nav().getByRole('button', { name: '接下来 7 天' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'project-tasks', view: 'next7' })
    expect(nav().getByRole('button', { name: '接下来 7 天' }).getAttribute('aria-current')).toBe('page')
    fireEvent.click(nav().getByRole('button', { name: '无项目1' }))
    expect(controller.state.page).toEqual({ name: 'project-tasks', view: 'inbox' })
  })

  it('正打开的归档项目留在树里、带归档图标；数据文件打不开时不画计数，树里写加载失败', async () => {
    const archived = project({ id: 'prj_archived', name: '旧项目', archivedAt: 1 })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([archived]))
      .handle('projects.get', () => ok({ project: archived, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
      .handle('tasks.list', () => ok([taskItem(task({ projectId: null }))]))
    const { bridge: fake } = await mountMain(bridge, { name: 'project', id: archived.id })
    expect(tree().getByRole('img', { name: '已归档' })).toBeTruthy()
    expect(nav().getByRole('button', { name: '无项目1' })).toBeTruthy()
    act(() => {
      fake.emit('app.status', status({ dataError: { code: 'daybook/db/unavailable' } }))
    })
    expect(nav().getByRole('button', { name: '无项目' }).querySelector('.db-count')).toBeNull()
    expect(tree().getByRole('alert').textContent).toMatch(/^加载失败：/)
  })

  it('树是一组 roving：只有一个 Tab 停点，↑↓ 移动，← → 收起展开文件夹，⇧F10 打开这一行的菜单', async () => {
    const folder = { id: 'pfd_research', name: '科研' }
    const bridge = mainBridge()
      .handle('projects.list', () => ok([project({ id: 'prj_a', name: '甲' }), project({ id: 'prj_b', name: '乙', folderId: folder.id })]))
      .handle('projects.listFolders', () => ok([folder]))
    await mountMain(bridge)
    const rows = () => tree().getAllByRole('treeitem').filter(row => row.dataset.roving === 'tree')
    expect(rows().map(row => row.tabIndex)).toEqual([0, -1, -1])
    // 「⋯」不在 Tab 顺序里，键盘走 ⇧F10。
    expect(tree().getByRole('button', { name: '管理项目「甲」' }).tabIndex).toBe(-1)
    act(() => {
      rows()[0]!.focus()
    })
    fireEvent.keyDown(rows()[0]!, { key: 'ArrowDown' })
    const folderRow = tree().getByRole('treeitem', { name: '科研' })
    expect(document.activeElement).toBe(folderRow)
    fireEvent.keyDown(folderRow, { key: 'ArrowLeft' })
    expect(folderRow.getAttribute('aria-expanded')).toBe('false')
    expect(rows()).toHaveLength(2)
    fireEvent.keyDown(folderRow, { key: 'ArrowRight' })
    expect(folderRow.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(folderRow, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menu', { name: '管理文件夹「科研」' })).toBeTruthy()
  })

  it('树的读屏结构（待复核 42）：行是 treeitem，带层级；文件夹 aria-owns 子组；回车进项目、空格收起文件夹', async () => {
    const folder = { id: 'pfd_research', name: '科研' }
    const bridge = mainBridge()
      .handle('projects.list', () => ok([project({ id: 'prj_a', name: '甲' }), project({ id: 'prj_b', name: '乙', folderId: folder.id })]))
      .handle('projects.listFolders', () => ok([folder]))
    const { controller } = await mountMain(bridge)
    const top = tree().getByRole('treeitem', { name: '甲' })
    const folderRow = tree().getByRole('treeitem', { name: '科研' })
    const child = tree().getByRole('treeitem', { name: '乙' })
    expect([top, folderRow, child].map(row => row.getAttribute('aria-level'))).toEqual(['1', '1', '2'])
    const group = document.getElementById(folderRow.getAttribute('aria-owns')!)!
    expect(group.getAttribute('role')).toBe('group')
    expect(group.contains(child)).toBe(true)
    // 「⋯」在行里，是行的子按钮；行的名字不被它带进去。
    expect(within(top).getByRole('button', { name: '管理项目「甲」' })).toBeTruthy()
    act(() => {
      folderRow.focus()
    })
    fireEvent.keyDown(folderRow, { key: ' ' })
    expect(folderRow.getAttribute('aria-expanded')).toBe('false')
    act(() => {
      top.focus()
    })
    fireEvent.keyDown(top, { key: 'Enter' })
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_a' })
  })

  it('＋ 菜单新建文件夹（回车生效）；项目菜单的子菜单移到文件夹；文件夹行内改名；折叠保留当前页', async () => {
    let value = project({ id: 'prj_paper', name: '论文' })
    const folders: ProjectFolder[] = []
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.get', () => ok({ project: value, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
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
    expect(tree().getByRole('treeitem', { name: '论文' }).getAttribute('aria-current')).toBe('page')

    // ＋ 菜单 → 新建文件夹：行内输入，回车生效，没有「保存」按钮。
    const plus = nav().getByRole('button', { name: '新建项目或文件夹' })
    expect(plus.getAttribute('aria-haspopup')).toBe('menu')
    fireEvent.click(plus)
    expect(plus.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(menu('新建项目或文件夹').getByRole('menuitem', { name: '新建文件夹' }))
    const field = tree().getByRole('textbox', { name: '文件夹名称' })
    expect(tree().queryByRole('button', { name: '保存' })).toBeNull()
    fireEvent.change(field, { target: { value: '  科研  ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('projects.createFolder')).toEqual([{ name: '科研' }])

    // 项目菜单 → 移到文件夹（子菜单）→ 科研
    fireEvent.click(tree().getByRole('button', { name: '管理项目「论文」' }))
    fireEvent.click(menu('管理项目「论文」').getByRole('menuitem', { name: '移到文件夹' }))
    fireEvent.click(menu('移到文件夹').getByRole('menuitemradio', { name: '科研' }))
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()

    const folder = tree().getByRole('treeitem', { name: '科研' })
    const children = document.getElementById(folder.getAttribute('aria-owns') ?? '')!
    expect(within(children).getByRole('treeitem', { name: '论文' })).toBeTruthy()
    fireEvent.click(folder)
    expect(tree().queryByRole('treeitem', { name: '论文' })).toBeNull()
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
    fireEvent.click(folder)

    // 文件夹右键菜单 → 重命名文件夹：行内改名，回车保存
    fireEvent.contextMenu(folder)
    fireEvent.click(menu('管理文件夹「科研」').getByRole('menuitem', { name: '重命名文件夹' }))
    const rename = tree().getByRole('textbox', { name: '文件夹名称' })
    fireEvent.change(rename, { target: { value: '核心科研' } })
    fireEvent.keyDown(rename, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('projects.renameFolder')).toEqual([{ id: 'pfd_research', name: '核心科研' }])
    expect(tree().getByRole('treeitem', { name: '核心科研' })).toBeTruthy()

    // 移回未分组
    fireEvent.click(tree().getByRole('button', { name: '管理项目「论文」' }))
    fireEvent.click(menu('管理项目「论文」').getByRole('menuitem', { name: '移到文件夹' }))
    fireEvent.click(menu('移到文件夹').getByRole('menuitemradio', { name: '不分组' }))
    await settle()
    expect(within(children).queryByRole('button', { name: '论文' })).toBeNull()
    expect(tree().getByRole('treeitem', { name: '论文' })).toBeTruthy()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: value.id, folderId: 'pfd_research' }, { id: value.id, folderId: null }])
  })

  it('项目行内改名：Esc 放弃，回车保存；项目菜单改颜色', async () => {
    let value = project({ id: 'prj_paper', name: '论文', color: 0 })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.update', ({ name, color }) => {
        value = { ...value, ...(name === undefined ? {} : { name }), ...(color === undefined ? {} : { color }) }
        return ok(value)
      })
    await mountMain(bridge)
    fireEvent.click(tree().getByRole('button', { name: '管理项目「论文」' }))
    fireEvent.click(menu('管理项目「论文」').getByRole('menuitem', { name: '改名' }))
    let field = tree().getByRole('textbox', { name: '项目名称' })
    fireEvent.change(field, { target: { value: '不要' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    await settle()
    expect(bridge.callsTo('projects.update')).toEqual([])
    fireEvent.contextMenu(tree().getByRole('treeitem', { name: '论文' }))
    fireEvent.click(menu('管理项目「论文」').getByRole('menuitem', { name: '改名' }))
    field = tree().getByRole('textbox', { name: '项目名称' })
    fireEvent.change(field, { target: { value: '毕业论文' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: value.id, name: '毕业论文' }])

    fireEvent.click(tree().getByRole('button', { name: '管理项目「毕业论文」' }))
    const colors = within(menu('管理项目「毕业论文」').getByRole('radiogroup', { name: '项目颜色' }))
    expect(colors.getByRole('radio', { name: '蓝色' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(colors.getByRole('radio', { name: '绿色' }))
    await settle()
    expect(bridge.callsTo('projects.update').at(-1)).toEqual({ id: value.id, color: 1 })
  })

  it('经文件夹菜单确认删除后把项目移回顶层，保留当前打开的项目', async () => {
    const folder = { id: 'pfd_research', name: '科研' }
    let folders = [folder]
    let value = project({ id: 'prj_paper', name: '论文', folderId: folder.id })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([value]))
      .handle('projects.get', () => ok({ project: value, tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }))
      .handle('projects.listFolders', () => ok(folders))
      .handle('projects.deleteFolder', () => {
        folders = []
        value = { ...value, folderId: null }
        return ok({})
      })
    const { controller } = await mountMain(bridge, { name: 'project', id: value.id })

    const openDeleteConfirm = (): void => {
      fireEvent.click(tree().getByRole('button', { name: '管理文件夹「科研」' }))
      fireEvent.click(menu('管理文件夹「科研」').getByRole('menuitem', { name: '删除文件夹…' }))
    }

    openDeleteConfirm()
    await settle()
    const dialog = () => within(screen.getByRole('alertdialog', { name: '删除这个文件夹？' }))
    expect(dialog().getByText('科研')).toBeTruthy()
    expect(dialog().getByText('里面的 1 个项目：「论文」，移到项目列表顶层（不分组）')).toBeTruthy()
    fireEvent.click(dialog().getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([])
    const folderButton = tree().getByRole('treeitem', { name: '科研' })
    expect(within(document.getElementById(folderButton.getAttribute('aria-owns')!)!).getByRole('treeitem', { name: '论文' })).toBeTruthy()

    openDeleteConfirm()
    await settle()
    fireEvent.click(dialog().getByRole('button', { name: '删除文件夹' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([{ id: folder.id }])
    expect(tree().queryByRole('treeitem', { name: '科研' })).toBeNull()
    expect(tree().getByRole('treeitem', { name: '论文' }).getAttribute('aria-current')).toBe('page')
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
  })
})
