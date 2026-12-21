// @vitest-environment jsdom
// 外部 Agent（MCP）提出的四种建议在待确认页的显示（V0.1.4 design-spec 4.2）：补记专注、修改任务、改状态、调整时间块。
// 卡片写类型名和标题，下面一行是改动说明；只能确认或拒绝，没有编辑入口；确认清单、已处理、对话记录页里同样读得懂。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ConfirmItem, ProposalFields, ProposalView } from '../../../src/shared/types.ts'
import {
  at, calendarBlock, block, disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, session, settle, task, taskItem,
  taskDetail, trapUnhandled, TZ, type FakeBridge,
} from './helpers.tsx'
import { fid, PROJECT_ID, proposal, TASK_ID, view } from './ai-fixtures.ts'
import { proposalChangeLine, proposalFields, proposalTitle, type ProposalLookups } from '../../../src/app/renderer/main/proposals/proposal-model.ts'
import { tUi } from '../../../src/shared/i18n/ui.ts'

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
const BLOCK_ID = fid('blk', 7)
const SESSION_ID = fid('wss', 7)

const FOCUS: ProposalFields = {
  kind: 'add_focus_session',
  fields: { taskId: TASK_ID, title: '', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:30'), tz: TZ },
}
const UPDATE_TASK: ProposalFields = {
  kind: 'update_task',
  fields: { taskId: TASK_ID, changes: { dueDate: '2026-12-20', dueTime: '14:00', projectId: PROJECT_ID } },
}
const STATUS: ProposalFields = { kind: 'set_task_status', fields: { taskId: TASK_ID, status: 'done' } }
const MOVE_BLOCK: ProposalFields = {
  kind: 'update_time_block',
  fields: { blockId: BLOCK_ID, startAt: at('2026-11-16', '15:00'), endAt: at('2026-11-16', '16:30') },
}
const BLOCK_BEFORE = { startAt: at('2026-11-16', '14:00'), endAt: at('2026-11-16', '15:30') }

function agentView(data: ProposalFields, extra: Partial<ProposalView> = {}, overrides = {}): ProposalView {
  return view(proposal(data, { sourceIds: [], reason: '', ...overrides }), { taskTitle: '实现最小对照', originLabel: '经 MCP · Claude Code · 09:30', ...extra })
}

function bridgeOf(pending: ProposalView[], processed: ProposalView[] = []): { bridge: FakeBridge; confirms: ConfirmItem[][] } {
  const confirms: ConfirmItem[][] = []
  let left = [...pending]
  const bridge = mainBridge()
    .handle('proposals.list', ({ tab }) => ok(tab === 'pending' ? left : processed))
    .handle('tasks.list', () => ok([taskItem(TASK, { projectName: '方案验证' })]))
    .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
    .handle('tasks.detail', () => ok(taskDetail(TASK)))
    .handle('proposals.confirm', ({ items }) => {
      confirms.push(items)
      const done = new Set(items.map(entry => entry.id))
      left = left.filter(value => !done.has(value.proposal.id))
      return ok(items.map(entry => ({ id: entry.id, ok: true as const, result: [{ type: 'session' as const, id: SESSION_ID }], alreadyDone: false })))
    })
    .handle('proposals.reject', ({ ids }) => {
      left = left.filter(value => !ids.includes(value.proposal.id))
      return ok({})
    })
  return { bridge, confirms }
}

function card(name: string): HTMLElement {
  return screen.getByRole('listitem', { name })
}

describe('待确认页：外部 Agent 的四种建议', () => {
  it('卡片写类型名、标题和一行改动说明', async () => {
    const { bridge } = bridgeOf([
      agentView(FOCUS),
      agentView(UPDATE_TASK),
      agentView(STATUS),
      agentView(MOVE_BLOCK, { blockBefore: BLOCK_BEFORE }),
    ])
    await mountMain(bridge, { name: 'proposals' })
    expect(within(card('补记专注：实现最小对照')).getByText('11-12 14:00–15:30（1 小时 30 分）')).toBeTruthy()
    expect(within(card('修改任务：实现最小对照')).getByText('截止 → 11-20 14:00；项目 → 方案验证'.replace('11-20', '12-20'))).toBeTruthy()
    expect(within(card('改状态：实现最小对照')).getByText('状态 → 已完成')).toBeTruthy()
    // 时间块：原起止 → 新起止，同一天时后半段不再带日期
    expect(within(card('调整时间块：实现最小对照')).getByText('11-16 14:00–15:30 → 15:00–16:30')).toBeTruthy()
  })

  it('新建任务带截止时刻：卡片上写日期和时刻', async () => {
    const create: ProposalFields = { kind: 'create_task', fields: { title: '交周报', projectId: null, description: '', dueDate: '2026-12-20', dueTime: '14:00', estimateMinutes: null } }
    const { bridge } = bridgeOf([agentView(create)])
    await mountMain(bridge, { name: 'proposals' })
    const item = screen.getByRole('listitem', { name: /交周报/ })
    expect(within(item).getByText(/^12-20 .*14:00$/)).toBeTruthy()
  })

  it('没有编辑入口：没有「编辑」按钮，标题不是按钮，回车不打开编辑区', async () => {
    const { bridge } = bridgeOf([agentView(UPDATE_TASK)])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('修改任务：实现最小对照')
    expect(within(item).queryByRole('button', { name: '编辑' })).toBeNull()
    expect(within(item).queryByRole('button', { name: '实现最小对照' })).toBeNull()
    item.focus()
    fireEvent.keyDown(item, { key: 'Enter' })
    expect(screen.queryByRole('form', { name: '编辑建议' })).toBeNull()
    expect(within(item).getByRole('button', { name: '确认' })).toBeTruthy()
    expect(within(item).getByRole('button', { name: '拒绝' })).toBeTruthy()
  })

  it('确认：请求里只有建议 ID；成功后卡片消失', async () => {
    const value = agentView(STATUS)
    const { bridge, confirms } = bridgeOf([value])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(within(card('改状态：实现最小对照')).getByRole('button', { name: '确认' }))
    await settle()
    expect(confirms).toEqual([[{ id: value.proposal.id }]])
    expect(screen.queryByRole('listitem', { name: '改状态：实现最小对照' })).toBeNull()
  })

  it('拒绝：不产生写入，卡片消失', async () => {
    const value = agentView(FOCUS)
    const { bridge, confirms } = bridgeOf([value])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(within(card('补记专注：实现最小对照')).getByRole('button', { name: '拒绝' }))
    await settle()
    expect(bridge.callsTo('proposals.reject')).toEqual([{ ids: [value.proposal.id] }])
    expect(confirms).toEqual([])
  })

  it('目标已变化：不能确认，提示改成不提编辑的说法，只能拒绝', async () => {
    const { bridge } = bridgeOf([agentView(UPDATE_TASK, { flags: ['target-changed'] })])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('修改任务：实现最小对照')
    expect(within(item).getByText('这条建议不能编辑，现在也确认不了，可以拒绝。')).toBeTruthy()
    expect(within(item).queryByRole('button', { name: '编辑' })).toBeNull()
    expect(within(item).queryByText(/请编辑后再确认/)).toBeNull()
    expect(within(item).getByRole<HTMLButtonElement>('button', { name: '确认' }).disabled).toBe(true)
  })

  it('任务有进行中的专注：写明结束专注后才能确认，不标「内容不完整」也不说「可以拒绝」，确认暂时不可用（审查 #138）', async () => {
    const { bridge } = bridgeOf([agentView(STATUS, { flags: ['session-open'] })])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('改状态：实现最小对照')
    expect(within(item).getByText('专注进行中')).toBeTruthy()
    expect(within(item).getByText('任务有进行中的专注，结束后才能确认。')).toBeTruthy()
    expect(within(item).queryByText('内容不完整')).toBeNull()
    expect(within(item).queryByText(/可以拒绝/)).toBeNull()
    expect(within(item).queryByRole('button', { name: '编辑' })).toBeNull()
    expect(within(item).getByRole<HTMLButtonElement>('button', { name: '确认' }).disabled).toBe(true)
    // 英文界面也有说明
    expect(tUi('en', 'proposals.flagHint.session-open')).toMatch(/focus session in progress/)
  })

  it('调整时间块与已有安排重叠：列出重叠的块，可选「仍然创建」，提示不让人去编辑时间', async () => {
    const meeting = calendarBlock(block({ kind: 'routine', title: '周会', startAt: at('2026-11-16', '15:00'), endAt: at('2026-11-16', '16:00') }))
    const { bridge } = bridgeOf([agentView(MOVE_BLOCK, { blockBefore: BLOCK_BEFORE, flags: ['needs-decision'], overlaps: [meeting] })])
    await mountMain(bridge, { name: 'proposals' })
    const item = card('调整时间块：实现最小对照')
    expect(within(item).getByText(/可以选择仍然修改，或者拒绝/)).toBeTruthy()
    expect(within(item).getByText(/周会/)).toBeTruthy()
    expect(within(item).getByRole('checkbox', { name: '仍然修改' })).toBeTruthy()
  })

  it('块已经不存在时只写新的起止；只改备注时写备注', async () => {
    const gone: ProposalFields = { kind: 'update_time_block', fields: { blockId: BLOCK_ID, startAt: at('2026-11-16', '15:00'), endAt: at('2026-11-16', '16:30') } }
    const note: ProposalFields = { kind: 'update_time_block', fields: { blockId: BLOCK_ID, note: '带上笔记本' } }
    const { bridge } = bridgeOf([agentView(gone, { blockBefore: null }), agentView(note, { blockBefore: BLOCK_BEFORE })])
    await mountMain(bridge, { name: 'proposals' })
    const items = screen.getAllByRole('listitem', { name: '调整时间块：实现最小对照' })
    expect(within(items[0] as HTMLElement).getByText('11-16 15:00–16:30')).toBeTruthy()
    expect(within(items[1] as HTMLElement).getByText('备注 → 带上笔记本')).toBeTruthy()
  })

  it('确认所选：清单里列出每一项的字段，原起止到新起止写在时间一行', async () => {
    const { bridge, confirms } = bridgeOf([
      agentView(FOCUS),
      agentView(UPDATE_TASK),
      agentView(STATUS),
      agentView(MOVE_BLOCK, { blockBefore: BLOCK_BEFORE }),
    ])
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（4）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将处理 4 项' })
    const text = dialog.textContent ?? ''
    expect(text).toContain('补记专注')
    expect(text).toContain('修改任务')
    expect(text).toContain('改状态')
    expect(text).toContain('调整时间块')
    expect(text).toContain('截止12-20 14:00')
    expect(text).toContain('状态已完成')
    expect(text).toContain('时间11-16 14:00–15:30 → 15:00–16:30')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认（4）' }))
    await settle()
    expect(confirms).toHaveLength(1)
    expect(confirms[0]).toHaveLength(4)
  })

  it.each([
    ['有关联任务打开任务详情', TASK_ID],
    ['没有关联任务去专注页', null],
  ] as const)('确认结果里的补记专注能打开：%s', async (_name, taskId) => {
    const { bridge } = bridgeOf([agentView(FOCUS)])
    bridge.handle('sessions.detail', () => ok({ session: session({ id: SESSION_ID, taskId }), taskTitle: null, projectName: null, entries: [] }))
    const { controller } = await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（1）' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认（1）' }))
    await settle()
    const summary = screen.getByTestId('confirm-summary')
    expect(summary.textContent).toContain('补记专注：实现最小对照')
    fireEvent.click(within(summary).getByRole('button', { name: '打开' }))
    await settle()
    if (taskId === null) expect(controller.state.page).toEqual({ name: 'focus' })
    else expect(controller.state.taskDialog?.id).toBe(taskId)
  })
})

