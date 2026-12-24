// @vitest-environment jsdom
// 待确认、对话记录页、教练面板和生成任务卡片上的小问题（审查 #112、#113、#120、#123–#126）：
// 修改类建议确认后不说「已创建」；Agent 发起的生成任务取消后不说窗口重载；依赖新任务的时间块行打开时间块；
// 汇总横幅随后续处理更新；aria-keyshortcuts 按平台写；换标签保留返回栈；重试的范围一行不重复类型。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ConfirmItem, ConfirmOutcome, ProposalFields } from '../../../src/shared/types.ts'
import {
  at, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, project, settle, task, taskDetail, taskItem, trapUnhandled,
  type FakeBridge,
} from './helpers.tsx'
import {
  blockProposal, CONVERSATION_ID, conversationDetail, conversationSummary, ENTRY_1, entryProposal, fid, onlineStatus, preview, proposal,
  PROJECT_ID, TASK_ID, taskProposal, view,
} from './ai-fixtures.ts'
import { jobView } from './review-fixtures.ts'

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

const TASK = task({ id: TASK_ID, title: '读论文', projectId: PROJECT_ID })

function baseBridge(): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(onlineStatus()))
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('tasks.list', () => ok([taskItem(TASK, { projectName: '方案验证' })]))
    .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
    .handle('tasks.detail', () => ok(taskDetail(TASK)))
}

describe('#112 修改类建议确认后的文案', () => {
  const UPDATE: ProposalFields = { kind: 'update_task', fields: { taskId: TASK_ID, changes: { estimateMinutes: 90 } } }

  it('单条确认的提示写「已生效」，已处理状态也是「已生效」', async () => {
    const pending = view(proposal(UPDATE, { sourceIds: [], reason: '' }), { taskTitle: '读论文' })
    let done = false
    const bridge = baseBridge()
      .handle('proposals.list', ({ tab }) => ok(tab === 'pending' ? (done ? [] : [pending]) : (done
        ? [{ ...pending, proposal: { ...pending.proposal, status: 'created' as const, decidedAt: at('2026-11-12', '16:00'), result: [{ type: 'task' as const, id: TASK_ID }] } }]
        : [])))
      .handle('proposals.confirm', ({ items }) => {
        done = true
        return ok(items.map((item: ConfirmItem): ConfirmOutcome => ({ id: item.id, ok: true, result: [{ type: 'task', id: TASK_ID }], alreadyDone: false })))
      })
    const { controller } = await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(within(screen.getByRole('listitem', { name: '修改任务：读论文' })).getByRole('button', { name: '确认' }))
    await settle()
    const toasts = controller.state.toasts.map(toast => toast.text)
    expect(toasts.some(text => text.startsWith('已生效：读论文'))).toBe(true)
    expect(toasts.some(text => text.includes('已创建'))).toBe(false)
    fireEvent.click(screen.getByRole('tab', { name: '已处理' }))
    await settle()
    const card = screen.getByRole('listitem', { name: '修改任务：读论文' })
    expect(within(card).getByText('已生效')).toBeTruthy()
    expect(within(card).queryByText('已创建')).toBeNull()
  })
})

describe('#113 外部 Agent 发起的生成任务', () => {
  const bridgeWith = (jobs: ReturnType<typeof jobView>[]): FakeBridge => baseBridge()
    .handle('gen.jobs', () => ok(jobs))
    .handle('gen.markSeen', () => ok({}))
    .handle('reviews.list', () => ok([]))

  it('取消后说明由 Agent 发起、请在 Agent 里重新发起，不提窗口重新载入', async () => {
    await mountMain(bridgeWith([jobView({ jobId: 'job-1', state: 'cancelled', agent: 'claude-code' })]), { name: 'reviews' })
    const text = document.body.textContent ?? ''
    expect(text).toContain('由外部 Agent（Claude Code）发起')
    expect(text).not.toContain('窗口重新载入')
  })

  it('没有 Agent 标记的（窗口重新载入前发起的）仍说窗口重新载入', async () => {
    await mountMain(bridgeWith([jobView({ jobId: 'job-1', state: 'cancelled' })]), { name: 'reviews' })
    expect(document.body.textContent).toContain('窗口重新载入')
  })
})

describe('#120 对话记录页里依赖新任务的时间块建议', () => {
  it('点标题打开的是时间块，不是依赖的任务', async () => {
    const taskId = fid('tsk', 7)
    const blockId = fid('blk', 7)
    const dep = view(taskProposal('新任务', { status: 'created', result: [{ type: 'task', id: taskId }], decidedAt: 1 }))
    const created = view(
      blockProposal(null, { status: 'created', dependsOn: dep.proposal.id, result: [{ type: 'task', id: taskId }, { type: 'block', id: blockId }], decidedAt: 1 }),
      { taskTitle: '新任务' },
    )
    const bridge = baseBridge()
      .handle('conversations.get', () => ok(conversationDetail({ proposals: [dep, created] })))
      .handle('blocks.get', () => ok(null as never))
    const { controller } = await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
    const button = screen.getAllByRole('button', { name: /^打开时间块/ })[0]
    if (button === undefined) throw new Error('no row')
    fireEvent.click(button)
    await settle()
    expect(bridge.callsTo('blocks.get').length).toBeGreaterThan(0)
    expect(controller.state.taskDialog?.id).not.toBe(taskId)
  })
})

