// @vitest-environment jsdom
// 外部 Agent（MCP）每天一条的对话记录（V0.1.4 design-spec 4.3）：不是 dsh 会话，没有「在 dsh 里打开」；
// 会话 ID 的位置显示 Agent 名；未附加范围的说明换成 Agent 版本；补记的专注在详情里有 AI 标记。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ConversationSummary } from '../../../src/shared/types.ts'
import {
  at, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, project, session, settle, task, taskDetail, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { CONVERSATION_ID, conversationDetail, conversationSummary, onlineStatus, PROJECT_ID, proposal, TASK_ID, view } from './ai-fixtures.ts'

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

function agentSummary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return conversationSummary({
    mode: 'unscoped',
    sharing: false,
    taskId: null,
    projectId: null,
    scopeLabel: '未附加范围',
    dshSessionId: 'mcp:claude-code:2026-11-11',
    hostProfile: 'Claude Code',
    model: null,
    ...overrides,
  })
}

function agentBridge(summary = agentSummary()): FakeBridge {
  return mainBridge()
    // dsh 在线、profile 是 web：dsh 会话的记录这时会提示「属于另一个 profile」，Agent 的记录不该有这句
    .handle('app.status', () => ok(onlineStatus()))
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('conversations.get', () => ok(conversationDetail({
      summary,
      snapshot: null,
      sources: [],
      openingQuestion: '',
      proposals: [view(proposal({ kind: 'set_task_status', fields: { taskId: TASK_ID, status: 'done' } }, { sourceIds: [], reason: '' }), { taskTitle: '实现最小对照' })],
    })))
    .handle('conversations.remove', () => ok({}))
    .handle('tasks.list', () => ok([taskItem(task({ id: TASK_ID, title: '实现最小对照' }))]))
}

describe('Agent 的对话记录页', () => {
  it('没有「在 dsh 里打开」，也没有「属于另一个 profile」的说明', async () => {
    await mountMain(agentBridge(), { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.queryByRole('button', { name: /在 dsh 里打开/ })).toBeNull()
    expect(screen.queryByTestId('conversation-elsewhere')).toBeNull()
    expect(screen.queryByText(/不在线，可以在那个 dsh 里/)).toBeNull()
  })

  it('页头不显示「未附加范围」标签（Agent 的记录不走 daybook_scope）；dsh 的未附加范围会话仍然显示', async () => {
    await mountMain(agentBridge(), { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.queryByText('未附加范围', { selector: '.db-tag' })).toBeNull()
    cleanup()
    const dsh = agentSummary({ dshSessionId: 'dsh-session-1', hostProfile: 'web' })
    await mountMain(agentBridge(dsh), { name: 'conversation', id: CONVERSATION_ID })
    expect(document.querySelector('.db-tag')?.textContent ?? '').toContain('未附加范围')
  })

  it('详情里会话 ID 的位置写 Agent 名，不出现 mcp:… 的键和 dsh profile', async () => {
    await mountMain(agentBridge(), { name: 'conversation', id: CONVERSATION_ID })
    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    const details = screen.getByRole('dialog', { name: '详情' })
    expect(within(details).getByText('Agent')).toBeTruthy()
    expect(within(details).getByText('Claude Code')).toBeTruthy()
    expect(within(details).getByText('来自外部 Agent（MCP）')).toBeTruthy()
    expect(details.textContent).not.toContain('mcp:claude-code')
    expect(within(details).queryByText('dsh profile')).toBeNull()
    expect(within(details).queryByText('dsh 会话')).toBeNull()
  })

  it('「经过」里写 Agent 版本的说明；对话正文在 Agent 自己那里，没有 dsh 回复的来源校验说明', async () => {
    await mountMain(agentBridge(), { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.getByText('外部 Agent 经 MCP 提出')).toBeTruthy()
    expect(screen.getByText(/这些建议由 Claude Code 通过 MCP 提出，没有附加 daybook 的范围/)).toBeTruthy()
    expect(screen.getByText('对话正文在 Claude Code 自己的会话里，daybook 不复制，也没有可以打开的 dsh 会话。')).toBeTruthy()
    expect(screen.queryByText(/对话内容未经来源校验/)).toBeNull()
    expect(screen.queryByText(/在 dsh 里开的会话/)).toBeNull()
    // 建议行读得懂：类型、任务名和改动说明
    const row = document.querySelector('.db-coach-prop')
    expect(row?.textContent).toContain('改状态')
    expect(row?.textContent).toContain('状态 → 已完成')
  })

  it('真实的 Agent 记录没有范围快照（scopeLabel 为空串）：标题写「对话 · Claude Code」，不是「对话 · 」', async () => {
    await mountMain(agentBridge(agentSummary({ scopeLabel: '' })), { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('对话 · Claude Code')
  })

  it('英文界面里 Agent 名也跟着语言', async () => {
    const bridge = agentBridge().handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true, locale: 'en' })))
    await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.getByText('The conversation itself lives in Claude Code’s own session. daybook doesn’t copy it, and there is no dsh session to open.')).toBeTruthy()
  })

  it('删除确认里保留项写 Agent 自己的会话记录，不写 dsh 里的会话', async () => {
    await mountMain(agentBridge(), { name: 'conversation', id: CONVERSATION_ID })
    fireEvent.click(screen.getByRole('button', { name: '对话记录更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话记录…' }))
    const dialog = screen.getByRole('alertdialog', { name: '删除这条对话记录？' })
    expect(dialog.textContent).toContain('Claude Code 自己的会话记录（daybook 删不掉）')
    expect(dialog.textContent).not.toContain('mcp:claude-code')
  })

  it('「今天」里商量的（内置 Agent）有自己的说法，不写外部 Agent 和 MCP', async () => {
    await mountMain(agentBridge(agentSummary({ dshSessionId: 'mcp:dsh:2026-11-11', hostProfile: '今天' })), { name: 'conversation', id: CONVERSATION_ID })
    expect(document.body.textContent).toContain('在「今天」和 Agent 商量的')
    expect(document.body.textContent).toContain('说过的话和当时的预览，在「今天」页翻到那一天看。')
    expect(document.body.textContent).not.toMatch(/外部 Agent|MCP/)
  })

  it('项目时间线里 Agent 的记录没有「在 dsh 里打开」图标', async () => {
    const summary = agentSummary({ projectId: PROJECT_ID, scopeLabel: '项目「方案验证」', mode: 'scope-only' })
    const bridge = agentBridge(summary).handle('projects.get', () => ok({
      project: project({ id: PROJECT_ID, name: '方案验证' }),
      tasks: [],
      timeline: [{ kind: 'conversation', at: summary.startedAt, conversation: summary }],
      duplicateName: false, planned: { count: 0, durationMs: 0 },
    }))
    await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    fireEvent.click(screen.getByRole('button', { name: /时间线/, expanded: false }))
    await settle()
    const item = document.querySelector('.db-tl-item.db-coach-tl')
    expect(item).not.toBeNull()
    expect(within(item as HTMLElement).getByRole('button', { name: '项目「方案验证」' })).toBeTruthy()
    expect(within(item as HTMLElement).queryByRole('button', { name: /在 dsh 里打开/ })).toBeNull()
  })

  it('普通的 dsh 会话记录不受影响：照样有「在 dsh 里打开」', async () => {
    const bridge = mainBridge()
      .handle('app.status', () => ok(onlineStatus()))
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('conversations.get', () => ok(conversationDetail({ summary: conversationSummary({ hostProfile: 'web' }) })))
    await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
    expect(screen.getByRole('button', { name: '在 dsh 里打开' })).toBeTruthy()
  })
})

