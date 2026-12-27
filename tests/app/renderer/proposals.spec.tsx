// @vitest-environment jsdom
// 待确认页（需求 P-03、5.9、4.7，design-spec 10.6、10.9）：每条的字段、理由、来源与校验标记；来源无效要先去掉、
// 无范围来源要先选归属、目标已变化要编辑、重叠要决定是否仍然创建；单条确认依赖新任务时先列出那个任务的全部字段；
// 批量确认先列清单，最后汇总「已创建 N 条，M 条未创建」，有没创建的就不说全部完成；拒绝、拒绝一个对话的全部建议；
// 已处理的链接到创建的对象；来自 dsh 会话的新建议在主窗口可见时出一条非打断的提示。dsh 没有运行时照样能确认（AT-36）。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ConfirmItem, ConfirmOutcome, ProposalFields, ProposalResultItem, ProposalView } from '../../../src/shared/types.ts'
import {
  at, block, calendarBlock, disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, project, settle, task, taskItem,
  trapUnhandled, TZ, type FakeBridge,
} from './helpers.tsx'
import { taskDetail } from './fixtures.ts'
import {
  blockProposal, ENTRY_1, entryProposal, fid, PROJECT_ID, TASK_ID, taskProposal, view,
} from './ai-fixtures.ts'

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

const TASK = task({ id: TASK_ID, title: '实现最小对照', projectId: PROJECT_ID })
const CREATED_TASK = fid('tsk', 50)

interface ProposalBridge {
  bridge: FakeBridge
  confirms: ConfirmItem[][]
  /** 改一条待确认建议在下一次列出时的样子（主进程按当前数据现算的标记、重叠、编辑后的草案）。 */
  update: (id: string, change: (value: ProposalView) => ProposalView) => void
  /** 主进程又收到一条新的待确认建议（下一次列出时出现）。 */
  add: (value: ProposalView) => void
}

/**
 * 待确认页的假主进程：列表从 pending 里读；确认时按 decide 给每一项的结果，成功的从待确认里拿掉（主进程每条一个事务）。
 * 编辑时按 edited 算出改后的样子（默认只换草案）。默认状态是 dsh 没有运行（mainBridge 的 app.status）：
 * 确认是本地写入，不需要 Host（AT-36）。
 */
function proposalsBridge(
  initial: ProposalView[],
  decide: (item: ConfirmItem, update: ProposalBridge['update']) => ConfirmOutcome
    = item => ({ id: item.id, ok: true, result: [{ type: 'task', id: CREATED_TASK }], alreadyDone: false }),
  processed: ProposalView[] = [],
  edited: (value: ProposalView, data: ProposalFields) => ProposalView
    = (value, data) => ({ ...value, proposal: { ...value.proposal, data } }),
): ProposalBridge {
  let pending = [...initial]
  const confirms: ConfirmItem[][] = []
  const update = (id: string, change: (value: ProposalView) => ProposalView): void => {
    pending = pending.map(value => (value.proposal.id === id ? change(value) : value))
  }
  const add = (value: ProposalView): void => {
    pending = [...pending, value]
  }
  const bridge = mainBridge()
    .handle('proposals.list', ({ tab }) => ok(tab === 'pending' ? pending : processed))
    .handle('tasks.list', () => ok([taskItem(TASK, { projectName: '方案验证' })]))
    .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
    .handle('proposals.confirm', ({ items }) => {
      confirms.push(items)
      const outcomes = items.map(item => decide(item, update))
      const done = new Set(outcomes.filter(outcome => outcome.ok).map(outcome => outcome.id))
      pending = pending.filter(value => !done.has(value.proposal.id))
      return ok(outcomes)
    })
    .handle('proposals.reject', ({ ids }) => {
      pending = pending.filter(value => !ids.includes(value.proposal.id))
      return ok({})
    })
    .handle('proposals.edit', ({ id, data }) => {
      update(id, value => edited(value, data))
      const value = pending.find(item => item.proposal.id === id)
      return value === undefined ? fail('daybook/not-found') : ok(value)
    })
  return { bridge, confirms, update, add }
}

function card(name: string): HTMLElement {
  return screen.getByRole('listitem', { name })
}

function disabled(element: HTMLElement): boolean {
  return element instanceof HTMLButtonElement && element.disabled
}

function checked(element: HTMLElement): boolean {
  return element instanceof HTMLInputElement && element.checked
}

