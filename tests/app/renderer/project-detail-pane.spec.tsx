// @vitest-environment jsdom
// 项目页的详情栏（V0.1.5，滴答清单式）：宽窗口点任务在页内右侧打开详情，切换、关闭、Esc、行高亮、返回栈；
// 紧凑档回落到 Sheet；说明切换任务时补存；项目笔记的新建、打开、改标题、正文自动保存、删除确认、归档只读；新建任务表单的说明。
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { Note, Project, ProjectDetail, Task, TaskRemoveInfo } from '../../../src/shared/types.ts'
import {
  disposeControllers, fail, installDomStubs, mainBridge, mountMain, NOW, ok, project, settle, task, taskDetail, taskItem, trapUnhandled,
  type FakeBridge,
} from './helpers.tsx'
import { editorText, replaceEditorText } from './editor-helpers.ts'

const originalWidth = window.innerWidth
const setWidth = (value: number): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
}

let checkUnhandled: () => void

beforeAll(installDomStubs)
beforeEach(() => {
  checkUnhandled = trapUnhandled()
  setWidth(1280)
})
afterEach(() => {
  cleanup()
  disposeControllers()
  vi.useRealTimers()
  setWidth(originalWidth)
  checkUnhandled()
})

const PROJECT = project({ id: 'prj_main', name: '方案验证' })
const A = task({ id: 'tsk_a', title: '实现最小对照', projectId: PROJECT.id })
const B = task({ id: 'tsk_b', title: '整理评价标准', projectId: PROJECT.id })
const PAGE = { name: 'project', id: PROJECT.id } as const

function note(overrides: Partial<Note> = {}): Note {
  return { id: 'note_1', projectId: PROJECT.id, title: '对照实验记录', body: '', createdAt: NOW, updatedAt: NOW, ...overrides }
}

interface World {
  project: Project
  tasks: Task[]
  notes: Note[]
}

/** 有状态的假桥：任务、笔记的增删改都落在 world 上，刷新后读到的是改过的。 */
function bridgeFor(world: World): FakeBridge {
  const itemOf = (value: Task) => taskItem(value, { projectName: world.project.name, projectArchived: world.project.archivedAt !== null })
  const detailOf = (id: string) => {
    const found = world.tasks.find(item => item.id === id)
    return found === undefined ? null : taskDetail(found, { item: itemOf(found) })
  }
  return mainBridge()
    .handle('projects.get', () => ok({
      project: world.project,
      tasks: world.tasks.map(itemOf),
      timeline: [],
      duplicateName: false, planned: { count: 0, durationMs: 0 },
    } satisfies ProjectDetail))
    .handle('projects.list', () => ok([world.project]))
    .handle('tasks.detail', ({ id }) => {
      const found = detailOf(id)
      return found === null ? fail('daybook/not-found', 'task') : ok(found)
    })
    .handle('tasks.update', (params) => {
      const index = world.tasks.findIndex(item => item.id === params.id)
      const current = world.tasks[index]!
      const next = {
        ...current,
        ...(params.description === undefined ? {} : { description: params.description }),
        ...(params.title === undefined ? {} : { title: params.title }),
      }
      world.tasks[index] = next
      return ok(next)
    })
    .handle('tasks.removeInfo', () => ok({
      blocks: 0, sessions: 0, focusMs: 0, entries: 0, entriesTo: { kind: 'project', id: PROJECT.id, name: PROJECT.name },
      conversations: 0, ownConversations: 0, reviews: 0, plans: 0, openSession: null,
    } satisfies TaskRemoveInfo))
    .handle('tasks.remove', ({ id }) => {
      world.tasks = world.tasks.filter(item => item.id !== id)
      return ok({ movedEntries: 0, entriesTo: { kind: 'project', id: PROJECT.id, name: PROJECT.name } })
    })
    .handle('notes.list', () => ok([...world.notes]))
    .handle('notes.get', ({ id }) => {
      const found = world.notes.find(item => item.id === id)
      return found === undefined ? fail('daybook/not-found', 'note') : ok(found)
    })
    .handle('notes.create', ({ projectId, title, body }) => {
      const created = note({ id: `note_${world.notes.length + 1}`, projectId, title, body: body ?? '' })
      world.notes = [created, ...world.notes]
      return ok(created)
    })
    .handle('notes.update', (params) => {
      const index = world.notes.findIndex(item => item.id === params.id)
      const current = world.notes[index]!
      const next = {
        ...current,
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.body === undefined ? {} : { body: params.body }),
      }
      world.notes[index] = next
      return ok(next)
    })
    .handle('notes.remove', ({ id }) => {
      world.notes = world.notes.filter(item => item.id !== id)
      return ok({})
    })
}