describe('补记专注的 AI 标记', () => {
  const TASK = task({ id: TASK_ID, title: '实现最小对照' })
  const ADDED = { ...session({ id: 'wss_ai', taskId: TASK_ID, startedAt: at('2026-11-11', '09:00'), endedAt: at('2026-11-11', '10:00'), pauseCount: 0 }), proposalId: 'prp_1' }
  const OWN = session({ id: 'wss_own', taskId: TASK_ID, startedAt: at('2026-11-10', '09:00'), endedAt: at('2026-11-10', '10:00'), pauseCount: 0 })

  function taskBridge(): FakeBridge {
    return mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(TASK, { item: taskItem(TASK), sessions: [ADDED, OWN], actualMs: 7_200_000 })))
      .handle('sessions.detail', ({ id }) => ok({ session: id === ADDED.id ? ADDED : OWN, taskTitle: TASK.title, projectName: null, entries: [] }))
  }

  it('任务详情的专注行和展开的详情里，AI 补记的那条有 AI 标记，自己记的没有', async () => {
    await mountMain(taskBridge(), { name: 'task', id: TASK_ID })
    const rows = [...screen.getByTestId('actual').querySelectorAll('button.db-trow')]
    expect(rows).toHaveLength(2)
    const [ownRow, aiRow] = rows as HTMLElement[]
    expect(aiRow?.querySelector('.db-ai-mark')?.textContent).toBe('AI 补记')
    expect(aiRow?.getAttribute('aria-label')).toContain('AI 补记')
    expect(ownRow?.querySelector('.db-ai-mark')).toBeNull()
    fireEvent.click(aiRow as HTMLElement)
    await settle()
    const detail = document.querySelector('.db-session-detail')
    expect(detail?.querySelector('.db-sd-ai .db-ai-mark')?.textContent).toBe('AI 补记')
  })
})