/** 选择型按钮：点开浮层，点其中一项（V0.1.2 起 select 换成了 SelectButton）。 */
function choose(name: string, option: string): void {
  fireEvent.click(screen.getByRole('combobox', { name }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

/** 时间字段：键入后回车生效。 */
function setTime(name: '开始' | '结束', value: string): void {
  const input = screen.getByRole('combobox', { name: new RegExp(`^${name} `) })
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

/** 开始、结束字段当前显示的时刻。 */
function timeValue(name: '开始' | '结束'): string {
  const input = screen.getByRole<HTMLInputElement>('combobox', { name: new RegExp(`^${name} `) })
  return input.value
}

describe('待确认的建议（P-03、5.9）', () => {
  it('每条显示类型、草案字段、理由、来源和来源校验', async () => {
    const value = view(taskProposal('跑 30 分钟对照'))
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    expect(screen.getByRole('heading', { name: '待确认' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '待确认' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByText(/确认在本机完成/)).toBeNull()
    const item = card('新任务：跑 30 分钟对照')
    expect(within(item).getByText('只跑 30 分钟')).toBeTruthy()
    expect(within(item).getByText('11-13 周五')).toBeTruthy()
    expect(within(item).getByText('30 分')).toBeTruthy()
    expect(within(item).getByText('无项目')).toBeTruthy()
    expect(within(item).getByText('理由：先做一个小验证')).toBeTruthy()
    // 来源（对话）在分组头里，卡片上只有来源编号。
    expect(screen.getByRole('button', { name: '来自对话：对话 · 11-11 09:00' })).toBeTruthy()
    expect(within(item).getByText('来源')).toBeTruthy()
    expect(within(item).getByRole('button', { name: '打开来源：想法 …000001' })).toBeTruthy()
    expect(bridge.callsTo('proposals.list')).toEqual([{ tab: 'pending' }])
  })

  it('来源无效（AT-16）：不能直接确认；去掉无效来源后可以，确认请求带上这个选择', async () => {
    const bad = fid('ent', 9)
    const value = view(taskProposal('跑 30 分钟对照', { sourceIds: [ENTRY_1, bad] }), { flags: ['invalid-sources'], invalidSourceIds: [bad] })
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('新任务：跑 30 分钟对照')
    expect(within(item).getByRole('button', { name: /（来源无效）/ })).toBeTruthy()
    expect(disabled(within(item).getByRole('button', { name: '确认' }))).toBe(true)
    expect(within(item).getByText('还不能确认：来源无效')).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: '去掉无效来源' }))
    expect(within(item).getByText('确认时会去掉 1 个无效来源。')).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id, removeInvalidSources: true }]])
    expect(screen.getByText('已创建：跑 30 分钟对照')).toBeTruthy()
    expect(screen.queryByRole('listitem', { name: '新任务：跑 30 分钟对照' })).toBeNull()
  })

  it('无范围来源：确认前必须选归属，确认请求带上选的归属', async () => {
    const value = view(entryProposal('先定标准再实现是对的'), { flags: ['no-scope'], taskTitle: '实现最小对照' })
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('保存想法：先定标准再实现是对的')
    expect(screen.getByText('来自 dsh 会话（未附加范围）：对话 · 11-11 09:00')).toBeTruthy()
    expect(disabled(within(item).getByRole('button', { name: '确认' }))).toBe(true)
    fireEvent.click(within(item).getByRole('button', { name: '用建议的归属：实现最小对照' }))
    expect(within(item).getByText('归属：实现最小对照')).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id, target: { kind: 'task', id: TASK_ID } }]])
  })

  it('无范围来源的任务建议要选项目；「无项目」也算明确选过', async () => {
    const value = view(taskProposal('跑 30 分钟对照'), { flags: ['no-scope'] })
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('新任务：跑 30 分钟对照')
    expect(disabled(within(item).getByRole('button', { name: '确认' }))).toBe(true)
    choose('项目', '方案验证')
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id, projectId: PROJECT_ID }]])
  })

  it('目标已变化：要编辑后才能确认；编辑只改草案，改选一个已有任务', async () => {
    const value = view(blockProposal(null, { dependsOn: fid('prp', 999) }), { flags: ['target-changed'] })
    const { bridge, confirms } = proposalsBridge([value])
    bridge.handle('proposals.edit', () => ok(value))
    await mountMain(bridge, { name: 'proposals' })
    const item = card('时间块：11-13 09:30–10:00 · （任务不存在）')
    expect(disabled(within(item).getByRole('button', { name: '确认' }))).toBe(true)
    expect(within(item).getByText(/依赖的新任务已被拒绝，请编辑后再确认/)).toBeTruthy()
    // 标记处理块里有「编辑」，卡片右侧还有编辑图标，两个都进编辑。
    fireEvent.click(within(item).getAllByRole('button', { name: '编辑' })[0] as HTMLElement)
    choose('任务', '实现最小对照')
    fireEvent.click(within(item).getByRole('button', { name: '保存修改' }))
    await settle()
    expect(bridge.callsTo('proposals.edit')).toEqual([{
      id: value.proposal.id,
      data: { kind: 'create_time_block', fields: { taskId: TASK_ID, startAt: at('2026-11-13', '09:30'), endAt: at('2026-11-13', '10:00'), tz: TZ, note: '' } },
    }])
    expect(confirms).toEqual([])
    expect(screen.getByText('已保存修改，并按当前数据重新校验')).toBeTruthy()
  })

  it('与已有安排重叠：列出重叠的块，选「仍然创建」后确认请求带上 acceptOverlap', async () => {
    const meeting = calendarBlock(block({ kind: 'routine', title: '周会', startAt: at('2026-11-13', '09:00'), endAt: at('2026-11-13', '10:00') }))
    const value = view(blockProposal(TASK_ID), { flags: ['needs-decision'], overlaps: [meeting], taskTitle: '实现最小对照' })
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('时间块：11-13 09:30–10:00 · 实现最小对照')
    expect(within(item).getByText('11-13 09:00–10:00 · 周会')).toBeTruthy()
    fireEvent.click(within(item).getByRole('checkbox', { name: '仍然创建' }))
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id, acceptOverlap: true }]])
  })

  it('晚于截止日的建议在卡片和确认清单都提醒，仍可确认', async () => {
    const value = { ...view(blockProposal(TASK_ID), { taskTitle: '实现最小对照' }), afterDueDate: '2026-11-12' }
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const warning = '安排晚于任务的截止日期（2026-11-12），仍可保存'
    const item = card('时间块：11-13 09:30–10:00 · 实现最小对照')
    expect(within(item).getByText(warning)).toBeTruthy()
    fireEvent.click(within(item).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（1）' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(warning)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（1）' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id }]])
  })

  it('单条确认依赖同一批的新任务：先列出「将同时创建任务」和它的全部字段，任务排在前面', async () => {
    const newTask = view(taskProposal('跑 30 分钟对照'))
    const dependent = view(blockProposal(null, { dependsOn: newTask.proposal.id }))
    const { bridge, confirms } = proposalsBridge([newTask, dependent])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('时间块：11-13 09:30–10:00 · 新任务「跑 30 分钟对照」')
    expect(within(item).getByText('依赖同一批里的新任务「跑 30 分钟对照」，确认时先创建它。')).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([])
    const dialog = screen.getByRole('dialog', { name: '确认这条建议' })
    expect(within(dialog).getByText('将同时创建任务「跑 30 分钟对照」')).toBeTruthy()
    const list = within(dialog).getByRole('list', { name: '将创建的内容' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    const first = rows[0]
    if (first === undefined) throw new Error('missing row')
    for (const text of ['跑 30 分钟对照', '只跑 30 分钟', '无项目', '11-13', '30 分钟']) expect(within(first).getAllByText(text).length).toBeGreaterThan(0)
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（2）' }))
    await settle()
    expect(confirms).toEqual([[{ id: newTask.proposal.id, onlyWithBlock: true }, { id: dependent.proposal.id }]])
    expect(screen.getByTestId('confirm-summary').textContent).toContain('已完成 2 项')
  })

  it('批量确认：先列出将创建什么和这次不会创建的；部分失败时汇总已创建和未创建，不说全部完成', async () => {
    const first = view(taskProposal('跑 30 分钟对照'))
    const overlapping = view(blockProposal(TASK_ID), { taskTitle: '实现最小对照' })
    const bad = view(entryProposal('先定标准再实现是对的'), { flags: ['invalid-sources'], invalidSourceIds: [ENTRY_1] })
    const { bridge, confirms } = proposalsBridge([first, overlapping, bad], (item) => {
      if (item.id === overlapping.proposal.id && item.acceptOverlap !== true) return { id: item.id, ok: false, error: { code: 'daybook/proposal/needs-decision' } }
      return { id: item.id, ok: true, result: [{ type: 'task', id: CREATED_TASK }], alreadyDone: false }
    })
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（3）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 2 项' })
    const list = within(dialog).getByRole('list', { name: '将创建的内容' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(dialog).getByText('这次跳过 1 项')).toBeTruthy()
    expect(within(dialog).getByText('来源无效')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（2）' }))
    await settle()
    expect(confirms).toEqual([[{ id: first.proposal.id }, { id: overlapping.proposal.id }]])
    const summary = screen.getByTestId('confirm-summary')
    expect(summary.getAttribute('role')).toBe('alert')
    expect(summary.textContent).toContain('已完成 1 项，2 项没有完成')
    expect(summary.textContent).not.toContain('已创建 3 项')
    expect(within(summary).getByRole('list', { name: '已创建' }).textContent).toContain('新任务：跑 30 分钟对照')
    const failed = within(summary).getByRole('list', { name: '未创建' })
    expect(failed.textContent).toContain('与已有安排重叠，请决定是否仍然创建')
    expect(failed.textContent).toContain('来源无效')
    // 失败的留在列表里写明原因，可以选「仍然创建」再确认。
    const left = card('时间块：11-13 09:30–10:00 · 实现最小对照')
    expect(within(left).getByRole('alert').textContent).toContain('与已有安排重叠')
    fireEvent.click(within(left).getByRole('checkbox', { name: '仍然创建' }))
    fireEvent.click(within(left).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms.at(-1)).toEqual([{ id: overlapping.proposal.id, acceptOverlap: true }])
  })

  it('确认所选超过一次请求的上限（500 条）时分批发，时间块和它依赖的新任务在同一批，全部创建（审查 #29）', async () => {
    const newTask = view(taskProposal('依赖的新任务'))
    const dependent = view(blockProposal(null, { dependsOn: newTask.proposal.id }), { taskTitle: null })
    const others = Array.from({ length: 499 }, (_, i) => view(entryProposal(`第 ${i + 1} 条记录`)))
    const { bridge, confirms } = proposalsBridge([...others, newTask, dependent])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（501）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 501 项' })
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（501）' }))
    await settle()
    expect(confirms.map(batch => batch.length)).toEqual([500, 1])
    const withTask = confirms.find(batch => batch.some(item => item.id === newTask.proposal.id))
    expect(withTask?.some(item => item.id === dependent.proposal.id)).toBe(true)
    expect(screen.getByTestId('confirm-summary').textContent).toContain('已完成 501 项')
  }, 30_000)

  it('拒绝不写任何对象；可以一次拒绝某个对话的全部建议', async () => {
    const one = view(taskProposal('跑 30 分钟对照'))
    const two = view(entryProposal('先定标准再实现是对的'))
    const { bridge, confirms } = proposalsBridge([one, two])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '拒绝' }))
    await settle()
    expect(bridge.callsTo('proposals.reject')).toEqual([{ ids: [one.proposal.id] }])
    expect(screen.getByText('已拒绝这条建议')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '拒绝这段对话的全部建议' }))
    const dialog = screen.getByRole('alertdialog', { name: '拒绝这段对话的 1 条待确认建议？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '拒绝此对话的全部建议' }))
    await settle()
    // 按页面上显示的 ID 拒绝：第一条已经单独拒绝了，这一组只剩第二条
    expect(bridge.callsTo('proposals.reject')).toEqual([{ ids: [one.proposal.id] }, { ids: [two.proposal.id] }])
    expect(bridge.callsTo('proposals.rejectByConversation')).toEqual([])
    expect(screen.getByText('已拒绝 1 条建议')).toBeTruthy()
    expect(confirms).toEqual([])
  })

  it('整组拒绝只拒绝页面上看得到的：还压在「有新的行动建议」后面的不受影响', async () => {
    const first = view(taskProposal('跑 30 分钟对照'))
    const later = view(taskProposal('后来的建议'))
    const { bridge, add } = proposalsBridge([first])
    await mountMain(bridge, { name: 'proposals' })
    add(later)
    bridge.emit('proposals.arrived', { count: 1, origin: 'conversation' })
    await settle()
    expect(screen.getByRole('button', { name: /有 1 条新的行动建议/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '拒绝这段对话的全部建议' }))
    const dialog = screen.getByRole('alertdialog', { name: '拒绝这段对话的 1 条待确认建议？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '拒绝此对话的全部建议' }))
    await settle()
    expect(bridge.callsTo('proposals.reject')).toEqual([{ ids: [first.proposal.id] }])
    expect(bridge.callsTo('proposals.rejectByConversation')).toEqual([])
    expect(screen.getByText('已拒绝 1 条建议')).toBeTruthy()
    // 后到的那条还在，点「显示」后可以看到并处理
    fireEvent.click(screen.getByRole('button', { name: /有 1 条新的行动建议/ }))
    await settle()
    expect(card('新任务：后来的建议')).toBeTruthy()
  })

  it.each(['pending', 'processed'] as const)('依赖任务已创建：%s 卡片显示任务名', async (tab) => {
    const pending = tab === 'pending'
    const value = view(blockProposal(null, {
      status: pending ? 'pending' : 'created',
      dependsOn: fid('prp', 40),
      result: pending ? null : [{ type: 'block', id: fid('blk', 60) }],
    }), { taskTitle: '已经创建的任务' })
    const { bridge } = proposalsBridge(pending ? [value] : [], undefined, pending ? [] : [value])
    await mountMain(bridge, { name: 'proposals', tab })
    const item = card('时间块：11-13 09:30–10:00 · 已经创建的任务')
    expect(item.textContent).toContain('已经创建的任务')
    expect(within(item).queryByText('（任务不存在）')).toBeNull()
    if (pending) {
      expect(within(item).getByText('依赖的任务已创建')).toBeTruthy()
      fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
      expect(screen.getByRole('combobox', { name: '任务' }).textContent).toContain('已经创建的任务')
    }
  })

  it('已处理：显示状态和处理时间，已创建的链接到创建的对象', async () => {
    const created = view(taskProposal('跑 30 分钟对照', {
      status: 'created', decidedAt: at('2026-11-11', '09:45'), result: [{ type: 'task', id: CREATED_TASK }],
    }))
    const { bridge } = proposalsBridge([], undefined, [created])
    bridge.handle('tasks.detail', () => ok(taskDetail(task({ id: CREATED_TASK, title: '跑 30 分钟对照' }))))
    const { controller } = await mountMain(bridge, { name: 'proposals', tab: 'processed' })
    const item = card('新任务：跑 30 分钟对照')
    expect(within(item).getByText('已创建')).toBeTruthy()
    expect(within(item).getByText('处理于 11-11 09:45')).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: '查看任务' }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe(CREATED_TASK)
  })
})

