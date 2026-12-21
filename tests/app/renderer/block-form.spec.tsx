// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { BlockCheck, BlockDraft } from '../../../src/shared/types.ts'
import { checkBlock } from '../../../src/shared/time-rules.ts'
import {
  endWithinDay, fieldsFromInitial, initialFromBlock, nextWholeHour, selectionDraft, toDraft, type BlockFormInitial,
} from '../../../src/app/renderer/main/block-form-model.ts'
import type { MainController } from '../../../src/app/renderer/main/controller.ts'
import { changedFields } from '../../../src/app/renderer/main/block-editor.ts'
import {
  at, block, calendarBlock, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, settle, task, taskItem, trapUnhandled, TZ,
  type FakeBridge,
} from './helpers.tsx'
import { timeValue, typeTime } from './week-helpers.ts'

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

async function openForm(
  bridge: FakeBridge, initial: Partial<BlockFormInitial> = {}, taskTitle: string | null = TODO.title,
): Promise<{ dialog: HTMLElement; controller: MainController }> {
  const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
  act(() => {
    controller.openBlockForm({
      kind: 'task', taskId: TODO.id, title: '', date: '2026-11-11', startMin: 9 * 60, endMin: 10 * 60, note: '', ...initial,
    }, null, taskTitle)
  })
  await settle()
  return { dialog: screen.getByRole('dialog', { name: '安排时间' }), controller }
}

/** 等表单的防抖校验跑完。 */
async function checked(bridge: FakeBridge, count: number): Promise<void> {
  await waitFor(() => {
    expect(bridge.callsTo('blocks.check').length).toBeGreaterThanOrEqual(count)
  })
  await settle()
}

function primary(dialog: HTMLElement, name: string): HTMLElement {
  return within(dialog).getByRole('button', { name })
}

