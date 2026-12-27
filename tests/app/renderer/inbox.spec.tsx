// @vitest-environment jsdom
// 收件箱页（V0.1.2 inbox 组）：多选（单击、⌘ 点击、⇧ 点击）、批量指定归属和删除、撤销、拖到侧栏项目上、键盘、
// 选择器里的收件箱、记一条里的选择器、空状态。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, ok, project, settle, targetOption, trapUnhandled,
  type FakeBridge,
} from './helpers.tsx'
import { replaceEditorText } from './editor-helpers.ts'
import { conversationSummary } from './ai-fixtures.ts'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  vi.restoreAllMocks()
  checkUnhandled()
})

const A = entry({ id: 'ent_a', body: '买猫粮' })
const B = entry({ id: 'ent_b', body: '博客选题' })
const C = entry({ id: 'ent_c', body: '读完第四章', sessionId: 'wss_x' })
const PROJECT = project({ id: 'prj_a', name: '方案验证', color: 3 })

function bridgeWith(...entries: typeof A[]): FakeBridge {
  const projectOption = { ...targetOption('project', '方案验证'), target: { kind: 'project' as const, id: PROJECT.id } }
  return mainBridge()
    .handle('entries.inbox', () => ok(entries.map(item => entryView(item))))
    .handle('projects.list', () => ok([PROJECT]))
    .handle('capture.targets', () => ok([projectOption]))
    .handle('entries.reassign', ({ id }) => ok(entries.find(item => item.id === id) ?? A))
    .handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
    .handle('entries.remove', () => ok({ referencedBy: { conversations: 0, reviews: 0 } }))
}

function rows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.db-inbox-row'))
}

function selectedIds(): string[] {
  return rows().filter(row => row.hasAttribute('data-selected')).map(row => row.dataset.entry ?? '')
}

describe('选择', () => {
  it('单击只选这一条，⌘ 点击追加和取消，⇧ 点击从锚点连选，勾选框单击是累加', async () => {
    await mountMain(bridgeWith(A, B, C), { name: 'inbox' })
    const [first, second, third] = rows() as [HTMLElement, HTMLElement, HTMLElement]
    fireEvent.click(first)
    expect(selectedIds()).toEqual(['ent_a'])
    fireEvent.click(second)
    expect(selectedIds()).toEqual(['ent_b'])
    fireEvent.click(third, { metaKey: true })
    expect(selectedIds()).toEqual(['ent_b', 'ent_c'])
    fireEvent.click(second, { metaKey: true })
    expect(selectedIds()).toEqual(['ent_c'])
    fireEvent.click(first)
    fireEvent.click(third, { shiftKey: true })
    expect(selectedIds()).toEqual(['ent_a', 'ent_b', 'ent_c'])
    fireEvent.click(first)
    fireEvent.click(within(third).getByRole('checkbox'))
    expect(selectedIds()).toEqual(['ent_a', 'ent_c'])
    expect(document.querySelector('.db-batchbar-text')?.textContent).toBe('已选 2 条')
  })

  it('键盘：空格累加、⇧↓ 扩选、⌘A 全选、Esc 清掉', async () => {
    await mountMain(bridgeWith(A, B, C), { name: 'inbox' })
    const [first, second] = rows() as [HTMLElement, HTMLElement]
    first.focus()
    fireEvent.keyDown(first, { key: ' ' })
    expect(selectedIds()).toEqual(['ent_a'])
    fireEvent.keyDown(first, { key: 'ArrowDown', shiftKey: true })
    expect(selectedIds()).toEqual(['ent_a', 'ent_b'])
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(second, { key: 'a', code: 'KeyA', metaKey: true })
    expect(selectedIds()).toHaveLength(3)
    fireEvent.keyDown(second, { key: 'Escape' })
    expect(selectedIds()).toEqual([])
  })
})