function world(overrides: Partial<World> = {}): World {
  return { project: PROJECT, tasks: [{ ...A }, { ...B }], notes: [], ...overrides }
}

/** 列表里的任务行标题按钮（详情栏里的标题按钮同名，用 data-fk 区分）。 */
function row(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-fk="row:${id}"]`)
  if (element === null) throw new Error(`no row ${id}`)
  return element
}

function noteRow(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-fk="note:${id}"]`)
  if (element === null) throw new Error(`no note row ${id}`)
  return element
}

function pane(name = '任务详情'): HTMLElement {
  return screen.getByRole('complementary', { name })
}

describe('项目页的详情栏：任务', () => {
  it('宽窗口点任务行在页内右侧打开详情，不是 Sheet；再点别的任务就换过去，当前行高亮', async () => {
    const bridge = bridgeFor(world())
    const { controller } = await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    expect(screen.queryByRole('dialog', { name: '任务详情' })).toBeNull()
    expect(within(pane()).getByRole('heading', { name: A.title })).toBeTruthy()
    expect(within(pane()).getByRole('textbox', { name: '说明' })).toBeTruthy()
    expect(row(A.id).closest('[data-selected]')).not.toBeNull()
    expect(row(A.id).getAttribute('aria-current')).toBe('true')
    expect(controller.state.projectPane).toMatchObject({ kind: 'task', id: A.id })
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'task', id: A.id }, page: PAGE })
    // 项目内容还在，四栏同时显示
    expect(screen.getByRole('heading', { name: PROJECT.name })).toBeTruthy()

    fireEvent.click(row(B.id))
    await settle()
    expect(within(pane()).getByRole('heading', { name: B.title })).toBeTruthy()
    expect(row(A.id).closest('[data-selected]')).toBeNull()
    expect(row(B.id).closest('[data-selected]')).not.toBeNull()

    // ⌘⇧N 记到栏里的任务上
    fireEvent.keyDown(document.body, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    expect(controller.state.composer).toMatchObject({ target: { kind: 'task', id: B.id } })
    act(() => {
      controller.closeComposer()
    })

    // 栏顶的关闭
    fireEvent.click(within(pane()).getByRole('button', { name: '关闭' }))
    await settle()
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
    expect(controller.state.projectPane).toBeNull()
    expect(bridge.callsTo('ui.context').at(-1)).toEqual({ context: { kind: 'project', id: PROJECT.id }, page: PAGE })
  })

  it('焦点在栏里时 Esc 关闭，焦点回到那一行；弹层开着时 Esc 先关弹层', async () => {
    await mountMain(bridgeFor(world()), PAGE)
    row(A.id).focus()
    fireEvent.click(row(A.id))
    await settle()
    const more = within(pane()).getByRole('button', { name: '更多操作' })
    fireEvent.click(more)
    const menu = screen.getByRole('menu', { name: '更多操作' })
    fireEvent.keyDown(menu, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(pane()).toBeTruthy()
    const close = within(pane()).getByRole('button', { name: '关闭' })
    close.focus()
    fireEvent.keyDown(close, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
    expect(document.activeElement).toBe(row(A.id))
  })

  it('行菜单的「打开」也在栏里打开', async () => {
    await mountMain(bridgeFor(world()), PAGE)
    fireEvent.contextMenu(row(B.id))
    fireEvent.click(screen.getByRole('menuitem', { name: /^打开/ }))
    await settle()
    expect(within(pane()).getByRole('heading', { name: B.title })).toBeTruthy()
  })

  it('紧凑档（宽 < 1080）没有详情栏，点任务打开 Sheet；窗口变窄时栏里的任务改到 Sheet 里', async () => {
    setWidth(1024)
    const { controller } = await mountMain(bridgeFor(world()), PAGE)
    fireEvent.click(row(A.id))
    await settle()
    expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
    expect(controller.state.projectPane).toBeNull()
    act(() => {
      controller.closeTaskDetails(A.id)
    })
    await settle()

    setWidth(1280)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    fireEvent.click(row(B.id))
    await settle()
    expect(pane()).toBeTruthy()
    setWidth(1024)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await settle()
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
    expect(controller.state.projectPane).toBeNull()
    expect(controller.state.taskDialog?.id).toBe(B.id)
    expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy()
  })

  it('跳到别处时栏一起记进返回栈，「‹ 返回」时摆回去；侧栏换页时清掉', async () => {
    const { controller } = await mountMain(bridgeFor(world()), PAGE)
    fireEvent.click(row(A.id))
    await settle()
    act(() => {
      controller.jump({ name: 'week' }, PROJECT.name)
    })
    await settle()
    expect(controller.state.projectPane).toBeNull()
    act(() => {
      controller.goBack()
    })
    await settle()
    expect(controller.state.page).toEqual(PAGE)
    expect(within(pane()).getByRole('heading', { name: A.title })).toBeTruthy()

    act(() => {
      controller.navigate({ name: 'week' })
    })
    act(() => {
      controller.navigate(PAGE)
    })
    await settle()
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
  })

  it('切换到别的任务时立即补存说明，不等 800ms', async () => {
    const data = world()
    const bridge = bridgeFor(data)
    await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    replaceEditorText(within(pane()).getByRole('textbox', { name: '说明' }), '先跑一组对照')
    fireEvent.click(row(B.id))
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, description: '先跑一组对照' }])
    expect(data.tasks[0]!.description).toBe('先跑一组对照')
    expect(editorText(within(pane()).getByRole('textbox', { name: '说明' }))).toBe('')
  })

  it('任务删掉后栏自动关上；归档后栏里显示归档提示、说明只读', async () => {
    const data = world({ tasks: [{ ...A, description: '**要点**' }, { ...B }] })
    const bridge = bridgeFor(data)
    await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    act(() => {
      data.tasks[0] = { ...data.tasks[0]!, archivedAt: NOW }
    })
    fireEvent.click(row(B.id))
    fireEvent.click(row(A.id))
    await settle()
    expect(within(pane()).queryByRole('textbox', { name: '说明' })).toBeNull()
    expect(pane().querySelector('.db-task-desc strong')?.textContent).toBe('要点')

    fireEvent.click(row(B.id))
    await settle()
    fireEvent.click(within(pane()).getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除任务…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这个任务？' })).getByRole('button', { name: '删除任务' }))
    await settle()
    expect(bridge.callsTo('tasks.remove')).toEqual([{ id: B.id }])
    expect(screen.queryByRole('complementary', { name: '任务详情' })).toBeNull()
  })

  it('详情栏宽度可拖：默认 440，范围 360–640，方向键改宽度并记在本机', async () => {
    await mountMain(bridgeFor(world()), PAGE)
    fireEvent.click(row(A.id))
    await settle()
    const handle = screen.getByRole('separator', { name: '调整详情栏宽度' })
    expect([handle.getAttribute('aria-valuenow'), handle.getAttribute('aria-valuemin'), handle.getAttribute('aria-valuemax')]).toEqual(['440', '360', '640'])
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(localStorage.getItem('daybook.detailWidth')).toBe('456')
    expect(pane().style.getPropertyValue('--db-detail-width')).toBe('456px')
  })
})