describe('后来撤回了、删掉了的', () => {
  const decided = (result: ProposalResultItem[]): ProposalView => view(taskProposal('写摘要', { status: 'created', decidedAt: at('2026-11-11', '09:45'), result }))

  it('写入后在「今天」里撤回了：写「写入后撤回了」，没有能点开的', async () => {
    const { bridge } = proposalsBridge([], undefined, [decided([{ type: 'task', id: CREATED_TASK, undone: true }])])
    await mountMain(bridge, { name: 'proposals', tab: 'processed' })
    const item = card('新任务：写摘要')
    expect(within(item).getByText('写入后撤回了')).toBeTruthy()
    expect(within(item).queryByText('已创建')).toBeNull()
    expect(within(item).queryByRole('button', { name: '查看任务' })).toBeNull()
  })

  it('用户自己删掉的时间块：说一声它不在了，不弹「加载失败」，不带内部的类型名', async () => {
    const { bridge } = proposalsBridge([], undefined, [decided([{ type: 'block', id: 'blk_gone' }])])
    bridge.handle('blocks.get', () => fail('daybook/not-found', 'block'))
    const { controller } = await mountMain(bridge, { name: 'proposals', tab: 'processed' })
    fireEvent.click(within(card('新任务：写摘要')).getByRole('button', { name: '查看时间块' }))
    await settle()
    expect(controller.state.blockDialog).toBeNull()
    expect(controller.state.toasts.map(toast => [toast.text, toast.tone])).toEqual([['要找的内容不存在，可能已被删除', 'info']])
  })
})