describe('批量指定归属与撤销', () => {
  it('两条一起指定到项目：逐条保存，气泡带撤销，撤销把挂在会话上的记录还原成会话目标', async () => {
    const bridge = bridgeWith(A, C)
    await mountMain(bridge, { name: 'inbox' })
    const [first, second] = rows() as [HTMLElement, HTMLElement]
    fireEvent.click(first)
    fireEvent.click(second, { metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: '给所选的 2 条指定归属' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '指定归属 · 2 条想法' })
    // 从收件箱打开：选择器不列「收件箱」；其中一条在会话里记下，先说明关联会解除。
    expect(within(dialog).queryByRole('option', { name: /收件箱/ })).toBeNull()
    expect(within(dialog).getByText(/其中 1 条是在专注里记下的/)).toBeTruthy()
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    const target = { kind: 'project', id: PROJECT.id }
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_a', target }, { id: 'ent_c', target }])
    expect(screen.getByText('已把 2 条想法归到「方案验证」')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('entries.reassign').slice(2)).toEqual([
      { id: 'ent_a', target: { kind: 'inbox' } },
      { id: 'ent_c', target: { kind: 'session', id: 'wss_x' } },
    ])
  })

  it('批量途中失败：已成功的不回滚，对话框留着剩下的，写明已归入几条', async () => {
    const bridge = bridgeWith(A, B)
    let calls = 0
    bridge.handle('entries.reassign', () => {
      calls += 1
      return calls === 2 ? fail('daybook/entry/target-invalid') : ok(A)
    })
    await mountMain(bridge, { name: 'inbox' })
    const [first, second] = rows() as [HTMLElement, HTMLElement]
    fireEvent.click(first)
    fireEvent.click(second, { metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: '给所选的 2 条指定归属' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '指定归属 · 2 条想法' })
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('已归入 1 条，另外 1 条没有保存')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '重新选择' }))
    // 重新选择后保存成功：气泡写总数，撤销还原两条（前一次已改好的 A 也在内）。
    fireEvent.click(within(dialog).getByRole('button', { name: '重新选择' }))
    await settle()
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(screen.getByText('已把 2 条想法归到「方案验证」')).toBeTruthy()
    const before = bridge.callsTo('entries.reassign').length
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('entries.reassign').slice(before)).toEqual([
      { id: 'ent_a', target: { kind: 'inbox' } },
      { id: 'ent_b', target: { kind: 'inbox' } },
    ])
  })

  it('⇧⌘M 给这一行指定归属，行上的单条指定用「指定归属」为标题', async () => {
    await mountMain(bridgeWith(A, B), { name: 'inbox' })
    const [first] = rows() as [HTMLElement]
    first.focus()
    fireEvent.keyDown(first, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true })
    await settle()
    expect(screen.getByRole('dialog', { name: '指定归属' })).toBeTruthy()
  })
})