describe('项目页的笔记', () => {
  it('主列顺序：待办、笔记、已完成', async () => {
    const finished = task({ id: 'tsk_done', title: '已经做完', projectId: PROJECT.id, status: 'done' })
    await mountMain(bridgeFor(world({ tasks: [A, finished] })), PAGE)
    const names = [...document.querySelectorAll('.db-list-page > section')].map(el => el.getAttribute('aria-label') ?? el.querySelector('h2')?.textContent)
    const order = ['待办', '笔记', '已完成'].map(name => names.findIndex(item => item?.startsWith(name)))
    expect(order.every(index => index >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((x, y) => x - y))
  })

  it('没有任务的项目也有笔记一组：输入标题回车新建，建好后在栏里打开、正文聚焦', async () => {
    const data = world({ tasks: [] })
    const bridge = bridgeFor(data)
    const { controller } = await mountMain(bridge, PAGE)
    expect(screen.getByText('这个项目还没有任务')).toBeTruthy()
    const group = screen.getByRole('region', { name: '笔记' })
    expect(group.querySelector('.db-count')?.textContent).toBe('0')
    fireEvent.click(within(group).getByRole('button', { name: '添加笔记' }))
    const input = screen.getByRole('textbox', { name: '新笔记标题' })
    fireEvent.change(input, { target: { value: '  资料清单  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('notes.create')).toEqual([{ projectId: PROJECT.id, title: '资料清单' }])
    expect(controller.state.projectPane).toMatchObject({ kind: 'note', id: 'note_1' })
    const notePane = pane('笔记')
    expect(within(notePane).getByRole<HTMLInputElement>('textbox', { name: '笔记标题' }).value).toBe('资料清单')
    expect(document.activeElement).toBe(within(notePane).getByRole('textbox', { name: '笔记正文' }))
    expect(screen.getByRole('region', { name: '笔记' }).querySelector('.db-count')?.textContent).toBe('1')
    expect(noteRow('note_1').closest('[data-selected]')).not.toBeNull()
  })

  it('点笔记在栏里打开：标题回车保存，空标题不存并说明；正文停止输入 800ms 自动保存', async () => {
    const data = world({ notes: [note({ id: 'note_1', title: '对照实验记录', body: '第一轮' })] })
    const bridge = bridgeFor(data)
    await mountMain(bridge, PAGE)
    fireEvent.click(noteRow('note_1'))
    await settle()
    const notePane = pane('笔记')
    const title = within(notePane).getByRole<HTMLInputElement>('textbox', { name: '笔记标题' })
    fireEvent.change(title, { target: { value: '   ' } })
    fireEvent.keyDown(title, { key: 'Enter' })
    await settle()
    expect(within(notePane).getByRole('alert').textContent).toBe('笔记标题不能为空')
    fireEvent.change(title, { target: { value: '对照实验记录（二）' } })
    fireEvent.keyDown(title, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([{ id: 'note_1', title: '对照实验记录（二）' }])

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const body = within(notePane).getByRole('textbox', { name: '笔记正文' })
    expect(editorText(body)).toBe('第一轮')
    replaceEditorText(body, '第一轮\n第二轮 #对照')
    act(() => {
      vi.advanceTimersByTime(800)
    })
    await settle()
    expect(bridge.callsTo('notes.update').at(-1)).toEqual({ id: 'note_1', body: '第一轮\n第二轮 #对照' })
    expect(within(notePane).getByText('已保存')).toBeTruthy()
  })

  it('删除笔记先确认，写明不能恢复；取消不删，确认后删掉并关栏', async () => {
    const data = world({ notes: [note({ id: 'note_1' })] })
    const bridge = bridgeFor(data)
    await mountMain(bridge, PAGE)
    fireEvent.click(noteRow('note_1'))
    await settle()
    fireEvent.click(within(pane('笔记')).getByRole('button', { name: '删除笔记…' }))
    await settle()
    let dialog = screen.getByRole('alertdialog', { name: '删除这条笔记？' })
    expect(dialog.textContent).toContain('删除后不能恢复')
    expect(dialog.textContent).toContain('对照实验记录')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('notes.remove')).toEqual([])

    fireEvent.click(within(pane('笔记')).getByRole('button', { name: '删除笔记…' }))
    await settle()
    dialog = screen.getByRole('alertdialog', { name: '删除这条笔记？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '删除笔记' }))
    await settle()
    expect(bridge.callsTo('notes.remove')).toEqual([{ id: 'note_1' }])
    expect(screen.queryByRole('complementary', { name: '笔记' })).toBeNull()
    expect(screen.getByText('已删除笔记')).toBeTruthy()
    expect(document.querySelector('[data-fk="note:note_1"]')).toBeNull()
  })

  it('项目归档后笔记只读：不能新建、删除，标题是文字，正文按格式显示', async () => {
    const archived = { ...PROJECT, archivedAt: NOW }
    await mountMain(bridgeFor(world({ project: archived, notes: [note({ id: 'note_1', body: '**结论**' })] })), PAGE)
    const group = screen.getByRole('region', { name: '笔记' })
    expect(within(group).queryByRole('button', { name: '添加笔记' })).toBeNull()
    fireEvent.click(noteRow('note_1'))
    await settle()
    const notePane = pane('笔记')
    expect(within(notePane).queryByRole('textbox')).toBeNull()
    expect(within(notePane).queryByRole('button', { name: '删除笔记…' })).toBeNull()
    expect(within(notePane).getByRole('heading', { name: '对照实验记录' })).toBeTruthy()
    expect(notePane.querySelector('.db-note-text strong')?.textContent).toBe('结论')
    expect(within(notePane).getByText('项目已归档，笔记只能查看')).toBeTruthy()
  })

  it('归档且没有笔记的项目不显示笔记一组', async () => {
    await mountMain(bridgeFor(world({ project: { ...PROJECT, archivedAt: NOW } })), PAGE)
    expect(screen.queryByRole('region', { name: '笔记' })).toBeNull()
  })

  it('紧凑档点笔记：用和任务 Sheet 同样外框的 Sheet 打开，Esc 关闭', async () => {
    setWidth(1024)
    const { controller } = await mountMain(bridgeFor(world({ notes: [note({ id: 'note_1' })] })), PAGE)
    fireEvent.click(noteRow('note_1'))
    await settle()
    const sheet = screen.getByRole('dialog', { name: '笔记' })
    expect(sheet.classList.contains('db-sheet')).toBe(true)
    expect(within(sheet).getByRole('textbox', { name: '笔记正文' })).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: '笔记' })).toBeNull()
    fireEvent.keyDown(within(sheet).getByRole('button', { name: '关闭' }), { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: '笔记' })).toBeNull()
    expect(controller.state.projectPane).toBeNull()
  })
})

describe('新建任务表单的说明', () => {
  it('说明是 Markdown 编辑框：写的内容随任务一起建；⌘↩ 直接新建', async () => {
    const bridge = mainBridge().handle('tasks.create', () => ok(task({ id: 'tsk_new', title: '整理结果' })))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '整理结果' } })
    const description = within(dialog).getByRole('textbox', { name: '说明' })
    replaceEditorText(description, '- 先看 **基线**')
    fireEvent.keyDown(description, { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('tasks.create')).toEqual([{ title: '整理结果', projectId: null, description: '- 先看 **基线**', dueDate: null, estimateMinutes: null }])
  })
})