describe('编辑和日历变化以后，之前的选择不再沿用（AT-22、P-04、design-spec 10.9）', () => {
  const MEETING = calendarBlock(block({ kind: 'routine', title: '周会', startAt: at('2026-11-13', '09:00'), endAt: at('2026-11-13', '10:00') }))
  const REVIEW = calendarBlock(block({ kind: 'routine', title: '评审', startAt: at('2026-11-13', '14:30'), endAt: at('2026-11-13', '15:30') }))

  function editor(): HTMLElement {
    return screen.getByRole('form', { name: '编辑建议' })
  }

  it('夏令时重复小时内的时间块建议只改备注时保留原起止', async () => {
    const tz = 'America/New_York'
    const startAt = Date.parse('2026-11-01T06:00:00Z')
    const endAt = Date.parse('2026-11-01T06:30:00Z')
    const value = view(blockProposal(TASK_ID, {
      data: { kind: 'create_time_block', fields: { taskId: TASK_ID, startAt, endAt, tz, note: '' } },
    }), { taskTitle: '实现最小对照' })
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' }, { tz })
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(within(editor()).getByLabelText('备注'), { target: { value: '改了备注' } })
    fireEvent.click(within(editor()).getByRole('button', { name: '保存修改' }))
    await settle()
    expect(bridge.callsTo('proposals.edit')).toEqual([
      { id: value.proposal.id, data: { kind: 'create_time_block', fields: { taskId: TASK_ID, startAt, endAt, tz, note: '改了备注' } } },
    ])
  })

  it('编辑外部 Agent 带截止时刻的任务建议：表单没有时刻输入，保存时原样带回 dueTime（V0.1.4）', async () => {
    const value = view(taskProposal('跑 30 分钟对照', {
      data: { kind: 'create_task', fields: { title: '跑 30 分钟对照', description: '', projectId: null, dueDate: '2026-11-13', dueTime: '14:30', estimateMinutes: 30 } },
    }))
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(within(editor()).getByLabelText('标题'), { target: { value: '跑 45 分钟对照' } })
    fireEvent.click(within(editor()).getByRole('button', { name: '保存修改' }))
    await settle()
    expect(bridge.callsTo('proposals.edit')).toEqual([{
      id: value.proposal.id,
      data: { kind: 'create_task', fields: {
        title: '跑 45 分钟对照', description: '', projectId: null, dueDate: '2026-11-13', estimateMinutes: 30, dueTime: '14:30',
      } },
    }])
  })

  it('修改全天时间块建议的日期和备注，保存后仍覆盖整天', async () => {
    const value = view(blockProposal(TASK_ID, {
      data: { kind: 'create_time_block', fields: {
        taskId: TASK_ID, startAt: at('2026-11-13', '00:00'), endAt: at('2026-11-14', '00:00'), tz: TZ, note: '',
      } },
    }), { taskTitle: '实现最小对照' })
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(timeValue('开始')).toBe('00:00')
    // 结束字段把 00:00 显示成「24:00 当天结束」，存的值不变。
    expect(timeValue('结束')).toBe('24:00')
    fireEvent.click(within(editor()).getByRole('combobox', { name: '日期' }))
    fireEvent.click(screen.getByRole('button', { name: '11 月 14 日' }))
    fireEvent.change(within(editor()).getByLabelText('备注'), { target: { value: '移到下一天' } })
    fireEvent.click(within(editor()).getByRole('button', { name: '保存修改' }))
    await settle()
    expect(bridge.callsTo('proposals.edit')).toEqual([{
      id: value.proposal.id,
      data: { kind: 'create_time_block', fields: {
        taskId: TASK_ID, startAt: at('2026-11-14', '00:00'), endAt: at('2026-11-15', '00:00'), tz: TZ, note: '移到下一天',
      } },
    }])
  })

  it('确认时报了重叠、勾了「仍然创建」后编辑到别的时间：列出新的重叠、勾选清掉，确认请求不带 acceptOverlap', async () => {
    const value = view(blockProposal(TASK_ID), { taskTitle: '实现最小对照' })
    const id = value.proposal.id
    // 主进程：没选「仍然创建」就报重叠（第一次是周会）；编辑到 14:00 以后列表按新时间现算，和评审重叠。
    const { bridge, confirms } = proposalsBridge(
      [value],
      item => (item.acceptOverlap === true
        ? { id: item.id, ok: true, result: [{ type: 'block', id: fid('blk', 60) }], alreadyDone: false }
        : { id: item.id, ok: false, error: { code: 'daybook/proposal/needs-decision' }, overlaps: [MEETING] }),
      [],
      (current, data) => ({ ...current, proposal: { ...current.proposal, data }, flags: ['needs-decision'], overlaps: [REVIEW] }),
    )
    await mountMain(bridge, { name: 'proposals' })
    let item = card('时间块：11-13 09:30–10:00 · 实现最小对照')
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(within(item).getByText('11-13 09:00–10:00 · 周会')).toBeTruthy()
    fireEvent.click(within(item).getByRole('checkbox', { name: '仍然创建' }))
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    setTime('开始', '14:00')
    setTime('结束', '15:00')
    fireEvent.click(within(editor()).getByRole('button', { name: '保存修改' }))
    await settle()
    item = card('时间块：11-13 14:00–15:00 · 实现最小对照')
    expect(within(item).getByText('11-13 14:30–15:30 · 评审')).toBeTruthy()
    expect(within(item).queryByText('11-13 09:00–10:00 · 周会')).toBeNull()
    expect(checked(within(item).getByRole('checkbox', { name: '仍然创建' }))).toBe(false)
    // 上次确认失败的说明是对着旧时间的，也清掉了。
    expect(within(item).queryByRole('alert')).toBeNull()
    fireEvent.click(within(item).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms.at(-1)).toEqual([{ id }])
    // 对着新的重叠再勾一次，才带上 acceptOverlap。
    fireEvent.click(within(card('时间块：11-13 14:00–15:00 · 实现最小对照')).getByRole('checkbox', { name: '仍然创建' }))
    fireEvent.click(within(card('时间块：11-13 14:00–15:00 · 实现最小对照')).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms.at(-1)).toEqual([{ id, acceptOverlap: true }])
  })

  it('展开编辑后在标题输入框按 Esc 收起编辑区，焦点回到「编辑」按钮', async () => {
    const value = view(taskProposal('跑 30 分钟对照', {}), { flags: ['no-scope'] })
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('新任务：跑 30 分钟对照')
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    const input = within(editor()).getByRole('textbox', { name: '标题' })
    input.focus()
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(screen.queryByRole('form', { name: '编辑建议' })).not.toBeNull()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('form', { name: '编辑建议' })).toBeNull()
    expect(document.activeElement).toBe(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '编辑' }))
    expect(bridge.callsTo('proposals.edit')).toEqual([])
  })

  it('编辑前补选的项目不随确认发出，不会盖过编辑里改的项目；要重新选', async () => {
    const value = view(taskProposal('跑 30 分钟对照', {}), { flags: ['no-scope'] })
    const id = value.proposal.id
    const { bridge, confirms } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('新任务：跑 30 分钟对照')
    choose('项目', '方案验证')
    expect(disabled(within(item).getByRole('button', { name: '确认' }))).toBe(false)
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(editor()).getByRole('textbox', { name: '标题' }), { target: { value: '跑 45 分钟对照' } })
    fireEvent.click(within(editor()).getByRole('button', { name: '保存修改' }))
    await settle()
    const edited = card('新任务：跑 45 分钟对照')
    expect(within(edited).getByRole('combobox', { name: '项目' }).textContent).toContain('请选择项目')
    expect(disabled(within(edited).getByRole('button', { name: '确认' }))).toBe(true)
    choose('项目', '无项目')
    fireEvent.click(within(edited).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id, projectId: null }]])
  })

  it('勾了「仍然创建」以后，同一页先确认的建议建出了新块、又多出一个重叠：这次勾选不再算数', async () => {
    const first = view(blockProposal(TASK_ID), { taskTitle: '实现最小对照' })
    const second = view(blockProposal(TASK_ID, {
      data: { kind: 'create_time_block', fields: { taskId: TASK_ID, startAt: at('2026-11-13', '09:45'), endAt: at('2026-11-13', '10:30'), tz: TZ, note: '' } },
    }), { taskTitle: '实现最小对照', flags: ['needs-decision'], overlaps: [MEETING] })
    const created = calendarBlock(block({ taskId: TASK_ID, startAt: at('2026-11-13', '09:30'), endAt: at('2026-11-13', '10:00') }))
    const { bridge, confirms } = proposalsBridge([first, second], (item, update) => {
      // 第一条建出的块现在也和第二条重叠：下一次列出时第二条多一个重叠。
      if (item.id === first.proposal.id) update(second.proposal.id, value => ({ ...value, overlaps: [MEETING, created] }))
      return { id: item.id, ok: true, result: [{ type: 'block', id: created.block.id }], alreadyDone: false }
    })
    await mountMain(bridge, { name: 'proposals' })
    const secondTitle = '时间块：11-13 09:45–10:30 · 实现最小对照'
    fireEvent.click(within(card(secondTitle)).getByRole('checkbox', { name: '仍然创建' }))
    fireEvent.click(within(card('时间块：11-13 09:30–10:00 · 实现最小对照')).getByRole('button', { name: '确认' }))
    await settle()
    const left = card(secondTitle)
    expect(within(left).getByText('11-13 09:30–10:00 · 实现最小对照')).toBeTruthy()
    expect(checked(within(left).getByRole('checkbox', { name: '仍然创建' }))).toBe(false)
    fireEvent.click(within(left).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms.at(-1)).toEqual([{ id: second.proposal.id }])
  })
})