describe('#123 批量确认的汇总横幅', () => {
  it('没创建的几条之后被拒绝，横幅不再说它们没有创建', async () => {
    const first = view(taskProposal('跑 30 分钟对照'))
    const bad1 = view(entryProposal('记录一'), { flags: ['invalid-sources'], invalidSourceIds: [ENTRY_1] })
    const bad2 = view(entryProposal('记录二'), { flags: ['invalid-sources'], invalidSourceIds: [ENTRY_1] })
    let left = [first, bad1, bad2]
    const bridge = baseBridge()
      .handle('proposals.list', () => ok(left))
      .handle('proposals.confirm', ({ items }) => {
        const ids = new Set(items.map((item: ConfirmItem) => item.id))
        left = left.filter(item => !ids.has(item.proposal.id))
        return ok(items.map((item: ConfirmItem): ConfirmOutcome => ({ id: item.id, ok: true, result: [{ type: 'task', id: fid('tsk', 50) }], alreadyDone: false })))
      })
      .handle('proposals.reject', ({ ids }) => {
        left = left.filter(item => !ids.includes(item.proposal.id))
        return ok({})
      })
    await mountMain(bridge, { name: 'proposals' })
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（3）' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^确认创建/ }))
    await settle()
    expect(screen.getByTestId('confirm-summary').textContent).toContain('已完成 1 项，2 项没有完成')
    for (const name of ['保存想法：记录一', '保存想法：记录二']) {
      fireEvent.click(within(screen.getByRole('listitem', { name })).getByRole('button', { name: '拒绝' }))
      await settle()
    }
    const summary = screen.getByTestId('confirm-summary')
    expect(summary.textContent).toContain('已完成 1 项')
    expect(summary.textContent).not.toContain('没有完成')
    expect(within(summary).queryByRole('list', { name: '未创建' })).toBeNull()
  })
})

describe('#124 aria-keyshortcuts 按平台写', () => {
  it('Linux 上待确认卡片和确认按钮报 Control+Enter', async () => {
    const bridge = baseBridge().handle('proposals.list', () => ok([view(taskProposal('跑 30 分钟对照'))]))
    ;(bridge as { platform: string }).platform = 'linux'
    await mountMain(bridge, { name: 'proposals' })
    const item = screen.getByRole('listitem', { name: /跑 30 分钟对照/ })
    expect(item.getAttribute('aria-keyshortcuts')).toBe('Control+Enter Backspace')
    expect(within(item).getByRole('button', { name: '确认' }).getAttribute('aria-keyshortcuts')).toBe('Control+Enter')
  })

  it('macOS 上仍是 Meta+Enter', async () => {
    const bridge = baseBridge().handle('proposals.list', () => ok([view(taskProposal('跑 30 分钟对照'))]))
    await mountMain(bridge, { name: 'proposals' })
    expect(screen.getByRole('listitem', { name: /跑 30 分钟对照/ }).getAttribute('aria-keyshortcuts')).toBe('Meta+Enter Backspace')
  })
})

describe('#125 待确认页换标签', () => {
  it('返回栈保留，还能回到对话记录页', async () => {
    const bridge = baseBridge()
      .handle('conversations.get', () => ok(conversationDetail({ proposals: [view(taskProposal('跑 30 分钟对照'))] })))
      .handle('proposals.list', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
    fireEvent.click(screen.getByRole('button', { name: /^去待确认：/ }))
    await settle()
    expect(controller.state.back).toHaveLength(1)
    fireEvent.click(screen.getByRole('tab', { name: '已处理' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'processed' })
    expect(controller.state.back).toHaveLength(1)
    expect(screen.getByRole('button', { name: /返回/ })).toBeTruthy()
  })
})

describe('#126 对话记录页「重试」', () => {
  it('范围一行是「任务名 + 类型」，类型不重复', async () => {
    const detail = conversationDetail({ summary: conversationSummary({ status: 'starting', scopeLabel: '任务「实现最小对照」' }) })
    const bridge = baseBridge()
      .handle('conversations.get', () => ok(detail))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照', projectId: PROJECT_ID }))))
      .handle('materials.preview', () => ok(preview()))
    await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: /和教练聊/ })
    expect(panel.querySelector('.db-coach-scope-val')?.textContent).toBe('实现最小对照任务')
  })
})