describe('审查后的修正', () => {
  it('保存途中又打了字、随即关栏，那次保存失败后气泡里的「重试」存最新内容', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const data = world()
    const bridge = bridgeFor(data)
    let release: ((result: ReturnType<typeof fail>) => void) | null = null
    bridge.handle('tasks.update', (params) => {
      if (bridge.callsTo('tasks.update').length === 1) {
        return new Promise((resolve) => {
          release = resolve
        })
      }
      const index = data.tasks.findIndex(item => item.id === params.id)
      data.tasks[index] = { ...data.tasks[index]!, description: params.description ?? '' }
      return ok(data.tasks[index])
    })
    const { controller } = await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    const desc = within(pane()).getByRole('textbox', { name: '说明' })
    replaceEditorText(desc, '第一段')
    act(() => {
      vi.advanceTimersByTime(800)
    })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, description: '第一段' }])
    replaceEditorText(desc, '第一段，又补了几个字')
    act(() => {
      controller.closeProjectPane()
    })
    await settle()
    // 卸载时那次补存被途中的保存挡回，没有发第二次
    expect(bridge.callsTo('tasks.update')).toHaveLength(1)
    act(() => {
      release?.(fail('daybook/internal'))
    })
    await settle()
    const toast = document.querySelector<HTMLElement>('.db-toast-error')!
    expect(toast.textContent).toContain('刚才的修改没有保存上')
    fireEvent.click(within(toast).getByRole('button', { name: '重试' }))
    await settle()
    expect(bridge.callsTo('tasks.update').at(-1)).toEqual({ id: A.id, description: '第一段，又补了几个字' })
    expect(data.tasks[0]!.description).toBe('第一段，又补了几个字')
  })

  it('输入法组字期间不自动保存，组字结束后照常计时再存', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const bridge = bridgeFor(world({ notes: [note({ id: 'note_1', body: '第一轮' })] }))
    await mountMain(bridge, PAGE)
    fireEvent.click(noteRow('note_1'))
    await settle()
    const notePane = pane('笔记')
    const wrapper = notePane.querySelector<HTMLElement>('.db-note-text')!
    const body = within(notePane).getByRole('textbox', { name: '笔记正文' })
    fireEvent.compositionStart(wrapper)
    replaceEditorText(body, '第一轮 di')
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([])
    fireEvent.compositionEnd(wrapper)
    replaceEditorText(body, '第一轮 第')
    act(() => {
      vi.advanceTimersByTime(800)
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([{ id: 'note_1', body: '第一轮 第' }])
  })

  it('笔记标题没回车就换了页：卸载时补存；失焦已经存过的不重复发', async () => {
    const bridge = bridgeFor(world({ notes: [note({ id: 'note_1', title: '对照实验记录' })] }))
    const { controller } = await mountMain(bridge, PAGE)
    fireEvent.click(noteRow('note_1'))
    await settle()
    fireEvent.change(within(pane('笔记')).getByRole('textbox', { name: '笔记标题' }), { target: { value: '对照实验记录（定稿）' } })
    act(() => {
      controller.navigate({ name: 'week' })
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([{ id: 'note_1', title: '对照实验记录（定稿）' }])

    act(() => {
      controller.navigate(PAGE)
    })
    await settle()
    fireEvent.click(noteRow('note_1'))
    await settle()
    const title = within(pane('笔记')).getByRole('textbox', { name: '笔记标题' })
    fireEvent.change(title, { target: { value: '对照实验记录（三）' } })
    fireEvent.blur(title)
    await settle()
    act(() => {
      controller.navigate({ name: 'week' })
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([
      { id: 'note_1', title: '对照实验记录（定稿）' },
      { id: 'note_1', title: '对照实验记录（三）' },
    ])
  })

  it('任务标题没回车就换了页：卸载时补存；回车、失焦存过的和 Esc 放弃的不重复发', async () => {
    const bridge = bridgeFor(world())
    const { controller } = await mountMain(bridge, PAGE)
    const edit = async (current: string, value: string): Promise<HTMLElement> => {
      fireEvent.click(row(A.id))
      await settle()
      fireEvent.click(within(pane()).getByRole('button', { name: current }))
      await settle()
      const input = within(pane()).getByRole('textbox', { name: '标题' })
      fireEvent.change(input, { target: { value } })
      return input
    }
    const leave = async (): Promise<void> => {
      act(() => {
        controller.navigate({ name: 'week' })
      })
      await settle()
    }
    const back = async (): Promise<void> => {
      act(() => {
        controller.navigate(PAGE)
      })
      await settle()
    }

    // ⌘1 之类的快捷键直接换页，输入框随详情栏被移除
    await edit(A.title, '新标题')
    fireEvent.keyDown(window, { key: '1', code: 'Digit1', metaKey: true })
    await settle()
    expect(controller.state.page.name).toBe('week')
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, title: '新标题' }])

    // 失焦已经存过：卸载不再发
    await back()
    fireEvent.blur(await edit('新标题', '二号标题'))
    await settle()
    await leave()
    expect(bridge.callsTo('tasks.update')).toHaveLength(2)

    // Esc 放弃：不存
    await back()
    fireEvent.keyDown(await edit('二号标题', '放弃的标题'), { key: 'Escape' })
    await settle()
    await leave()
    expect(bridge.callsTo('tasks.update')).toHaveLength(2)
  })

  it('栏里开着任务、上面又叠了别的任务 Sheet：窗口变窄不顶掉 Sheet；关 Sheet 后上下文回到栏里的任务', async () => {
    const bridge = bridgeFor(world())
    const { controller } = await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    act(() => {
      controller.openTaskDetails(B.id, B.title)
    })
    await settle()
    act(() => {
      controller.closeTaskDetails(B.id)
    })
    await settle()
    expect(bridge.callsTo('ui.context').at(-1)?.context).toEqual({ kind: 'task', id: A.id })

    act(() => {
      controller.openTaskDetails(B.id, B.title)
    })
    await settle()
    setWidth(1024)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await settle()
    expect(controller.state.projectPane).toBeNull()
    expect(controller.state.taskDialog?.id).toBe(B.id)
    expect(bridge.callsTo('ui.context').at(-1)?.context).toEqual({ kind: 'task', id: B.id })
  })

  it('笔记行和任务行同属一组 roving：↓ 从最后一个任务走到笔记，↑ 走回来；只有笔记时笔记行是 Tab 停点', async () => {
    await mountMain(bridgeFor(world({ notes: [note({ id: 'note_1' })] })), PAGE)
    row(B.id).focus()
    fireEvent.keyDown(row(B.id), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(noteRow('note_1'))
    expect(noteRow('note_1').tabIndex).toBe(0)
    expect(row(B.id).tabIndex).toBe(-1)
    fireEvent.keyDown(noteRow('note_1'), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(row(B.id))
    cleanup()
    disposeControllers()

    await mountMain(bridgeFor(world({ tasks: [], notes: [note({ id: 'note_1' })] })), PAGE)
    expect(noteRow('note_1').tabIndex).toBe(0)
  })
})

describe('详情头部的「⋯」（审查 1：一点就崩）', () => {
  /**
   * 时钟要会走（生产就是 Date.now）：固定时钟下 useNow 挂载后的 setNow 被判等跳过，组件没有待处理的更新，
   * 点击时更新函数当场执行，盖住了「更新函数被推迟到渲染期、event.currentTarget 已是 null」的问题。
   */
  it('会走的时钟下第一次点就弹出菜单；Esc 关掉、再点一次还能打开，详情栏不变成出错页', async () => {
    let tick = 0
    await mountMain(bridgeFor(world()), PAGE, { now: () => NOW + (tick += 7) })
    fireEvent.click(row(A.id))
    await settle()
    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(within(pane()).getByRole('button', { name: '更多操作' }))
      await settle()
      const menu = screen.getByRole('menu', { name: '更多操作' })
      expect(within(menu).getByRole('menuitem', { name: '删除任务…' })).toBeTruthy()
      fireEvent.keyDown(menu, { key: 'Escape' })
      await settle()
      expect(screen.queryByRole('menu', { name: '更多操作' })).toBeNull()
    }
    expect(screen.queryByTestId('page-failed')).toBeNull()
    expect(within(pane()).getByRole('heading', { name: A.title })).toBeTruthy()
  })
})

describe('没存上的长文本不丢（审查 #3、#8）', () => {
  it('关栏后才保存失败：气泡消失以后，重新打开同一任务，没存上的说明还在编辑框里并写明原因；改好存上后不再放回', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const data = world()
    const bridge = bridgeFor(data)
    const update = bridge.handlers['tasks.update']!
    bridge.handle('tasks.update', params => (params.description?.includes('超长') === true ? fail('daybook/invalid-params', 'description') : update(params)))
    const { controller } = await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    replaceEditorText(within(pane()).getByRole('textbox', { name: '说明' }), '一段超长的说明')
    act(() => {
      controller.closeProjectPane()
    })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, description: '一段超长的说明' }])
    expect(document.querySelector('.db-toast-error')?.textContent).toContain('重新打开时内容还在编辑框里')
    // 气泡到时间自己消失
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    await settle()
    expect(document.querySelector('.db-toast-error')).toBeNull()

    fireEvent.click(row(A.id))
    await settle()
    const desc = within(pane()).getByRole('textbox', { name: '说明' })
    expect(editorText(desc)).toBe('一段超长的说明')
    expect(within(pane()).getByRole('alert').textContent).toContain('没有保存上')
    replaceEditorText(desc, '改短了的说明')
    act(() => {
      vi.advanceTimersByTime(800)
    })
    await settle()
    expect(data.tasks[0]!.description).toBe('改短了的说明')
    act(() => {
      controller.closeProjectPane()
    })
    await settle()
    fireEvent.click(row(A.id))
    await settle()
    expect(editorText(within(pane()).getByRole('textbox', { name: '说明' }))).toBe('改短了的说明')
    expect(within(pane()).queryByRole('alert')).toBeNull()
  })

  it('退出前主进程要求补存：不等 800ms、不等组字结束，说明和笔记正文都写进去，写完才回执', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const data = world({ notes: [note({ id: 'note_1', body: '第一轮' })] })
    const bridge = bridgeFor(data)
    const update = bridge.handlers['tasks.update']!
    let release: (() => void) | null = null
    bridge.handle('tasks.update', params => new Promise((resolve) => {
      release = () => {
        resolve(update(params))
      }
    }))
    bridge.handle('ui.editsFlushed', () => ok({}))
    await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    replaceEditorText(within(pane()).getByRole('textbox', { name: '说明' }), '刚打完的最后一句')
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([])

    act(() => {
      bridge.emit('ui.flushEdits', {})
    })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, description: '刚打完的最后一句' }])
    // 保存还没回来：不回执
    expect(bridge.callsTo('ui.editsFlushed')).toEqual([])
    act(() => {
      release?.()
    })
    await settle()
    expect(data.tasks[0]!.description).toBe('刚打完的最后一句')
    expect(bridge.callsTo('ui.editsFlushed')).toEqual([{}])

    // 笔记正文：输入法还在组字也照样存
    fireEvent.click(noteRow('note_1'))
    await settle()
    const notePane = pane('笔记')
    fireEvent.compositionStart(notePane.querySelector<HTMLElement>('.db-note-text')!)
    replaceEditorText(within(notePane).getByRole('textbox', { name: '笔记正文' }), '第一轮 第二')
    act(() => {
      bridge.emit('ui.flushEdits', {})
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([{ id: 'note_1', body: '第一轮 第二' }])
    expect(bridge.callsTo('ui.editsFlushed')).toHaveLength(2)
  })

  it('退出前的补存也包括改着没按回车的标题', async () => {
    const data = world({ notes: [note({ id: 'note_1', title: '对照实验记录' })] })
    const bridge = bridgeFor(data).handle('ui.editsFlushed', () => ok({}))
    await mountMain(bridge, PAGE)
    fireEvent.click(row(A.id))
    await settle()
    fireEvent.click(within(pane()).getByRole('button', { name: A.title }))
    fireEvent.change(within(pane()).getByRole('textbox', { name: '标题' }), { target: { value: '实现最小对照（第二版）' } })
    act(() => {
      bridge.emit('ui.flushEdits', {})
    })
    await settle()
    expect(bridge.callsTo('tasks.update')).toEqual([{ id: A.id, title: '实现最小对照（第二版）' }])
    expect(bridge.callsTo('ui.editsFlushed')).toEqual([{}])

    fireEvent.click(noteRow('note_1'))
    await settle()
    fireEvent.change(within(pane('笔记')).getByRole('textbox', { name: '笔记标题' }), { target: { value: '对照实验记录（定稿）' } })
    act(() => {
      bridge.emit('ui.flushEdits', {})
    })
    await settle()
    expect(bridge.callsTo('notes.update')).toEqual([{ id: 'note_1', title: '对照实验记录（定稿）' }])
    expect(bridge.callsTo('ui.editsFlushed')).toHaveLength(2)
  })
})

