// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { BlockCheck, BlockDraft } from '../../../src/shared/types.ts'
import { toDraft, fieldsFromInitial, initialFromBlock } from '../../../src/app/renderer/main/block-form-model.ts'
import {
  at, block, calendarBlock, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, settle, task, taskItem, trapUnhandled, TZ,
  type FakeBridge,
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

const TODO = task({ id: 'tsk_a', title: '明确评价标准', dueDate: '2026-11-12' })
const CLEAN: BlockCheck = { errors: [], warnings: [], overlaps: [] }

function formBridge(check: (draft: BlockDraft) => BlockCheck): FakeBridge {
  return mainBridge()
    .handle('tasks.list', () => ok([taskItem(TODO)]))
    .handle('blocks.check', ({ draft }) => ok(check(draft)))
    .handle('blocks.create', ({ draft }) => ok(block({ ...draft, id: 'blk_new' })))
}

async function openForm(bridge: FakeBridge): Promise<HTMLElement> {
  const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
  act(() => {
    controller.openBlockForm({ kind: 'task', taskId: TODO.id, title: '', date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60, note: '' }, null, TODO.title)
  })
  await settle()
  return screen.getByRole('dialog', { name: '新建时间块' })
}

/** 等表单的防抖校验跑完。 */
async function checked(bridge: FakeBridge, count: number): Promise<void> {
  await waitFor(() => {
    expect(bridge.callsTo('blocks.check').length).toBeGreaterThanOrEqual(count)
  })
  await settle()
}

describe('时间块表单（C-03、design-spec 9.5）', () => {
  it('提交前调 blocks.check：草稿按当前时区解释，时区只读显示', async () => {
    const bridge = formBridge(() => CLEAN)
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    expect(bridge.callsTo('blocks.check')[0]).toEqual({
      draft: { kind: 'task', taskId: TODO.id, title: '', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00'), note: '' },
    })
    expect(within(dialog).getByText(TZ).tagName).toBe('OUTPUT')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([{ draft: bridge.callsTo('blocks.check')[0]!.draft, acceptOverlap: false }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('错误阻止保存：结束不晚于开始、跨本地午夜（提示拆成两段）', async () => {
    const bridge = formBridge(draft => (draft.endAt <= draft.startAt
      ? { errors: [{ code: 'invalid-range' }], warnings: [], overlaps: [] }
      : { errors: [{ code: 'crosses-midnight' }], warnings: [], overlaps: [] }))
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '08:00' } })
    await checked(bridge, 2)
    expect(within(dialog).getByText('结束时间必须晚于开始时间')).toBeTruthy()
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '09:30' } })
    await checked(bridge, 3)
    expect(within(dialog).getByText('时间块不能跨过午夜，请拆成两段')).toBeTruthy()
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    expect(bridge.callsTo('blocks.create')).toEqual([])
  })

  it('与既有块重叠：列出重叠的块，只有明确选「仍然保存」才保存', async () => {
    const meeting = calendarBlock(block({ id: 'blk_meet', kind: 'busy', title: '周会', startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') }))
    const bridge = formBridge(() => ({ errors: [], warnings: [{ code: 'overlap', detail: 'blk_meet' }], overlaps: [meeting] }))
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    expect(within(dialog).getByText('与已有安排重叠：')).toBeTruthy()
    expect(within(dialog).getByText('09:30–10:30 周会 · 忙碌')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '保存' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '仍然保存' }))
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(true)
  })

  it('超过任务截止日期只提醒，可以保存', async () => {
    const bridge = formBridge(() => ({ errors: [], warnings: [{ code: 'after-due-date', detail: '2026-11-10' }], overlaps: [] }))
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    expect(within(dialog).getByText('安排晚于任务的截止日期（2026-11-10），仍可保存')).toBeTruthy()
    const save = within(dialog).getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(false)
  })

  it('保存时主进程发现新的重叠：重新校验并列出，不静默覆盖', async () => {
    let created = 0
    const meeting = calendarBlock(block({ id: 'blk_late', kind: 'busy', title: '临时会议' }))
    let overlapping = false
    const bridge = formBridge(() => (overlapping ? { errors: [], warnings: [{ code: 'overlap' }], overlaps: [meeting] } : CLEAN))
      .handle('blocks.create', () => {
        created += 1
        overlapping = true
        return fail('daybook/block/overlap')
      })
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await checked(bridge, 2)
    expect(created).toBe(1)
    expect(within(dialog).getByRole('button', { name: '仍然保存' })).toBeTruthy()
    expect(within(dialog).getByText(/临时会议/)).toBeTruthy()
  })

  it('忙碌块要标题；切换类型后草稿不带任务', async () => {
    const bridge = formBridge(draft => (draft.title === '' && draft.kind === 'busy' ? { errors: [{ code: 'title-required' }], warnings: [], overlaps: [] } : CLEAN))
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('radio', { name: '忙碌' }))
    await checked(bridge, 2)
    expect(within(dialog).getByText('请填写标题')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: '周会' } })
    await checked(bridge, 3)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft).toMatchObject({ kind: 'busy', taskId: null, title: '周会' })
  })

  it('编辑已有块：校验时忽略它自己，保存走 blocks.update', async () => {
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...draft, id: 'blk_old' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    fireEvent.change(within(dialog).getByLabelText('开始'), { target: { value: '09:30' } })
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '11:00' } })
    await checked(bridge, 1)
    expect(bridge.callsTo('blocks.check').at(-1)?.ignoreBlockId).toBe('blk_old')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('blocks.update')[0]).toMatchObject({ id: 'blk_old', acceptOverlap: false, draft: { startAt: at('2026-11-11', '09:30') } })
  })
})

describe('表单与草稿的换算（7.4、D32）', () => {
  it('结束填 00:00 表示到当天结束（次日 0:00）', () => {
    const draft = toDraft({ kind: 'busy', taskId: '', title: '晚上', date: '2026-11-11', start: '23:00', end: '00:00', note: '' }, TZ)
    expect(draft).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00'), title: '晚上', taskId: null })
  })

  it('日期或时刻不完整时没有草稿', () => {
    expect(toDraft({ kind: 'task', taskId: 'tsk_a', title: '', date: '', start: '09:00', end: '10:00', note: '' }, TZ)).toBeNull()
    expect(toDraft({ kind: 'task', taskId: 'tsk_a', title: '', date: '2026-11-11', start: '9', end: '10:00', note: '' }, TZ)).toBeNull()
  })

  it('已有块换成表单：到次日 0:00 结束的显示 00:00；换时区后跨午夜的块终点时刻早于起点', () => {
    const late = calendarBlock(block({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00') }))
    expect(fieldsFromInitial(initialFromBlock(late, TZ))).toMatchObject({ date: '2026-11-11', start: '23:00', end: '00:00' })
    const moved = calendarBlock(block({ startAt: at('2026-11-11', '12:30'), endAt: at('2026-11-11', '13:30') }))
    const initial = initialFromBlock(moved, 'America/New_York')
    expect(initial).toMatchObject({ date: '2026-11-10', startMin: 23 * 60 + 30, endMin: 30 })
  })
})