it('块详情是贴着块的浮层：没有遮罩，点外面或 Esc 关闭；编辑表单点遮罩不关、保留输入', async () => {
  const item = calendarBlock(block({ kind: 'task', taskId: TODO.id }))
  const bridge = formBridge(() => CLEAN)
    .handle('blocks.get', () => ok({ block: item, changes: [], sessions: [] }))
  const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
  act(() => {
    controller.openBlockDetail(item.block.id)
  })
  await settle()

  const detail = screen.getByRole('dialog', { name: '时间块' })
  expect(detail.getAttribute('aria-modal')).toBeNull()
  fireEvent.click(detail)
  expect(screen.getByRole('dialog', { name: '时间块' })).toBe(detail)
  fireEvent.mouseDown(document.body)
  expect(screen.queryByRole('dialog', { name: '时间块' })).toBeNull()

  act(() => {
    controller.openBlockDetail(item.block.id)
  })
  await settle()
  fireEvent.keyDown(screen.getByRole('dialog', { name: '时间块' }), { key: 'Escape' })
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
  /** 日常块的校验要有标题才发：填上标题，等带这个标题的校验到达。 */
  async function routineChecked(bridge: FakeBridge, dialog: HTMLElement): Promise<void> {
    fireEvent.change(within(dialog).getByRole('textbox', { name: /标题/ }), { target: { value: '午休' } })
    await waitFor(() => {
      expect(bridge.callsTo('blocks.check').at(-1)?.draft.title).toBe('午休')
    })
  }

  it('V0.1.5：已有的任务块切成日常时预选默认的「生活」；明确选过「无项目」就保留', async () => {
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, projectId: null, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('projects.routineDefault', () => ok({ projectId: 'prj_life' }))
      .handle('blocks.get', () => ok({ block: existing, changes: [], sessions: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '日常' }))
    await routineChecked(bridge, dialog)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft.projectId).toBe('prj_life')
  })

  it('V0.1.5：新建的任务块切成日常同样预选默认项目；先选了「无项目」再切来切去，不再套默认', async () => {
    const bridge = formBridge(() => CLEAN)
      .handle('projects.routineDefault', () => ok({ projectId: 'prj_life' }))
    const { dialog } = await openForm(bridge)
    fireEvent.click(within(dialog).getByRole('button', { name: '日常' }))
    await routineChecked(bridge, dialog)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft.projectId).toBe('prj_life')
    fireEvent.click(within(dialog).getByRole('combobox', { name: '项目' }))
    fireEvent.click(await screen.findByRole('option', { name: /无项目/ }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '任务' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '日常' }))
    fireEvent.change(within(dialog).getByRole('textbox', { name: /标题/ }), { target: { value: '午休2' } })
    await waitFor(() => {
      expect(bridge.callsTo('blocks.check').at(-1)?.draft.title).toBe('午休2')
    })
    expect(bridge.callsTo('blocks.check').at(-1)?.draft.projectId).toBeNull()
  })

  it('提交前调 blocks.check：草稿按当前时区解释，时区只读显示', async () => {
    const bridge = formBridge(() => CLEAN)
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    expect(bridge.callsTo('blocks.check')[0]).toEqual({
      draft: { kind: 'task', taskId: TODO.id, title: '', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00'), note: '' },
    })
    expect(within(dialog).getByText(TZ)).toBeTruthy()
    expect(within(dialog).getByText('跟随系统')).toBeTruthy()
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([{ draft: bridge.callsTo('blocks.check')[0]!.draft, acceptOverlap: false }])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('错误阻止保存：跨过午夜提示拆成两段；结束和开始相同由时间字段拦下；结束填 00:00 是到当天结束，可以保存', async () => {
    const bridge = formBridge(realCheck)
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    typeTime(dialog, '开始', '23:00')
    typeTime(dialog, '结束', '01:00')
    await checked(bridge, 2)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '01:00') })
    expect(within(dialog).getByText('时间块不能跨过午夜')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '拆成两段' })).toBeTruthy()
    // 通用的「请拆成两段」不重复显示。
    expect(within(dialog).queryByText('时间块不能跨过午夜，请拆成两段')).toBeNull()
    expect(primary(dialog, '新建').getAttribute('aria-disabled')).toBe('true')
    typeTime(dialog, '结束', '23:00')
    expect(within(dialog).getByText('结束和开始是同一个时刻')).toBeTruthy()
    expect(primary(dialog, '新建').getAttribute('aria-disabled')).toBe('true')
    // 结束填 24:00（存 00:00）是到当天结束，不算跨午夜，可以保存（D32）。
    typeTime(dialog, '结束', '24:00')
    await checked(bridge, 3)
    expect(within(dialog).queryByText('时间块不能跨过午夜')).toBeNull()
    expect(primary(dialog, '新建').getAttribute('aria-disabled')).toBeNull()
    expect(bridge.callsTo('blocks.create')).toEqual([])
  })

  it('开始键入 24:00 点「新建」：对话框不关、不新建，焦点回到开始字段', async () => {
    const bridge = formBridge(() => CLEAN)
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    const start = within(dialog).getByRole<HTMLInputElement>('combobox', { name: /^开始 / })
    fireEvent.change(start, { target: { value: '24:00' } })
    fireEvent.blur(start)
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([])
    expect(screen.getByRole('dialog', { name: '安排时间' })).toBeTruthy()
    expect(document.activeElement).toBe(start)
  })

  it('点「拆成两段」后表单变成两行（第一段到 24:00、第二段次日 00:00 起），保存按两次创建', async () => {
    const bridge = formBridge(realCheck)
    const { dialog } = await openForm(bridge, { startMin: 22 * 60 + 30, endMin: 30 })
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('button', { name: '拆成两段' }))
    await checked(bridge, 2)
    expect(timeValue(dialog, '开始')).toBe('22:30')
    expect(timeValue(dialog, '结束')).toBe('24:00')
    expect(timeValue(dialog, '第二段开始')).toBe('00:00')
    expect(timeValue(dialog, '第二段结束')).toBe('00:30')
    expect(within(dialog).getByText('保存时按两个时间块分别保存')).toBeTruthy()
    expect(within(dialog).queryByText('长度')).toBeNull()
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    const created = bridge.callsTo('blocks.create')
    expect(created).toHaveLength(2)
    expect(created[0]?.draft).toMatchObject({ startAt: at('2026-11-11', '22:30'), endAt: at('2026-11-12', '00:00') })
    expect(created[1]?.draft).toMatchObject({ startAt: at('2026-11-12', '00:00'), endAt: at('2026-11-12', '00:30') })
    expect(screen.getByText(/已安排两段/)).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '安排时间' })).toBeNull()
  })

  it('拆成两段保存时第二次写入失败：第一段已经存下，不回滚，表单关掉并出错气泡', async () => {
    let calls = 0
    const bridge = formBridge(realCheck).handle('blocks.create', ({ draft }) => {
      calls += 1
      return calls === 1 ? ok(block({ ...draft, id: 'blk_first' })) : fail('daybook/db/unavailable')
    })
    const { dialog } = await openForm(bridge, { startMin: 22 * 60 + 30, endMin: 30 })
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('button', { name: '拆成两段' }))
    await checked(bridge, 2)
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(2)
    expect(bridge.callsTo('blocks.remove')).toEqual([])
    expect(screen.queryByRole('dialog', { name: '安排时间' })).toBeNull()
    expect(screen.getByText(/第一段（.*）已保存，第二段没能保存/)).toBeTruthy()
  })

  it('新建成功的气泡带「撤销」，撤销移除新建的块；两段时一起撤', async () => {
    let id = 0
    const bridge = formBridge(realCheck)
      .handle('blocks.create', ({ draft }) => {
        id += 1
        return ok(block({ ...draft, id: `blk_${id}` }))
      })
      .handle('blocks.remove', () => ok({}))
    const { dialog } = await openForm(bridge, { startMin: 22 * 60 + 30, endMin: 30 })
    await checked(bridge, 1)
    fireEvent.click(within(dialog).getByRole('button', { name: '拆成两段' }))
    await checked(bridge, 2)
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await settle()
    expect(bridge.callsTo('blocks.remove')).toEqual([{ id: 'blk_1' }, { id: 'blk_2' }])
  })

  it('预填的任务不在待办列表里、又没有标题时，选项写可读的说明，不显示内部 ID', async () => {
    const bridge = formBridge(() => CLEAN)
    const { dialog } = await openForm(bridge, { taskId: 'tsk_gone' }, null)
    expect(within(dialog).getByRole('combobox', { name: '任务' }).textContent).toContain('（不在待办列表里的任务）')
    expect(within(dialog).queryByText('tsk_gone')).toBeNull()
  })

  it('打开时焦点落在第一个还空着的必填项：没选任务在「任务」，日常标题空在「标题」，否则在开始时间', async () => {
    const bridge = formBridge(() => CLEAN)
    let { dialog } = await openForm(bridge, { taskId: null })
    expect(document.activeElement).toBe(within(dialog).getByRole('combobox', { name: '任务' }))
    cleanup()
    disposeControllers()
    ;({ dialog } = await openForm(formBridge(() => CLEAN), { kind: 'routine', taskId: null }))
    expect(document.activeElement).toBe(within(dialog).getByRole('textbox', { name: '标题' }))
    cleanup()
    disposeControllers()
    ;({ dialog } = await openForm(formBridge(() => CLEAN)))
    expect(document.activeElement).toBe(within(dialog).getByRole('combobox', { name: /^开始 / }))
  })

  it('没选任务点「新建」：写「请选择任务」，焦点放过去，不新建', async () => {
    const bridge = formBridge(() => ({ errors: [{ code: 'task-required' }], warnings: [], overlaps: [] }))
    const { dialog } = await openForm(bridge, { taskId: null })
    await checked(bridge, 1)
    expect(within(dialog).queryByText('请选择任务')).toBeNull()
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(within(dialog).getByText('请选择任务')).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('combobox', { name: '任务' }))
    expect(bridge.callsTo('blocks.create')).toEqual([])
  })

  it('与既有块重叠：列出重叠的块，只有明确选「仍然新建」才保存', async () => {
    const meeting = calendarBlock(block({ id: 'blk_meet', kind: 'routine', title: '周会', startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') }))
    const bridge = formBridge(() => ({ errors: [], warnings: [{ code: 'overlap', detail: 'blk_meet' }], overlaps: [meeting] }))
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    expect(within(dialog).getByText('和已有安排重叠：')).toBeTruthy()
    expect(dialog.textContent).toContain('「周会 09:30–10:30」')
    expect(within(dialog).queryByRole('button', { name: '新建' })).toBeNull()
    fireEvent.click(primary(dialog, '仍然新建'))
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(true)
  })

  it('日常标题框里有重叠时回车只把焦点交给「仍然新建」，再按一次才保存', async () => {
    const meeting = calendarBlock(block({ id: 'blk_meet', kind: 'routine', title: '周会', startAt: at('2026-11-11', '09:30'), endAt: at('2026-11-11', '10:30') }))
    const bridge = formBridge(() => ({ errors: [], warnings: [{ code: 'overlap', detail: 'blk_meet' }], overlaps: [meeting] }))
    const { dialog } = await openForm(bridge, { kind: 'routine', taskId: null, title: '评审' })
    await checked(bridge, 1)
    const title = within(dialog).getByRole('textbox', { name: '标题' })
    fireEvent.keyDown(title, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('blocks.create')).toEqual([])
    expect(document.activeElement).toBe(primary(dialog, '仍然新建'))
    expect(within(dialog).getByText(/再按一次回车/)).toBeTruthy()
    fireEvent.keyDown(title, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('blocks.create')).toHaveLength(1)
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(true)
  })

  it('超过任务截止日期只提醒，可以保存', async () => {
    const bridge = formBridge(() => ({ errors: [], warnings: [{ code: 'after-due-date', detail: '2026-11-10' }], overlaps: [] }))
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    expect(within(dialog).getByText('安排晚于任务的截止日期（2026-11-10），仍可保存')).toBeTruthy()
    const save = primary(dialog, '新建')
    expect(save.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(save)
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.acceptOverlap).toBe(false)
  })

  it('保存时主进程发现新的重叠：重新校验并列出，不静默覆盖', async () => {
    let created = 0
    const meeting = calendarBlock(block({ id: 'blk_late', kind: 'routine', title: '临时会议' }))
    let overlapping = false
    const bridge = formBridge(() => (overlapping ? { errors: [], warnings: [{ code: 'overlap' }], overlaps: [meeting] } : CLEAN))
      .handle('blocks.create', () => {
        created += 1
        overlapping = true
        return fail('daybook/block/overlap')
      })
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    fireEvent.click(primary(dialog, '新建'))
    await checked(bridge, 2)
    expect(created).toBe(1)
    expect(within(dialog).getByRole('button', { name: '仍然新建' })).toBeTruthy()
    expect(within(dialog).getByText(/临时会议/)).toBeTruthy()
  })

  it('校验请求失败：一行红字说明，保存时再查一次；保存失败：写原因，改字段后清掉', async () => {
    let failing = true
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.check', ({ draft }) => (failing ? fail('daybook/db/unavailable') : ok(realCheck(draft))))
      .handle('blocks.create', () => fail('daybook/db/unavailable'))
    const { dialog } = await openForm(bridge)
    await waitFor(() => {
      expect(within(dialog).getByText(/没能检查和已有安排的重叠/)).toBeTruthy()
    })
    failing = false
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(within(dialog).getByText(/没能保存：/)).toBeTruthy()
    fireEvent.change(within(dialog).getByRole('textbox', { name: '备注' }), { target: { value: '改了' } })
    expect(within(dialog).queryByText(/没能保存：/)).toBeNull()
  })

  it('日常块要标题（点保存才提示）；切换类型后草稿不带任务', async () => {
    const bridge = formBridge(draft => (draft.title === '' && draft.kind === 'routine' ? { errors: [{ code: 'title-required' }], warnings: [], overlaps: [] } : CLEAN))
    const { dialog } = await openForm(bridge)
    await checked(bridge, 1)
    expect(within(dialog).getByRole('button', { name: '任务', pressed: true })).toBeTruthy()
    expect(within(dialog).getByText('为已有任务安排一段计划时间。')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '日常' }))
    expect(within(dialog).getByText('记下吃饭、锻炼、发呆这类日常时间。')).toBeTruthy()
    await checked(bridge, 2)
    expect(within(dialog).queryByText('请填写标题')).toBeNull()
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(within(dialog).getByText('请填写标题')).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('textbox', { name: '标题' }))
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '周会' } })
    await checked(bridge, 3)
    expect(bridge.callsTo('blocks.check').at(-1)?.draft).toMatchObject({ kind: 'routine', taskId: null, title: '周会' })
  })

  it('长度快捷键按开始时间算结束；和当前起止相等的那一枚按下', async () => {
    const bridge = formBridge(() => CLEAN)
    const { dialog } = await openForm(bridge)
    const chip = (name: string) => within(dialog).getByRole('button', { name })
    expect(chip('1 小时').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(chip('30 分'))
    expect(timeValue(dialog, '结束')).toBe('09:30')
    expect(chip('30 分').getAttribute('aria-pressed')).toBe('true')
    expect(chip('1 小时').getAttribute('aria-pressed')).toBe('false')
  })

  it.each([
    ['2026-11-01T06:00:27Z', '2026-11-01T06:30:42Z', '01:00'],
    ['2026-11-01T04:30:00Z', '2026-11-01T06:30:00Z', '00:30'],
  ])('夏令时重复小时内的时间块只改备注时保留原起止（%s 至 %s）', async (start, end, shownStart) => {
    const startAt = Date.parse(start)
    const endAt = Date.parse(end)
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt, endAt }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [], sessions: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...draft, id: 'blk_old' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-01' }, { tz: 'America/New_York' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    expect(timeValue(dialog, '开始')).toBe(shownStart)
    expect(timeValue(dialog, '结束')).toBe('01:30')
    fireEvent.change(within(dialog).getByRole('textbox', { name: '备注' }), { target: { value: '改了备注' } })
    await checked(bridge, 1)
    fireEvent.click(primary(dialog, '保存'))
    await settle()
    // 只写改过的备注，起止不重算、不回写，原值和秒数都留在块上
    expect(bridge.callsTo('blocks.update')).toEqual([{ id: 'blk_old', acceptOverlap: false, draft: { note: '改了备注' } }])
  })

  it('编辑表单开着时块被别处改了时间：只改标题时保存只带标题，不把打开时的旧时间写回去', async () => {
    const existing = calendarBlock(block({
      id: 'blk_gym', kind: 'routine', title: '健身', startAt: at('2026-11-11', '18:00'), endAt: at('2026-11-11', '19:00'), note: '',
    }))
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [], sessions: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...existing.block, ...draft })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_gym')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: '标题' }), { target: { value: '健身房' } })
    await checked(bridge, 1)
    fireEvent.click(primary(dialog, '保存'))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([{ id: 'blk_gym', acceptOverlap: false, draft: { title: '健身房' } }])
  })

  it('changedFields：只列出改过的字段，起止成对，换类型时任务、项目、标题一起带', () => {
    const base: BlockDraft = { kind: 'task', taskId: 'tsk_a', title: '', startAt: 1, endAt: 2, note: '' }
    expect(changedFields(base, { ...base })).toEqual({})
    expect(changedFields(base, { ...base, endAt: 3 })).toEqual({ startAt: 1, endAt: 3 })
    expect(changedFields(base, { ...base, note: 'n' })).toEqual({ note: 'n' })
    expect(changedFields(base, { ...base, taskId: 'tsk_b' })).toEqual({ taskId: 'tsk_b' })
    expect(changedFields(base, { kind: 'routine', taskId: null, projectId: null, title: '健身', startAt: 1, endAt: 2, note: '' }))
      .toEqual({ kind: 'routine', taskId: null, projectId: null, title: '健身' })
    const routine: BlockDraft = { kind: 'routine', taskId: null, projectId: 'prj_a', title: '健身', startAt: 1, endAt: 2, note: '' }
    expect(changedFields(routine, { ...routine, projectId: null })).toEqual({ projectId: null })
  })

  it('夏令时跳过输入的开始时刻时，表单显示换算后的时段并按它保存', async () => {
    const bridge = formBridge(() => CLEAN)
    const { controller } = await mountMain(bridge, { name: 'week', date: '2027-03-14' }, { tz: 'America/New_York' })
    act(() => {
      controller.openBlockForm({ kind: 'task', taskId: TODO.id, title: '', date: '2027-03-14', startMin: 60, endMin: 240, note: '' })
    })
    const dialog = screen.getByRole('dialog', { name: '安排时间' })
    typeTime(dialog, '开始', '02:30')
    await checked(bridge, 1)
    expect(within(dialog).getByText('当地时间调整，换算后的时段为 03:30–04:00。')).toBeTruthy()
    fireEvent.click(primary(dialog, '新建'))
    await settle()
    expect(bridge.callsTo('blocks.create')[0]?.draft).toMatchObject({
      startAt: Date.parse('2027-03-14T07:30:00Z'), endAt: Date.parse('2027-03-14T08:00:00Z'),
    })
  })

  it('编辑已有块：校验时忽略它自己，保存走 blocks.update，气泡没有「撤销」', async () => {
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [], sessions: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...draft, id: 'blk_old' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    typeTime(dialog, '开始', '09:30')
    typeTime(dialog, '结束', '11:00')
    await checked(bridge, 1)
    expect(bridge.callsTo('blocks.check').at(-1)?.ignoreBlockId).toBe('blk_old')
    fireEvent.click(primary(dialog, '保存'))
    await settle()
    expect(bridge.callsTo('blocks.update')[0]).toMatchObject({ id: 'blk_old', acceptOverlap: false, draft: { startAt: at('2026-11-11', '09:30') } })
    expect(screen.getByText(/已改为/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('编辑时什么都没改就点「保存」：直接关表单，不调 blocks.update，没有提示', async () => {
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: existing, changes: [], sessions: [] }))
      .handle('blocks.update', ({ draft }) => ok(block({ ...draft, id: 'blk_old' })))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await settle()
    fireEvent.click(primary(screen.getByRole('dialog', { name: '编辑时间块' }), '保存'))
    await settle()
    expect(bridge.callsTo('blocks.update')).toEqual([])
    expect(screen.queryByRole('dialog', { name: '编辑时间块' })).toBeNull()
    expect(document.querySelector('.db-toast')).toBeNull()
  })

  it('编辑有变更记录的块：表单里不显示变更记录（数据照常保留，界面不列）', async () => {
    const existing = calendarBlock(block({ id: 'blk_old', taskId: TODO.id, startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:00') }), { taskTitle: TODO.title })
    const changes = [{
      id: 1, blockId: 'blk_old', oldStart: at('2026-11-10', '09:00'), oldEnd: at('2026-11-10', '10:00'),
      newStart: at('2026-11-11', '09:00'), newEnd: at('2026-11-11', '10:00'), changedAt: at('2026-11-10', '20:00'), source: 'user' as const, proposalId: null,
    }]
    const bridge = formBridge(() => CLEAN).handle('blocks.get', () => ok({ block: existing, changes, sessions: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_old')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '编辑时间块' })
    expect(within(dialog).queryByText(/改过/)).toBeNull()
    expect(within(dialog).queryByText('变更记录')).toBeNull()
    expect(within(dialog).queryByText('11-10 09:00–10:00 → 11-11 09:00–10:00')).toBeNull()
  })
})

describe('块详情浮层（V0.1.2 spec 5.1）', () => {
  it('显示项目、标题、时段加时区、标记、备注、来源；操作有开始专注、打开任务、编辑、移除', async () => {
    const item = calendarBlock(
      block({ id: 'blk_d', taskId: TODO.id, source: 'ai', note: '带上样例', startAt: at('2026-11-11', '09:00'), endAt: at('2026-11-11', '10:30') }),
      { taskTitle: TODO.title, projectName: '评测项目', projectColor: 1, overdue: true },
    )
    const changes = [
      { id: 2, blockId: 'blk_d', oldStart: at('2026-11-10', '09:00'), oldEnd: at('2026-11-10', '10:00'), newStart: item.block.startAt, newEnd: item.block.endAt, changedAt: at('2026-11-10', '20:00'), source: 'ai' as const, proposalId: null },
    ]
    const bridge = formBridge(() => CLEAN).handle('blocks.get', () => ok({ block: item, changes, sessions: [] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_d')
    })
    await settle()
    const detail = screen.getByRole('dialog', { name: '时间块' })
    expect(within(detail).getByText('评测项目')).toBeTruthy()
    expect(within(detail).getByText('明确评价标准')).toBeTruthy()
    expect(within(detail).getByText(/11-11 周三 · 09:00–10:30 · 1 小时 30 分/)).toBeTruthy()
    expect(within(detail).getByText(`时区：${TZ}`)).toBeTruthy()
    expect(within(detail).getByText('AI')).toBeTruthy()
    expect(within(detail).getByText('已过期')).toBeTruthy()
    expect(within(detail).getByText('带上样例')).toBeTruthy()
    expect(within(detail).getByText('来源：已确认的 AI 建议')).toBeTruthy()
    // 有变更记录的块：浮层不列变更记录（数据仍在，只是界面不显示）
    expect(within(detail).queryByText('变更记录')).toBeNull()
    expect(within(detail).queryByRole('list', { name: '变更记录' })).toBeNull()
    expect(detail.querySelector('.db-change-list')).toBeNull()
    expect(within(detail).getByRole('button', { name: '开始专注' })).toBeTruthy()
    expect(within(detail).getByRole('button', { name: '打开任务' })).toBeTruthy()
    expect(within(detail).getByRole('button', { name: '编辑' })).toBeTruthy()
    expect(within(detail).getByRole('button', { name: '移除时间块…' })).toBeTruthy()
  })

  it('移除：确认框默认焦点在「取消」，确认后 blocks.remove 并提示；也可以「改为编辑」', async () => {
    const item = calendarBlock(block({ id: 'blk_r', taskId: TODO.id }), { taskTitle: TODO.title })
    const bridge = formBridge(() => CLEAN)
      .handle('blocks.get', () => ok({ block: item, changes: [], sessions: [] }))
      .handle('blocks.remove', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_r')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '移除时间块…' }))
    await settle()
    const confirm = screen.getByRole('alertdialog', { name: '移除这个时间块？' })
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: '取消' }))
    expect(confirm.querySelector('.db-impact')?.textContent).toContain('日历上的这段计划')
    fireEvent.click(within(confirm).getByRole('button', { name: '改为编辑' }))
    await settle()
    expect(bridge.callsTo('blocks.remove')).toEqual([])
    expect(screen.getByRole('dialog', { name: '编辑时间块' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog', { name: '编辑时间块' }), { key: 'Escape' })
    act(() => {
      controller.openBlockDetail('blk_r')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '移除时间块…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '移除这个时间块？' })).getByRole('button', { name: '移除时间块' }))
    await settle()
    expect(bridge.callsTo('blocks.remove')).toEqual([{ id: 'blk_r' }])
    expect(screen.getByText(/^已移除时间块 /)).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '时间块' })).toBeNull()
  })
})

describe('表单与草稿的换算（7.4、D32）', () => {
  it('结束填 00:00 表示到当天结束（次日 0:00）', () => {
    const draft = toDraft({ kind: 'routine', taskId: '', title: '晚上', date: '2026-11-11', start: '23:00', end: '00:00', note: '' }, TZ)
    expect(draft).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00'), title: '晚上', taskId: null })
  })

  it('时间块起止都填 00:00 时保存为整天（D32）', () => {
    const draft = toDraft({ kind: 'routine', taskId: '', title: '全天', date: '2026-11-11', start: '00:00', end: '00:00', note: '' }, TZ)
    expect(draft).toMatchObject({ startAt: at('2026-11-11', '00:00'), endAt: at('2026-11-12', '00:00') })
    expect(realCheck(draft!).errors).toEqual([])
  })

  it('结束早于开始按次日算（跨夜的安排），由校验提示拆成两段；结束等于开始仍是结束必须晚于开始', () => {
    const night = toDraft({ kind: 'routine', taskId: '', title: '夜里', date: '2026-11-11', start: '23:00', end: '01:00', note: '' }, TZ)
    expect(night).toMatchObject({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '01:00') })
    expect(realCheck(night!).errors).toEqual([{ code: 'crosses-midnight' }])
    const same = toDraft({ kind: 'routine', taskId: '', title: '同一刻', date: '2026-11-11', start: '09:00', end: '09:00', note: '' }, TZ)
    expect(realCheck(same!).errors).toEqual([{ code: 'invalid-range' }])
  })

  it('9999-12-31 的次日超出日期范围：按不完整处理，不在渲染时抛异常', () => {
    const fields = { kind: 'routine' as const, taskId: '', title: '年底', date: '9999-12-31', note: '' }
    expect(toDraft({ ...fields, start: '23:00', end: '00:00' }, TZ)).toBeNull()
    expect(toDraft({ ...fields, start: '23:00', end: '01:00' }, TZ)).toBeNull()
    expect(toDraft({ ...fields, start: '09:00', end: '10:00' }, TZ)).toMatchObject({ endAt: at('9999-12-31', '10:00') })
  })

  it('夏令时空档里开始的选区保持墙上时长，结束落在空档之后也一样', () => {
    const NY = 'America/New_York'
    const fields = { kind: 'routine' as const, taskId: '', title: '空档', date: '2027-03-14', note: '' }
    const hours = (draft: { startAt: number; endAt: number } | null) => draft === null ? null : (draft.endAt - draft.startAt) / 3_600_000
    expect(hours(selectionDraft({ ...fields, start: '02:00', end: '04:00' }, NY))).toBe(2)
    expect(hours(selectionDraft({ ...fields, start: '02:30', end: '04:00' }, NY))).toBe(1.5)
    expect(hours(selectionDraft({ ...fields, start: '02:30', end: '03:30' }, NY))).toBe(1)
    expect(hours(selectionDraft({ ...fields, start: '02:30', end: '03:45' }, NY))).toBe(1.25)
    // 开始不在空档时和 toDraft 一致
    expect(selectionDraft({ ...fields, start: '09:00', end: '10:00' }, NY)).toEqual(toDraft({ ...fields, start: '09:00', end: '10:00' }, NY))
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