describe('已处理：外部 Agent 的建议', () => {
  it('已创建的补记专注读得懂，带「查看专注」；已拒绝的写拒绝', async () => {
    const created = agentView(FOCUS, {}, { status: 'created', decidedAt: at('2026-11-12', '16:00'), result: [{ type: 'session', id: SESSION_ID }] })
    const rejected = agentView(UPDATE_TASK, {}, { status: 'rejected', decidedAt: at('2026-11-12', '16:05') })
    const { bridge } = bridgeOf([], [created, rejected])
    bridge.handle('sessions.detail', () => ok({ session: session({ id: SESSION_ID, taskId: TASK_ID }), taskTitle: '实现最小对照', projectName: null, entries: [] }))
    const { controller } = await mountMain(bridge, { name: 'proposals', tab: 'processed' })
    const done = card('补记专注：实现最小对照')
    expect(within(done).getByText('已生效')).toBeTruthy()
    expect(within(done).getByText('11-12 14:00–15:30（1 小时 30 分）')).toBeTruthy()
    expect(within(done).getByRole('button', { name: '来自对话：经 MCP · Claude Code · 09:30' })).toBeTruthy()
    const refused = card('修改任务：实现最小对照')
    expect(within(refused).getByText('已拒绝')).toBeTruthy()
    expect(within(refused).getByText('截止 → 12-20 14:00；项目 → 方案验证')).toBeTruthy()
    fireEvent.click(within(done).getByRole('button', { name: '查看专注' }))
    await settle()
    expect(controller.state.taskDialog?.id).toBe(TASK_ID)
  })
})