describe('只用键盘处理建议（N-08、testing-plan 7.6）', () => {
  it('确认、拒绝后那一条消失：焦点交给排到同一位置的那一条；都处理完交给页面标题', async () => {
    const one = view(taskProposal('跑 30 分钟对照'))
    const two = view(entryProposal('先定标准再实现是对的'))
    const { bridge } = proposalsBridge([one, two])
    await mountMain(bridge, { name: 'proposals' })
    const reject = within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '拒绝' })
    reject.focus()
    fireEvent.click(reject)
    await settle()
    const left = card('保存想法：先定标准再实现是对的')
    expect(document.activeElement).toBe(left)
    const confirm = within(left).getByRole('button', { name: '确认' })
    confirm.focus()
    fireEvent.click(confirm)
    await settle()
    expect(screen.queryByRole('listitem', { name: '保存想法：先定标准再实现是对的' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '待确认' }))
  })

  it('编辑区取消或保存后焦点回到这一条的「编辑」按钮', async () => {
    const value = view(taskProposal('跑 30 分钟对照'))
    const { bridge } = proposalsBridge([value])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '编辑' }))
    const cancel = within(screen.getByRole('form', { name: '编辑建议' })).getByRole('button', { name: '取消' })
    cancel.focus()
    fireEvent.click(cancel)
    expect(document.activeElement).toBe(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '编辑' }))
    fireEvent.click(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '编辑' }))
    const save = within(screen.getByRole('form', { name: '编辑建议' })).getByRole('button', { name: '保存修改' })
    save.focus()
    fireEvent.click(save)
    await settle()
    expect(screen.queryByRole('form', { name: '编辑建议' })).toBeNull()
    expect(document.activeElement).toBe(within(card('新任务：跑 30 分钟对照')).getByRole('button', { name: '编辑' }))
  })

  it('勾选的都还有问题时打开「确认所选」：焦点在清单的「取消」上（确认按钮不可用），Esc 能关闭', async () => {
    const bad = view(entryProposal('先定标准再实现是对的'), { flags: ['invalid-sources'], invalidSourceIds: [ENTRY_1] })
    const { bridge, confirms } = proposalsBridge([bad])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '选择：先定标准再实现是对的' }))
    const open = screen.getByRole('button', { name: '确认所选（1）' })
    open.focus()
    fireEvent.click(open)
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 0 项' })
    expect(disabled(within(dialog).getByRole('button', { name: '确认创建（0）' }))).toBe(true)
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.keyDown(within(dialog).getByRole('button', { name: '取消' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '确认所选：将创建 0 项' })).toBeNull()
    expect(document.activeElement).toBe(open)
    expect(confirms).toEqual([])
  })
})

