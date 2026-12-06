// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { BlockCheck, BlockDraft } from '../../../src/shared/types.ts'
import { checkBlock } from '../../../src/shared/time-rules.ts'
import { endWithinDay, fieldsFromInitial, initialFromBlock, nextWholeHour, toDraft } from '../../../src/app/renderer/main/block-form-model.ts'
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

/** blocks.check 用和主进程同一份规则（shared/time-rules.ts）：表单里的提示要和真实的校验结果一致，不能靠假的回答。 */
function realCheck(draft: BlockDraft): BlockCheck {
  const result = checkBlock({
    kind: draft.kind,
    taskId: draft.taskId,
    title: draft.title,
    startAt: draft.startAt,
    endAt: draft.endAt,
    tz: TZ,
    task: draft.taskId === null ? null : { exists: true, archived: false, done: false, dueDate: null },
    existing: [],
  })
  return { errors: result.errors, warnings: result.warnings, overlaps: [] }
}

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

it('点遮罩关闭时间块详情，编辑表单保留输入', async () => {
  const item = calendarBlock(block({ kind: 'task', taskId: TODO.id }))
  const bridge = formBridge(() => CLEAN)
    .handle('blocks.get', () => ok({ block: item, changes: [] }))
  const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
  act(() => {
    controller.openBlockDetail(item.block.id)
  })
  await settle()

  const detail = screen.getByRole('dialog', { name: '时间块' })
  fireEvent.click(within(detail).getByRole('heading', { name: '时间块' }))
  expect(screen.getByRole('dialog', { name: '时间块' })).toBe(detail)
  fireEvent.click(detail.parentElement!)
  expect(screen.queryByRole('dialog', { name: '时间块' })).toBeNull()

  act(() => {
    controller.openBlockDetail(item.block.id)
  })
  await settle()
  fireEvent.click(within(screen.getByRole('dialog', { name: '时间块' })).getByRole('button', { name: '编辑' }))
  const editor = screen.getByRole('dialog', { name: '编辑时间块' })
  const note = within(editor).getByRole<HTMLTextAreaElement>('textbox', { name: '备注' })
  fireEvent.change(note, { target: { value: '保留草稿' } })
  fireEvent.click(editor.parentElement!)
  expect(note.value).toBe('保留草稿')
  fireEvent.keyDown(note, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '编辑时间块' })).toBeNull()
})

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

  it('错误阻止保存：跨过午夜（23:00 到 01:00）提示拆成两段；结束等于开始提示结束必须晚于开始', async () => {
    const bridge = formBridge(realCheck)
    const dialog = await openForm(bridge)
    await checked(bridge, 1)
    fireEvent.change(within(dialog).getByLabelText('开始'), { target: { value: '23:00' } })
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '01:00' } })
    await checked(bridge, 2)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '01:00') })
    expect(within(dialog).getByText('时间块不能跨过午夜，请拆成两段')).toBeTruthy()
    expect(within(dialog).queryByText('结束时间必须晚于开始时间')).toBeNull()
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '23:00' } })
    await checked(bridge, 3)
    expect(within(dialog).getByText('结束时间必须晚于开始时间')).toBeTruthy()
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    // 结束填 00:00 是到当天结束，不算跨午夜，可以保存（D32）。
    fireEvent.change(within(dialog).getByLabelText('结束'), { target: { value: '00:00' } })
    await checked(bridge, 4)
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(false)
    expect(bridge.callsTo('blocks.create')).toEqual([])
  })

  it('预填的任务不在待办列表里、又没有标题时，选项写可读的说明，不显示内部 ID', async () => {
    const bridge = formBridge(() => CLEAN)
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockForm({ kind: 'task', taskId: 'tsk_gone', title: '', date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60, note: '' })
    })
    await settle()
    const select = within(screen.getByRole('dialog', { name: '新建时间块' })).getByRole<HTMLSelectElement>('combobox', { name: '任务' })
    expect(select.value).toBe('tsk_gone')
    expect(select.selectedOptions[0]?.textContent).toBe('（不在待办列表里的任务）')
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
    expect(within(dialog).getByRole('radio', { name: '任务安排' })).toBeTruthy()
    expect(within(dialog).getByText('为已有任务安排一段计划时间。')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('radio', { name: '忙碌占用' }))
    expect(within(dialog).getByText('为会议、外出等事项预留一段时间。')).toBeTruthy()
    await checked(bridge, 2)
    expect(within(dialog).getByText('请填写标题')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: '周会' } })
    await checked(bridge, 3)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft).toMatchObject({ kind: 'busy', taskId: null, title: '周会' })
  })

  it.each([
    ['2026-11-01T06:00:27Z', '2026-11-01T06:30:42Z', '01:00'],
    ['2026-11-01T04:30:00Z', '2026-11-01T06:30:00Z', '00:30'],
  ])('夏令时重复小时内的时间块只改备注时保留原起止（%s 至 %s）', async (start, end, shownStart) => {
    const startAt = Date.parse(start)
    const endAt = Date.parse(end)
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt, endAt }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...draft, id: 'blk_old' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-01' }, { tz: 'America/New_York' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    expect(within(dialog).getByLabelText('开始')).toHaveProperty('value', shownStart)
    expect(within(dialog).getByLabelText('结束')).toHaveProperty('value', '01:30')
    fireEvent.change(within(dialog).getByLabelText('备注'), { target: { value: '改了备注' } })
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([
      { id: 'blk_old', acceptOverlap: false, draft: { kind: 'task', taskId: TODO.id, title: '', startAt, endAt, note: '改了备注' } },
    ])
  })

  it('夏令时跳过输入的开始时刻时，表单显示换算后的时段并按它保存', async () => {
    const bridge = formBridge(() => CLEAN)
    const { controller } = await mountMain(bridge, { name: 'week', date: '2027-03-14' }, { tz: 'America/New_York' })
    act(() => {
      controller.openBlockForm({ kind: 'task', taskId: TODO.id, title: '', date: '2027-03-14', startMin: 60, endMin: 240, note: '' })
    })
    const dialog = screen.getByRole('dialog', { name: '新建时间块' })
    fireEvent.change(within(dialog).getByLabelText('开始'), { target: { value: '02:30' } })
    await checked(bridge, 1)
    expect(within(dialog).getByRole('note').textContent).toBe('当地时间调整，换算后的时段为 03:30–04:00。')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({
      startAt: Date.parse('2027-03-14T07:30:00Z'), endAt: Date.parse('2027-03-14T08:00:00Z'),
    })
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

  it('时间块起止都填 00:00 时保存为整天（D32）', () => {
    const draft = toDraft({ kind: 'busy', taskId: '', title: '全天', date: '2026-11-11', start: '00:00', end: '00:00', note: '' }, TZ)
    expect(draft).toMatchObject({ startAt: at('2026-11-11', '00:00'), endAt: at('2026-11-12', '00:00') })
    expect(realCheck(draft!).errors).toEqual([])
  })

  it('结束早于开始按次日算（跨夜的安排），由校验提示拆成两段；结束等于开始仍是结束必须晚于开始', () => {
    const night = toDraft({ kind: 'busy', taskId: '', title: '夜里', date: '2026-11-11', start: '23:00', end: '01:00', note: '' }, TZ)
    expect(night).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '01:00') })
    expect(realCheck(night!).errors).toEqual([{ code: 'crosses-midnight' }])
    const same = toDraft({ kind: 'busy', taskId: '', title: '同一刻', date: '2026-11-11', start: '09:00', end: '09:00', note: '' }, TZ)
    expect(realCheck(same!).errors).toEqual([{ code: 'invalid-range' }])
  })

  it('9999-12-31 的次日超出日期范围：按不完整处理，不在渲染时抛异常', () => {
    const fields = { kind: 'busy' as const, taskId: '', title: '年底', date: '9999-12-31', note: '' }
    expect(toDraft({ ...fields, start: '23:00', end: '00:00' }, TZ)).toBeNull()
    expect(toDraft({ ...fields, start: '23:00', end: '01:00' }, TZ)).toBeNull()
    expect(toDraft({ ...fields, start: '09:00', end: '10:00' }, TZ)).toMatchObject({ endAt: at('9999-12-31', '10:00') })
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
    // 原样换回草稿就是原来的块：校验报「跨过午夜」，和表单顶部的拆分提示一致（7.4）。
    expect(toDraft(fieldsFromInitial(initial), 'America/New_York')).toMatchObject({ startAt: moved.block.startAt, endAt: moved.block.endAt })
  })
})