describe('删除', () => {
  it('批量删除：汇总引用数、一次确认，默认焦点「取消」，确认后逐条删', async () => {
    const bridge = bridgeWith(A, B).handle('entries.references', ({ id }) => ok(id === 'ent_a' ? { conversations: 0, reviews: 1 } : { conversations: 0, reviews: 0 }))
    await mountMain(bridge, { name: 'inbox' })
    const [first, second] = rows() as [HTMLElement, HTMLElement]
    fireEvent.click(first)
    fireEvent.click(second, { metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: '删除所选的 2 条' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '删除这 2 条想法？' })
    expect(dialog.textContent).toContain('其中 1 条被 1 份复盘引用')
    expect(dialog.textContent).toContain('删除后不能撤销。')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(bridge.callsTo('entries.remove')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 2 条想法' }))
    await settle()
    expect(bridge.callsTo('entries.remove')).toEqual([{ id: 'ent_a' }, { id: 'ent_b' }])
  })

  it('Backspace 删除这一行；这一行在多条选区里时删除整个选区', async () => {
    const bridge = bridgeWith(A, B, C)
    await mountMain(bridge, { name: 'inbox' })
    const [first, second, third] = rows() as [HTMLElement, HTMLElement, HTMLElement]
    fireEvent.click(first)
    fireEvent.click(third, { metaKey: true })
    second.focus()
    fireEvent.keyDown(second, { key: 'Backspace' })
    await settle()
    expect(screen.getByRole('alertdialog', { name: '删除这条想法？' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await settle()
    first.focus()
    fireEvent.keyDown(first, { key: 'Backspace' })
    await settle()
    expect(screen.getByRole('alertdialog', { name: '删除这 2 条想法？' })).toBeTruthy()
  })
})

describe('拖到侧栏的项目上', () => {
  function transfer(): DataTransfer {
    const store = new Map<string, string>()
    const types: string[] = []
    return {
      types,
      effectAllowed: 'uninitialized',
      dropEffect: 'none',
      setData(type: string, value: string) {
        store.set(type, value)
        types.push(type)
      },
      getData: (type: string) => store.get(type) ?? '',
      setDragImage: () => undefined,
    } as unknown as DataTransfer
  }

  it('从元信息行拖到项目行：项目行亮起，松手归到这个项目，气泡带撤销', async () => {
    const bridge = bridgeWith(A, B)
    await mountMain(bridge, { name: 'inbox' })
    const data = transfer()
    const [first] = rows() as [HTMLElement]
    fireEvent.dragStart(first.querySelector('.db-inbox-meta')!, { dataTransfer: data })
    const row = document.querySelector<HTMLElement>('.db-tree-row[data-row="prj_a"]')!
    fireEvent.dragOver(row, { dataTransfer: data })
    expect(row.hasAttribute('data-drop-target')).toBe(true)
    await act(async () => {
      fireEvent.drop(row, { dataTransfer: data })
    })
    await settle()
    expect(row.hasAttribute('data-drop-target')).toBe(false)
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_a', target: { kind: 'project', id: PROJECT.id } }])
    expect(screen.getByText('已归到「方案验证」')).toBeTruthy()
  })

  it('不是记录的拖动不接收', async () => {
    await mountMain(bridgeWith(A), { name: 'inbox' })
    const row = document.querySelector<HTMLElement>('.db-tree-row[data-row="prj_a"]')!
    fireEvent.dragOver(row, { dataTransfer: { types: ['text/plain'] } })
    expect(row.hasAttribute('data-drop-target')).toBe(false)
  })
})

describe('记一条与空状态', () => {
  it('空状态：说明加主按钮「记一条」，打开的对话框归属默认收件箱，可以改', async () => {
    await mountMain(mainBridge(), { name: 'inbox' })
    expect(screen.getByText('收件箱是空的')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '记一条' }).at(-1)!)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    expect(within(dialog).getByRole('combobox', { name: '将保存到：收件箱' })).toBeTruthy()
  })

  it('选择器里 ⌘↩ 只选定当前项，不保存；再按一次才保存', async () => {
    const bridge = bridgeWith(A).handle('entries.create', () => ok(A))
    await mountMain(bridge, { name: 'inbox' })
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    replaceEditorText(within(dialog).getByRole('textbox', { name: '记一条' }), '想法')
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: '记一条' }), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    const search = screen.getByRole('combobox', { name: '搜索任务或项目' })
    // 列表里收件箱只出现一次，钉在最后。
    const options = screen.getAllByRole('option').map(option => option.textContent)
    expect(options).toEqual(['方案验证项目', '收件箱稍后再归类'])
    fireEvent.keyDown(search, { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.create')).toEqual([])
    expect(within(dialog).getByRole('combobox', { name: '将保存到：方案验证' })).toBeTruthy()
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: '记一条' }), { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.create')).toHaveLength(1)
  })

  it('加载失败：写明原因，「重试」重新读', async () => {
    let healthy = false
    const bridge = mainBridge().handle('entries.inbox', () => (healthy ? ok([entryView(A)]) : fail('daybook/db/unavailable')))
    await mountMain(bridge, { name: 'inbox' })
    expect(screen.getByRole('alert').textContent).toContain('加载失败')
    healthy = true
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    expect(screen.getByText('买猫粮')).toBeTruthy()
  })
})

describe('来源任务已删除的对话（审查 #39）', () => {
  it('没有项目的任务删除后，从它发起的对话列在收件箱里，点开进对话记录页；没有这类对话时不显示这一节', async () => {
    const summary = conversationSummary({ projectId: null, scopeLabel: '任务「已删除的任务」' })
    const { controller } = await mountMain(bridgeWith(A).handle('conversations.orphaned', () => ok([summary])), { name: 'inbox' })
    const section = screen.getByRole('region', { name: '来源任务已删除的对话' })
    fireEvent.click(within(section).getAllByRole('button', { name: /任务「已删除的任务」/ })[0]!)
    await settle()
    expect(controller.state.page).toEqual({ name: 'conversation', id: summary.id })
    cleanup()
    disposeControllers()
    await mountMain(bridgeWith(A).handle('conversations.orphaned', () => ok([])), { name: 'inbox' })
    expect(screen.queryByRole('region', { name: '来源任务已删除的对话' })).toBeNull()
  })
})

describe('在「今天」里只记下的想法（V0.1.9）', () => {
  it('行里写来处，链接不进 Tab 顺序；键盘从行菜单「看这段」走；别的想法不查', async () => {
    const bridge = bridgeWith(A, B)
      .handle('talk.index', () => ok({ objectIds: [A.id], days: [] }))
      .handle('talk.origin', () => ok({ talkId: 'tlk_1', date: '2026-11-11', at: Date.UTC(2026, 10, 11, 2), text: '记个想法', n: 1 }))
    await mountMain(bridge, { name: 'inbox' })
    await settle()
    const [first, second] = rows()
    const link = within(first!).getByRole('button', { name: '看这段' })
    expect(link.getAttribute('tabindex')).toBe('-1')
    expect(first!.textContent).toContain('商量的')
    expect(within(second!).queryByRole('button', { name: '看这段' })).toBeNull()
    expect(bridge.callsTo('talk.origin')).toEqual([{ objectId: A.id }])
    fireEvent.contextMenu(first!)
    expect(screen.getByRole('menuitem', { name: '看这段' })).toBeTruthy()
  })
})
