// @vitest-environment jsdom
// 记录列表、改归属与「记一条」对话框（R-03、T-04、N-01、N-08）：归属选项和保存结果一致、键盘焦点不丢、
// 记录多时不为每一行开计时器。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { createApi } from '../../../src/app/renderer/api.ts'
import { MainController } from '../../../src/app/renderer/main/controller.ts'
import {
  at, disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, session, settle, targetOption, task, taskDetail,
  trapUnhandled, TZ, type FakeBridge,
} from './helpers.tsx'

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
  vi.useRealTimers()
  checkUnhandled()
})

const TASK = task({ id: 'tsk_t', title: '实现最小对照' })
const OTHER = task({ id: 'tsk_o', title: '整理结果' })
const S1 = session({ id: 'wss_1', taskId: TASK.id })
const S2 = session({ id: 'wss_2', taskId: TASK.id, startedAt: at('2026-11-11', '13:00'), endedAt: at('2026-11-11', '14:00') })

/** 收件箱页上的一条记录，改归属时候选目标是 TASK 和 OTHER。 */
function inboxBridge(view = entryView(entry({ id: 'ent_1', body: '会上的想法', taskId: TASK.id, sessionId: S1.id }), { taskTitle: TASK.title })): FakeBridge {
  const options = [
    { ...targetOption('task', TASK.title), target: { kind: 'task' as const, id: TASK.id } },
    { ...targetOption('task', OTHER.title), target: { kind: 'task' as const, id: OTHER.id } },
  ]
  return mainBridge()
    .handle('entries.inbox', () => ok([view]))
    .handle('capture.targets', ({ query }) => ok(options.filter(option => option.title.includes(query))))
    .handle('tasks.detail', ({ id }) => ok(taskDetail(id === TASK.id ? TASK : OTHER, { sessions: id === TASK.id ? [S1, S2] : [] })))
    .handle('entries.reassign', () => ok(view.entry))
    .handle('entries.update', ({ body }) => ok({ ...view.entry, body }))
}

async function openReassign(bridge: FakeBridge, query: string): Promise<HTMLElement> {
  await mountMain(bridge, { name: 'inbox' })
  fireEvent.click(screen.getByRole('button', { name: '指定归属' }))
  await settle()
  const dialog = screen.getByRole('dialog', { name: '指定归属' })
  fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: query } })
  await settle()
  fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
  await settle()
  return dialog
}

describe('改归属对话框里选中的就是保存的结果（R-03）', () => {
  it('还是原来的任务：预选原来的会话，不提供做不到的「不关联会话」；保存时带上这个会话', async () => {
    const bridge = inboxBridge()
    const dialog = await openReassign(bridge, '实现')
    expect(within(dialog).queryByRole('radio', { name: '不关联会话' })).toBeNull()
    expect(within(dialog).getByText(/还是原来的任务/)).toBeTruthy()
    const radios = within(dialog).getAllByRole<HTMLInputElement>('radio')
    expect(radios.map(radio => radio.checked)).toEqual([true, false])
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_1', target: { kind: 'session', id: S1.id } }])
  })

  it('换到别的任务：默认「不关联会话」（原会话的关联一定解除）', async () => {
    const bridge = inboxBridge()
    const dialog = await openReassign(bridge, '整理')
    expect(within(dialog).getByRole<HTMLInputElement>('radio', { name: '不关联会话' }).checked).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.reassign')).toEqual([{ id: 'ent_1', target: { kind: 'task', id: OTHER.id } }])
  })

  it('选定目标后焦点留在对话框里（会话选项上），Esc 仍能关闭对话框', async () => {
    const dialog = await openReassign(inboxBridge(), '整理')
    expect(document.activeElement).toBe(within(dialog).getByRole('radio', { name: '不关联会话' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('键盘焦点不落到 body 上（N-08）', () => {
  it('「记一条」里改归属：选定或 Esc 关掉选择器后焦点回到输入区，⌘↩ 照样保存', async () => {
    const bridge = mainBridge()
      .handle('capture.targets', () => ok([targetOption('project', '周会纪要')]))
      .handle('entries.create', () => ok(entry()))
    await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'N', code: 'KeyN', metaKey: true, shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: '记一条' })
    const text = within(dialog).getByRole('textbox', { name: '记一条' })
    fireEvent.click(within(dialog).getByRole('button', { name: '改归属' }))
    await settle()
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Escape' })
    expect(document.activeElement).toBe(text)
    fireEvent.click(within(dialog).getByRole('button', { name: '改归属' }))
    await settle()
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' })
    await settle()
    expect(document.activeElement).toBe(text)
    expect(dialog.textContent).toContain('保存到：周会纪要')
    fireEvent.change(text, { target: { value: '会上的结论' } })
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('entries.create')).toHaveLength(1)
    expect(bridge.callsTo('entries.create')[0]).toMatchObject({ body: '会上的结论', target: { kind: 'project' } })
  })

  it('记录的编辑框保存或取消后，焦点回到「编辑」按钮', async () => {
    await mountMain(inboxBridge(), { name: 'inbox' })
    const item = document.querySelector<HTMLElement>('.db-entry')!
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.keyDown(within(item).getByRole('textbox'), { key: 'Escape' })
    expect(document.activeElement).toBe(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(item).getByRole('textbox'), { target: { value: '改过的想法' } })
    fireEvent.click(within(item).getByRole('button', { name: '保存' }))
    await settle()
    expect(document.activeElement).toBe(within(item).getByRole('button', { name: '编辑' }))
  })
})

describe('记录列表的显示与空闲开销', () => {
  it('不显示「已编辑」：改归属也会更新 updated_at，正文没改过的记录不能被标成编辑过', async () => {
    const moved = entryView(entry({ id: 'ent_moved', body: 'AI 保存的认识', sourceKind: 'ai_conversation', sourceRef: 'cnv_1', updatedAt: at('2026-11-11', '11:00') }))
    await mountMain(mainBridge().handle('entries.inbox', () => ok([moved])), { name: 'inbox' })
    expect(screen.getByText('AI 保存的认识')).toBeTruthy()
    expect(screen.queryByText('已编辑')).toBeNull()
  })

  it('记录很多时不为每一行开计时器：「今天」由总控统一核对（N-01）', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    const many = Array.from({ length: 40 }, (_, index) => entryView(entry({ id: `ent_${index}`, body: `第 ${index} 条` })))
    await mountMain(mainBridge().handle('entries.inbox', () => ok(many)), { name: 'inbox' })
    expect(document.querySelectorAll('.db-entry')).toHaveLength(40)
    // 总控一个、周视图（启动时的页面）的当前时间线一个；和记录条数无关。
    expect(spy.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('跨过午夜后一分钟内换成新的一天', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let now = at('2026-11-11', '23:59')
    const controller = new MainController(createApi(mainBridge()), { locale: 'zh', tz: TZ, now: () => now, systemDark: () => false, systemLocale: () => 'zh' })
    await act(async () => {
      await controller.start()
    })
    expect(controller.state.today).toBe('2026-11-11')
    now = at('2026-11-12', '00:00')
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(controller.state.today).toBe('2026-11-12')
    controller.setTimeZone('America/New_York')
    expect(controller.state.today).toBe('2026-11-11')
    controller.dispose()
  })
})