describe('新建时间块的预填要能直接保存（C28）', () => {
  /** 按「安排时间」的走法预填，再用和主进程同一份规则校验：表单一打开就不能报错。 */
  function prefill(now: number, tz: string, minutes: number): { date: string; start: string; end: string; errors: string[] | null } {
    const next = nextWholeHour(now, tz)
    const fields = fieldsFromInitial({
      kind: 'task', taskId: TODO.id, title: '', date: next.date, startMin: next.startMin,
      endMin: endWithinDay(next.date, next.startMin, minutes, tz), note: '',
    })
    const draft = toDraft(fields, tz)
    const errors = draft === null
      ? null
      : checkBlock({
        kind: 'task', taskId: TODO.id, title: '', startAt: draft.startAt, endAt: draft.endAt, tz,
        task: { exists: true, archived: false, done: false, dueDate: null }, existing: [],
      }).errors.map(issue => issue.code)
    return { date: fields.date, start: fields.start, end: fields.end, errors }
  }

  it('预计投入一天以上、23 点之后：预填第二天整天，结束按次日 00:00', () => {
    for (const minutes of [1440, 3000]) {
      expect(prefill(at('2026-11-11', '23:30'), TZ, minutes)).toEqual({ date: '2026-11-12', start: '00:00', end: '00:00', errors: [] })
    }
  })

  it('不是从 00:00 开始时，超出当天的预计投入照旧写到当天结束', () => {
    expect(prefill(at('2026-11-11', '15:30'), TZ, 1440)).toEqual({ date: '2026-11-11', start: '16:00', end: '00:00', errors: [] })
  })

  it('下一个整点落在夏令时的空档里：取切换后实际的时刻（纽约 02:00、哈瓦那的午夜）', () => {
    const newYork = 'America/New_York'
    expect(prefill(at('2026-03-08', '01:30', newYork), newYork, 60)).toEqual({ date: '2026-03-08', start: '03:00', end: '04:00', errors: [] })
    const havana = 'America/Havana'
    expect(prefill(at('2026-03-07', '23:30', havana), havana, 60)).toEqual({ date: '2026-03-08', start: '01:00', end: '02:00', errors: [] })
    expect(prefill(at('2026-03-07', '23:30', havana), havana, 3000)).toEqual({ date: '2026-03-08', start: '01:00', end: '00:00', errors: [] })
  })

  it('午夜前切夏令时的日子没有最后一小时：结束写到当天实际的最后一刻，不被推到第二天（努克 03-28 的 23:00 跳到 03-29 的 00:00）', () => {
    const nuuk = 'America/Nuuk'
    expect(prefill(at('2026-03-27', '23:30', nuuk), nuuk, 1440)).toEqual({ date: '2026-03-28', start: '00:00', end: '23:00', errors: [] })
    expect(prefill(at('2026-03-28', '21:30', nuuk), nuuk, 90)).toEqual({ date: '2026-03-28', start: '22:00', end: '23:00', errors: [] })
    expect(prefill(at('2026-03-28', '22:30', nuuk), nuuk, 60)).toEqual({ date: '2026-03-29', start: '00:00', end: '01:00', errors: [] })
  })

  it('夏令时结束那天走第二遍时：不预填第一遍已经过去的整点（查塔姆 03:45 退回 02:45）', () => {
    const chatham = 'Pacific/Chatham'
    // UTC 14:05 是第二遍的 02:50；03:00 在表单里只能表示第一遍的那个，已经过去了
    const secondPass = Date.UTC(2026, 3, 4, 14, 5)
    expect(prefill(secondPass, chatham, 60)).toEqual({ date: '2026-04-05', start: '04:00', end: '05:00', errors: [] })
    // 第一遍的 02:50：03:00 还没到，照常
    expect(prefill(secondPass - 3_600_000, chatham, 60)).toMatchObject({ date: '2026-04-05', start: '03:00', errors: [] })
  })
})