describe('已归档的项目页：⌘N、⇧⌘N 不以该项目为目标', () => {
  const archived = { ...PROJECT, archivedAt: NOW }

  it('⌘N 的新建任务表单不预填归档项目，提交不带项目', async () => {
    const bridge = bridgeFor(world({ project: archived })).handle('tasks.create', () => ok(task({ id: 'tsk_new', title: '补一个任务' })))
    const { controller } = await mountMain(bridge, PAGE)
    await settle()
    fireEvent.keyDown(window, { key: 'n', code: 'KeyN', metaKey: true })
    await settle()
    expect(controller.state.taskForm).toMatchObject({ projectId: null })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    expect(within(dialog).getByRole('combobox', { name: '项目' }).textContent).not.toBe('')
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '补一个任务' } })
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: '标题' }), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.create')[0]).toMatchObject({ title: '补一个任务', projectId: null })
  })

  it('表单拿到归档项目的预填（别处打开）时兜底成无项目', async () => {
    const bridge = bridgeFor(world({ project: archived })).handle('tasks.create', () => ok(task({ id: 'tsk_new', title: 'x' })))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.openTaskForm({ projectId: archived.id, selectAfterCreate: false })
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    expect(within(dialog).getByRole('combobox', { name: '项目' }).textContent).not.toBe('')
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: 'x' } })
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: '标题' }), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('tasks.create')[0]).toMatchObject({ projectId: null })
  })

  it('⇧⌘N 退回收件箱，仍可改归属；未归档的项目页照旧记到项目', async () => {
    const { controller } = await mountMain(bridgeFor(world({ project: archived })), PAGE)
    await settle()
    fireEvent.keyDown(document.body, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    expect(controller.state.composer).toMatchObject({ target: { kind: 'inbox' }, allowChange: true })
    cleanup()
    disposeControllers()
    const live = await mountMain(bridgeFor(world()), PAGE)
    await settle()
    fireEvent.keyDown(document.body, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    expect(live.controller.state.composer).toMatchObject({ target: { kind: 'project', id: PROJECT.id } })
  })
})

