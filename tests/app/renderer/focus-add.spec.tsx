// @vitest-environment jsdom
// 专注页「专注记录」节标题的「补记专注」：对话框里选补记到哪里（不指定 / 常用事项 / 任务），再填起止（表单和任务详情里的是同一个）。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, session, settle, task, taskItem, trapUnhandled, type FakeBridge,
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
  checkUnhandled()
})

const ITEM = { id: 'fci_read', title: '读论文' }
const WRITING = task({ id: 'tsk_writing', title: '写方案初稿', status: 'doing' })
const REVIEW = task({ id: 'tsk_review', title: '整理评审意见', status: 'todo' })
const FINISHED = task({ id: 'tsk_finished', title: '写周报', status: 'done' })
const ADDED = session({ id: 'wss_added', taskId: null, pauseCount: 0, startedAt: at('2026-11-11', '09:30'), endedAt: at('2026-11-11', '10:00') })

function focusBridge(): FakeBridge {
  return mainBridge()
    .handle('focus.listItems', () => ok([ITEM]))
    .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
    .handle('focus.history', () => ok({ items: [], next: null }))
    .handle('tasks.list', () => ok([WRITING, REVIEW, FINISHED].map(value => taskItem(value))))
    .handle('sessions.add', () => ok(ADDED))
}

async function openDialog(bridge: FakeBridge): Promise<HTMLElement> {
  await mountMain(bridge, { name: 'focus' })
  fireEvent.click(screen.getByRole('button', { name: '补记专注' }))
  await settle()
  return screen.getByRole('dialog', { name: '补记专注' })
}

async function submit(dialog: HTMLElement): Promise<void> {
  fireEvent.click(within(dialog).getByRole('button', { name: '补记' }))
  await settle()
}

const RANGE = { startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:00') }

describe('专注页：补记专注', () => {
  it('默认「不指定」：补记成独立专注，调用里没有任务也没有常用事项，对话框关闭', async () => {
    const bridge = focusBridge()
    const dialog = await openDialog(bridge)
    expect(within(dialog).getByRole('radio', { name: '不指定' }).getAttribute('aria-checked')).toBe('true')
    expect(within(dialog).queryByRole('listbox')).toBeNull()
    await submit(dialog)
    expect(bridge.callsTo('sessions.add')).toEqual([RANGE])
    expect(screen.queryByRole('dialog', { name: '补记专注' })).toBeNull()
    expect(document.body.textContent).toContain('已补记 11-11 09:30–10:00')
  })

  it('选常用事项：带 focusItemId；没选具体一项时先提示，不调用接口', async () => {
    const bridge = focusBridge()
    const dialog = await openDialog(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '常用事项' }))
    await submit(dialog)
    expect(within(dialog).getByRole('alert').textContent).toBe('先选一个常用事项或任务')
    expect(bridge.callsTo('sessions.add')).toEqual([])
    fireEvent.click(within(dialog).getByRole('option', { name: '读论文' }))
    await submit(dialog)
    expect(bridge.callsTo('sessions.add')).toEqual([{ focusItemId: ITEM.id, ...RANGE }])
    expect(screen.queryByRole('dialog', { name: '补记专注' })).toBeNull()
  })

  it('选任务：键入筛选，完成的任务排在后面；带 taskId', async () => {
    const bridge = focusBridge()
    const dialog = await openDialog(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '任务' }))
    await settle()
    expect(within(dialog).getAllByRole('option').map(option => option.textContent)).toEqual(['写方案初稿', '整理评审意见', '写周报'])
    fireEvent.change(within(dialog).getByRole('textbox', { name: '输入任务名筛选' }), { target: { value: '评审' } })
    expect(within(dialog).getAllByRole('option').map(option => option.textContent)).toEqual(['整理评审意见'])
    fireEvent.click(within(dialog).getByRole('option', { name: '整理评审意见' }))
    await submit(dialog)
    expect(bridge.callsTo('sessions.add')).toEqual([{ taskId: REVIEW.id, ...RANGE }])
  })

  it('选任务：点一行把任务名填进筛选框并保持选中，再点取消并清空筛选；补记仍带 taskId', async () => {
    const bridge = focusBridge()
    const dialog = await openDialog(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '任务' }))
    await settle()
    const filter = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '输入任务名筛选' })
    fireEvent.click(within(dialog).getByRole('option', { name: '整理评审意见' }))
    expect(filter.value).toBe('整理评审意见')
    const options = within(dialog).getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual(['整理评审意见'])
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    await submit(dialog)
    expect(bridge.callsTo('sessions.add')).toEqual([{ taskId: REVIEW.id, ...RANGE }])
  })

  it('选任务后再点同一行：取消选择、筛选框清空、恢复全表', async () => {
    const bridge = focusBridge()
    const dialog = await openDialog(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '任务' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('option', { name: '整理评审意见' }))
    fireEvent.click(within(dialog).getByRole('option', { name: '整理评审意见' }))
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: '输入任务名筛选' }).value).toBe('')
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(options.every(option => option.getAttribute('aria-selected') === 'false')).toBe(true)
  })

  it('换回「不指定」会清掉选过的目标；起止不合理时不调用接口，接口报错时留在对话框里', async () => {
    const bridge = focusBridge().handle('sessions.add', () => fail('daybook/task/archived'))
    const dialog = await openDialog(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '常用事项' }))
    fireEvent.click(within(dialog).getByRole('option', { name: '读论文' }))
    fireEvent.click(within(dialog).getByRole('radio', { name: '不指定' }))
    const end = within(dialog).getByRole('combobox', { name: /^结束 / })
    fireEvent.change(end, { target: { value: '09:00' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    await submit(dialog)
    expect(within(dialog).getByRole('alert').textContent).toBe('结束要晚于开始')
    expect(bridge.callsTo('sessions.add')).toEqual([])
    fireEvent.change(end, { target: { value: '10:00' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    await submit(dialog)
    expect(bridge.callsTo('sessions.add')).toEqual([RANGE])
    expect(within(dialog).getByRole('alert')).toBeTruthy()
    expect(screen.getByRole('dialog', { name: '补记专注' })).toBe(dialog)
  })
})
