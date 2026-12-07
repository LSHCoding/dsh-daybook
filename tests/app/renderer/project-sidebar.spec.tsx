// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ProjectFolder } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

function sidebar() {
  return within(screen.getByRole('navigation', { name: '项目导航' }))
}

describe('项目导航', () => {
  it('把快捷列表放在项目之前，切换时保留项目导航', async () => {
    const active = project({ id: 'prj_active', name: '论文' })
    const archived = project({ id: 'prj_archived', name: '旧项目', archivedAt: 1 })
    const bridge = mainBridge()
      .handle('projects.list', () => ok([active, archived]))
      .handle('projects.listFolders', () => ok([]))
      .handle('tasks.forProjectView', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'projects' })

    expect(sidebar().getAllByRole('button').slice(0, 3).map(button => button.textContent)).toEqual(['今天', '接下来 7 天', 'Inbox'])
    expect(sidebar().queryByRole('button', { name: '旧项目' })).toBeNull()
    fireEvent.click(sidebar().getByRole('button', { name: '接下来 7 天' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'project-tasks', view: 'next7' })
    expect(sidebar().getByRole('button', { name: '接下来 7 天' }).getAttribute('aria-current')).toBe('page')
    expect(sidebar().getByRole('button', { name: '论文' })).toBeTruthy()
  })

  it('创建文件夹后可以移动项目，折叠时保留当前页，并可把项目移回顶层', async () => {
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
      .handle('projects.update', ({ folderId }) => {
        value = { ...value, folderId: folderId ?? null }
        return ok(value)
      })
    const { controller } = await mountMain(bridge, { name: 'project', id: value.id })
    expect(sidebar().getByRole('button', { name: '论文' }).getAttribute('aria-current')).toBe('page')

    fireEvent.click(sidebar().getByRole('button', { name: '新建文件夹' }))
    const create = within(screen.getByRole('dialog', { name: '新建文件夹' }))
    fireEvent.change(create.getByRole('textbox', { name: '文件夹名称' }), { target: { value: '  科研  ' } })
    fireEvent.click(create.getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('projects.createFolder')).toEqual([{ name: '科研' }])

    const move = async (folderId: string): Promise<void> => {
      fireEvent.click(sidebar().getByRole('button', { name: '移动「论文」' }))
      const dialog = within(screen.getByRole('dialog', { name: '移动「论文」' }))
      fireEvent.change(dialog.getByRole('combobox', { name: '移到文件夹' }), { target: { value: folderId } })
      fireEvent.click(dialog.getByRole('button', { name: '保存' }))
      await settle()
    }

    await move('pfd_research')
    const folder = sidebar().getByRole('button', { name: '科研' })
    const children = document.getElementById(folder.getAttribute('aria-controls') ?? '')!
    expect(within(children).getByRole('button', { name: '论文' })).toBeTruthy()
    fireEvent.click(folder)
    expect(sidebar().queryByRole('button', { name: '论文' })).toBeNull()
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
    fireEvent.click(folder)

    await move('')
    expect(within(children).queryByRole('button', { name: '论文' })).toBeNull()
    expect(sidebar().getByRole('button', { name: '论文' })).toBeTruthy()
    expect(bridge.callsTo('projects.update')).toEqual([{ id: value.id, folderId: 'pfd_research' }, { id: value.id, folderId: null }])
  })

  it('确认删除后把项目移回顶层，保留当前打开的项目', async () => {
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
    const remove = sidebar().getByRole('button', { name: '删除文件夹「科研」' })

    fireEvent.click(remove)
    const dialog = () => within(screen.getByRole('dialog', { name: '删除文件夹' }))
    expect(dialog().getByText(/里面的项目会保留，并移到项目列表顶层/)).toBeTruthy()
    fireEvent.click(dialog().getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([])
    const folderButton = sidebar().getByRole('button', { name: '科研' })
    expect(within(document.getElementById(folderButton.getAttribute('aria-controls')!)!).getByRole('button', { name: '论文' })).toBeTruthy()

    fireEvent.click(folderButton)
    fireEvent.click(remove)
    fireEvent.click(dialog().getByRole('button', { name: '删除' }))
    await settle()
    expect(bridge.callsTo('projects.deleteFolder')).toEqual([{ id: folder.id }])
    expect(sidebar().queryByRole('button', { name: '科研' })).toBeNull()
    expect(sidebar().getByRole('button', { name: '论文' }).getAttribute('aria-current')).toBe('page')
    expect(controller.state.page).toEqual({ name: 'project', id: value.id })
  })
})