describe('窄栏下的布局（V0.1.5 审查：按钮被挤出栏外）', () => {
  it('栏头：「⋯」「关闭」在不收缩的后一组；计时、和教练聊在前一组，带收成图标的类，读屏名不变', async () => {
    await mountMain(bridgeFor(world()), PAGE)
    fireEvent.click(row(A.id))
    await settle()
    const actions = pane().querySelector('.db-sheet-actions')!
    const start = actions.querySelector<HTMLElement>('.db-sheet-actions-start')!
    const end = actions.querySelector<HTMLElement>('.db-sheet-actions-end')!
    expect(within(end).getByRole('button', { name: '更多操作' })).toBeTruthy()
    expect(within(end).getByRole('button', { name: '关闭' })).toBeTruthy()
    expect(within(start).queryByRole('button', { name: '关闭' })).toBeNull()
    for (const name of ['开始专注', '和教练聊']) {
      const button = within(start).getByRole('button', { name: new RegExp(name) })
      expect(button.classList.contains('db-btn-collapse')).toBe(true)
      // 文字仍在 DOM 里（样式只是视觉隐藏），读屏和提示都读得到
      expect(button.querySelector('span')?.textContent).toMatch(new RegExp(name))
    }
  })

  it('项目页页头：和教练聊、记一条、时间线都带收成图标的类，时间线的计数不在被收的文字里', async () => {
    await mountMain(bridgeFor(world()), PAGE)
    const head = document.querySelector('.db-project-main .db-pagehead-actions')!
    for (const button of head.querySelectorAll<HTMLElement>('.db-btn-collapse')) {
      expect(button.querySelector(':scope > span:not(.db-btn-count)')).not.toBeNull()
    }
    expect(head.querySelectorAll('.db-btn-collapse')).toHaveLength(3)
    expect(head.querySelector('[data-fk="timeline"] .db-btn-count')).not.toBeNull()
  })

  it('样式：栏和项目内容是容器，窄时收图标；栏里的计划、专注行换成能收缩的列，工具按钮浮在行尾', () => {
    const css = readFileSync('src/app/renderer/styles/screens.css', 'utf8')
    expect(css).toMatch(/\.db-detail-pane \{ container: dpane \/ inline-size; \}/)
    expect(css).toMatch(/\.db-project-main \{ container: projmain \/ inline-size; \}/)
    expect(css).toMatch(/@container projmain \(max-width: \d+px\)/)
    expect(css).toMatch(/@container dpane \(max-width: \d+px\)/)
    const rowRule = /\.db-detail-pane \.db-trow:is\(\[data-slot\], \[data-fk\^='session:'\]\) \{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(rowRule).toContain('grid-template-columns: 14px minmax(0, 1fr) auto')
    expect(css).toMatch(/\.db-detail-pane \.db-trow-tools \{ position: absolute/)
    expect(css).toMatch(/\.db-sheet-actions-end \{[^}]*flex: none/)
  })
})