describe('新建议的提示（design-spec 10.9）', () => {
  it('来自 dsh 会话的新建议：主窗口可见时出一条提示，可以点开待确认页', async () => {
    const { bridge } = proposalsBridge([])
    const { controller } = await mountMain(bridge, { name: 'week' }, { visible: () => true })
    bridge.emit('proposals.arrived', { count: 2, origin: 'conversation' })
    await settle()
    expect(screen.getByText('有 2 条新的行动建议待确认')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'pending' })
  })

  it('主窗口不可见、建议来自复盘或规划时不提示', async () => {
    const hidden = proposalsBridge([])
    await mountMain(hidden.bridge, { name: 'week' }, { visible: () => false })
    hidden.bridge.emit('proposals.arrived', { count: 1, origin: 'conversation' })
    await settle()
    expect(screen.queryByText('有 1 条新的行动建议待确认')).toBeNull()
    cleanup()
    disposeControllers()
    const review = proposalsBridge([])
    await mountMain(review.bridge, { name: 'week' }, { visible: () => true })
    review.bridge.emit('proposals.arrived', { count: 1, origin: 'review' })
    await settle()
    expect(screen.queryByText('有 1 条新的行动建议待确认')).toBeNull()
  })
})

describe('待确认页的批量条、新建议到达和卡片键盘（V0.1.2 spec 5.7）', () => {
  it('批量条：没选时「确认所选」不可用；选了一部分全选框半选、写「已选 N 条」；吸顶条里没有常驻说明', async () => {
    const one = view(taskProposal('跑 30 分钟对照'))
    const two = view(entryProposal('先定标准再实现是对的'))
    const { bridge } = proposalsBridge([one, two])
    await mountMain(bridge, { name: 'proposals' })
    const bar = document.querySelector('.db-batchbar') as HTMLElement
    expect(disabled(within(bar).getByRole('button', { name: '确认所选' }))).toBe(true)
    expect(disabled(within(bar).getByRole('button', { name: '拒绝所选' }))).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: '选择：跑 30 分钟对照' }))
    expect(within(bar).getByRole('checkbox', { name: '全选' }).getAttribute('aria-checked')).toBe('mixed')
    expect(bar.textContent).toContain('已选 1 条')
    expect(within(bar).getByRole('button', { name: '确认所选（1）' })).toBeTruthy()
    fireEvent.click(within(bar).getByRole('checkbox', { name: '全选' }))
    expect(within(bar).getByRole('checkbox', { name: '全选' }).getAttribute('aria-checked')).toBe('true')
    expect(bar.textContent).toContain('已选 2 条')
  })

  it('在待确认页收到新建议：不挪动列表、不弹提示气泡，点「有 N 条新的行动建议 · 显示」才插进去', async () => {
    const one = view(taskProposal('跑 30 分钟对照'))
    const two = view(entryProposal('先定标准再实现是对的'))
    const { bridge, add } = proposalsBridge([one])
    await mountMain(bridge, { name: 'proposals' }, { visible: () => true })
    add(two)
    bridge.emit('proposals.arrived', { count: 1, origin: 'conversation' })
    await settle()
    expect(screen.queryByText('有 1 条新的行动建议待确认')).toBeNull()
    expect(screen.queryByRole('listitem', { name: '保存想法：先定标准再实现是对的' })).toBeNull()
    const area = document.querySelector('.db-arrival') as HTMLElement
    expect(area.getAttribute('role')).toBe('status')
    fireEvent.click(within(area).getByRole('button', { name: '有 1 条新的行动建议 · 显示' }))
    await settle()
    expect(card('保存想法：先定标准再实现是对的')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '有 1 条新的行动建议 · 显示' })).toBeNull()
  })

  it('卡片本身是一个 Tab 停点：↓ 到下一张，⌘↩ 确认，⌫ 拒绝', async () => {
    const one = view(taskProposal('跑 30 分钟对照'))
    const two = view(entryProposal('先定标准再实现是对的'))
    const { bridge, confirms } = proposalsBridge([one, two])
    await mountMain(bridge, { name: 'proposals' })
    const first = card('新任务：跑 30 分钟对照')
    const second = card('保存想法：先定标准再实现是对的')
    expect([first.tabIndex, second.tabIndex]).toEqual([0, -1])
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(second, { key: 'Enter', metaKey: true })
    await settle()
    expect(confirms).toEqual([[{ id: two.proposal.id }]])
    fireEvent.keyDown(card('新任务：跑 30 分钟对照'), { key: 'Backspace' })
    await settle()
    expect(bridge.callsTo('proposals.reject')).toEqual([{ ids: [one.proposal.id] }])
  })

  it('待确认为空：「没有待确认的行动建议」和去看复盘的按钮', async () => {
    const { bridge } = proposalsBridge([])
    const { controller } = await mountMain(bridge, { name: 'proposals' })
    expect(screen.getByText('没有待确认的行动建议')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '去看复盘' }))
    expect(controller.state.page).toEqual({ name: 'reviews' })
  })
})