describe('proposal-model：新四种建议的文案', () => {
  const lookups: ProposalLookups = {
    projects: new Map([[PROJECT_ID, 'daybook']]),
    tasks: new Map([[TASK_ID, '写方案']]),
    pending: new Map(),
    tz: TZ,
    today: '2026-11-11',
  }
  const t = (key: Parameters<typeof tUi>[1], vars?: Record<string, string | number>): string => tUi('zh', key, vars)
  const noTitle = (data: ProposalFields, extra: Partial<ProposalView> = {}): ProposalView => agentView(data, { taskTitle: null, ...extra })

  it('标题：任务名取主进程给的显示名，没有时按任务表，再没有写「任务不存在」', () => {
    expect(proposalTitle(t, agentView(UPDATE_TASK), lookups)).toBe('实现最小对照')
    expect(proposalTitle(t, noTitle(UPDATE_TASK), lookups)).toBe('写方案')
    expect(proposalTitle(t, noTitle({ kind: 'set_task_status', fields: { taskId: fid('tsk', 99), status: 'todo' } }), lookups)).toBe('（任务不存在）')
  })

  it('英文界面的补记专注改动说明用半角括号（审查 #100）', () => {
    const en = (key: Parameters<typeof tUi>[1], vars?: Record<string, string | number>): string => tUi('en', key, vars)
    const line = proposalChangeLine(en, 'en', agentView(FOCUS), lookups) ?? ''
    expect(line).toMatch(/ \(.+\)$/)
    expect(line).not.toMatch(/[（）：，、]/)
  })

  it('补记专注没有任务时标题是专注自己的名字', () => {
    const standalone: ProposalFields = { kind: 'add_focus_session', fields: { ...FOCUS.fields, taskId: null, title: '读论文' } }
    expect(proposalTitle(t, noTitle(standalone), lookups)).toBe('读论文')
    expect(proposalFields(t, 'zh', noTitle(standalone), lookups).map(row => row.label)).toEqual(['专注名称', '时间', '时区'])
  })

  it('改任务：每项改动一行；null 表示清空；归档状态单列', () => {
    const data: ProposalFields = {
      kind: 'update_task',
      fields: { taskId: TASK_ID, changes: { title: '新标题', dueDate: null, estimateMinutes: 45, projectId: null, archived: true } },
    }
    expect(proposalChangeLine(t, 'zh', agentView(data), lookups)).toBe('标题 → 新标题；截止 → 无；预计 → 45 分钟；项目 → 无项目；归档状态 → 已归档')
    const timeOnly: ProposalFields = { kind: 'update_task', fields: { taskId: TASK_ID, changes: { dueTime: '09:30', archived: false } } }
    expect(proposalChangeLine(t, 'zh', agentView(timeOnly), lookups)).toBe('截止时刻 → 09:30；归档状态 → 取消归档')
  })

  it('已处理的改动带原值：改任务、改状态、改时间块备注都写「（原：…）」；待确认的没有', () => {
    const data: ProposalFields = { kind: 'update_task', fields: { taskId: TASK_ID, changes: { title: '新标题', dueDate: '2026-12-20', estimateMinutes: null } } }
    const done = (fields: ProposalFields, before: Record<string, string | number | boolean | null>, type: 'task' | 'block' = 'task'): ProposalView => agentView(
      fields,
      {},
      { status: 'created', result: [{ type, id: type === 'task' ? TASK_ID : BLOCK_ID, before }], decidedAt: at('2026-11-11', '10:00') },
    )
    expect(proposalChangeLine(t, 'zh', done(data, { title: '旧标题', dueDate: null, estimateMinutes: 30 }), lookups))
      .toBe('标题 → 新标题（原：旧标题）；截止 → 12-20（原：无）；预计 → 无（原：30 分钟）')
    expect(proposalChangeLine(t, 'zh', agentView(data), lookups)).toBe('标题 → 新标题；截止 → 12-20；预计 → 无')
    expect(proposalChangeLine(t, 'zh', done(STATUS, { status: 'doing' }), lookups)).toBe('状态 → 已完成（原：进行中）')
    // 连带清掉的截止时刻、完成时间也写进原值（审查 #31）
    const cleared: ProposalFields = { kind: 'update_task', fields: { taskId: TASK_ID, changes: { dueDate: null } } }
    expect(proposalChangeLine(t, 'zh', done(cleared, { dueDate: '2026-11-20', dueTime: '14:30' }), lookups)).toBe('截止 → 无（原：11-20 14:30）')
    const reopen: ProposalFields = { kind: 'set_task_status', fields: { taskId: TASK_ID, status: 'todo' } }
    expect(proposalChangeLine(t, 'zh', done(reopen, { status: 'done', completedAt: at('2026-11-10', '18:05') }), lookups))
      .toBe('状态 → 待办（原：已完成，完成于 11-10 18:05）')
    const note: ProposalFields = { kind: 'update_time_block', fields: { blockId: BLOCK_ID, note: '' } }
    expect(proposalChangeLine(t, 'zh', done(note, { note: '和客户确认的三个口径' }, 'block'), lookups)).toBe('备注 → 无（原：和客户确认的三个口径）')
    expect(proposalFields(t, 'zh', done(note, { note: '和客户确认的三个口径' }, 'block'), lookups).at(-1)).toEqual({
      label: '备注', value: '无（原：和客户确认的三个口径）', long: true,
    })
  })

  it('新建任务建议的截止时刻也写出来（确认前能看到会写入什么）', () => {
    const create: ProposalFields = { kind: 'create_task', fields: { title: '交周报', projectId: null, description: '', dueDate: '2026-12-20', dueTime: '14:00', estimateMinutes: null } }
    expect(proposalFields(t, 'zh', agentView(create), lookups).find(row => row.label === '截止')?.value).toBe('12-20 14:00')
  })

  it('其余三种旧建议没有改动说明', () => {
    expect(proposalChangeLine(t, 'zh', view(proposal({ kind: 'save_entry', fields: { body: 'x', target: null } })), lookups)).toBeNull()
  })

  it('字段表：改任务把任务名放在最前面，再列每项改动；改状态列新状态', () => {
    expect(proposalFields(t, 'zh', agentView(UPDATE_TASK), lookups)).toEqual([
      { label: '任务', value: '实现最小对照' },
      { label: '截止', value: '12-20 14:00' },
      { label: '项目', value: 'daybook' },
    ])
    expect(proposalFields(t, 'zh', agentView(STATUS), lookups)).toEqual([
      { label: '任务', value: '实现最小对照' },
      { label: '状态', value: '已完成' },
    ])
  })
})
