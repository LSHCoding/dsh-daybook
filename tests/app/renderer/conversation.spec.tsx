// @vitest-environment jsdom
// 对话记录页（需求 X-06、X-05、A-07，design-spec 10.3）：范围、时间、方式、模型、dsh 会话；快照里每条来源的当前状态
// （未变 / 已修改 / 来源已删除）；「对话内容未经来源校验」；在 dsh 里打开（所属 profile 不在线时说明属于哪个 profile、
// 会话 ID 和开始时间）；停止 / 恢复共享与新增材料开关；产生的建议、保存的记录；删除时可一起拒绝待确认的建议；
// 正在开、没开成（重试、放弃、在 dsh 中查看）、结果不明的状态；任务页时间线上的对话行。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { AppResult, IpcResult } from '../../../src/shared/app-api.ts'
import type { AppStatus, ConversationDetail, ConversationSummary } from '../../../src/shared/types.ts'
import {
  at, disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, NOW, ok, prefs, project, settle, status, task,
  taskDetail,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import {
  blockProposal, CONVERSATION_ID, conversationDetail, conversationSummary, ENTRY_2, fid, host, onlineStatus, preview, PROJECT_ID, ref,
  TASK_ID, taskProposal, view,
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

const HEADING = '对话 · 任务「实现最小对照」'

function conversationBridge(detail: ConversationDetail, appStatus: AppStatus = onlineStatus()): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(appStatus))
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('conversations.get', () => ok(detail))
    .handle('conversations.openInDsh', () => ok({ opened: true, navigated: true }))
    .handle('conversations.remove', () => ok({}))
    .handle('conversations.setSharing', ({ sharing, includeNewMaterial }) => ok(conversationSummary({ sharing, includeNewMaterial: includeNewMaterial ?? false })))
    .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照' }))))
}

async function openPage(bridge: FakeBridge): ReturnType<typeof mountMain> {
  return await mountMain(bridge, { name: 'conversation', id: CONVERSATION_ID })
}

describe('对话记录页（X-06、10.3）', () => {
  it('显示范围、方式、模型、会话；快照来源带当前状态，已删除的不能点；写明对话内容未经来源校验', async () => {
    const bridge = conversationBridge(conversationDetail())
    await openPage(bridge)
    expect(screen.getByRole('heading', { name: HEADING })).toBeTruthy()
    expect(screen.getByText('对话内容未经来源校验：dsh 里的回复由模型写出，结论有没有依据请对照原始记录。')).toBeTruthy()
    // 方式、模型、profile、会话 ID 收在「详情」浮层里
    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    const details = screen.getByRole('dialog', { name: '详情' })
    expect(within(details).getByText('发送材料')).toBeTruthy()
    expect(within(details).getByText('DeepSeek V4')).toBeTruthy()
    expect(within(details).getByText('session-42')).toBeTruthy()
    fireEvent.keyDown(details, { key: 'Escape' })
    expect(screen.getByText('我总觉得推进不顺，想理一下卡在哪。')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '发送的材料（3）' })).toBeTruthy()
    // 有改动或删除的那一类（过程记录）默认展开，没改动的类（任务）要点开
    expect(screen.getByRole('button', { name: /^想法/, expanded: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^任务/, expanded: false }))
    const rows = screen.getAllByRole('listitem').filter(row => row.classList.contains('db-source-row'))
    expect(rows.map(row => [row.getAttribute('data-status'), row.textContent])).toEqual([
      ['ok', '实现最小对照未变'],
      ['modified', '2026-11-11 10:42已修改'],
      ['deleted', '2026-11-12 09:10来源已删除'],
    ])
    expect(screen.getByRole('button', { name: '想法 · 2026-11-11 10:42' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '想法 · 2026-11-12 09:10' })).toBeNull()
    expect(screen.getByText('排除了 1 条')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在 dsh 里打开' }))
    await settle()
    expect(bridge.callsTo('conversations.openInDsh')).toEqual([{ id: CONVERSATION_ID }])
  })

  it('工具读过、已删除的来源只有类型和 ID：照样列出，标来源已删除，不能点（审查 S3-data-3）', async () => {
    const base = conversationDetail()
    const returned = { ref: { type: 'entry' as const, id: fid('ent', 9), updatedAt: 0 }, status: 'deleted' as const }
    await openPage(conversationBridge({ ...base, sources: [...base.sources, returned] }))
    // 它不是开对话时发送的：不算进「发送的材料」的条数和主列表，放在单独一组。
    const sent = screen.getByRole('region', { name: '发送的材料（3）' })
    fireEvent.click(within(sent).getByRole('button', { name: /^任务/ }))
    expect(within(sent).getAllByRole('listitem').filter(item => item.classList.contains('db-source-row'))).toHaveLength(3)
    const group = screen.getByRole('region', { name: '工具读过、现已删除的来源（1）' })
    const row = within(group).getAllByRole('listitem').find(item => item.classList.contains('db-source-row') && item.textContent === '想法来源已删除')
    expect(row?.getAttribute('data-status')).toBe('deleted')
    expect(within(row ?? document.body).queryByRole('button')).toBeNull()
  })

  it('只附加范围的对话：标题只算附加范围时的条目，工具读过、已删除的来源单独一组（审查 S3-data-3）', async () => {
    const base = conversationDetail({ summary: conversationSummary({ mode: 'scope-only' }) })
    const returned = { ref: { type: 'entry' as const, id: fid('ent', 9), updatedAt: 0 }, status: 'deleted' as const }
    await openPage(conversationBridge({ ...base, sources: [...base.sources, returned] }))
    expect(screen.getByRole('heading', { name: '附加范围时的材料（3）' })).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '工具读过、现已删除的来源（1）' })).getByText('想法')).toBeTruthy()
  })

  it('没有工具读过、已删除的来源时不显示这一组', async () => {
    await openPage(conversationBridge(conversationDetail()))
    expect(screen.getByRole('heading', { name: '发送的材料（3）' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: /工具读过/ })).toBeNull()
  })

  it('快照读不出来但工具读过、已删除的来源：单独列出，标来源已删除（审查 S3-data-3）', async () => {
    const returned = { ref: { type: 'entry' as const, id: fid('ent', 9), updatedAt: 0 }, status: 'deleted' as const }
    await openPage(conversationBridge(conversationDetail({ snapshot: null, sources: [returned] })))
    expect(screen.getByText('这段对话没有附加范围，没有材料快照。')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '工具读过、现已删除的来源（1）' })).toBeTruthy()
    const row = screen.getAllByRole('listitem').find(item => item.classList.contains('db-source-row'))
    expect(row?.getAttribute('data-status')).toBe('deleted')
    expect(row?.textContent).toBe('想法来源已删除')
    expect(within(row ?? document.body).queryByRole('button')).toBeNull()
  })

  it('快照里有截取掉的条目时列出未覆盖的条目；没有时不占一行', async () => {
    const base = conversationDetail()
    const snapshot = base.snapshot === null ? null : { ...base.snapshot, truncated: [ref('session', fid('wss', 1), { time: '2026-11-11 09:05' })] }
    await openPage(conversationBridge({ ...base, snapshot }))
    expect(screen.getByText('未覆盖 1 条（最新优先截取）')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '查看列表' }).at(-1) ?? document.body)
    expect(within(screen.getByRole('list', { name: '未覆盖的条目' })).getByText('专注 · 2026-11-11 09:05')).toBeTruthy()
    cleanup()
    disposeControllers()
    await openPage(conversationBridge(conversationDetail()))
    expect(screen.queryByText(/未覆盖/)).toBeNull()
  })

  it('所属的 profile 不在线：不发给别的 profile，说明属于哪个 profile、会话 ID 和开始时间', async () => {
    const offline = onlineStatus({ hosts: [host({ id: 'host-work', profile: 'work' })], activeHostId: 'host-work' })
    const bridge = conversationBridge(conversationDetail(), offline)
    await openPage(bridge)
    expect(screen.queryByRole('button', { name: '在 dsh 里打开' })).toBeNull()
    expect(screen.getByTestId('conversation-elsewhere').textContent)
      .toBe('这段对话属于 profile web，它现在不在线。可以在那个 dsh 里按会话 session-42（开始于 11-11 09:00）查找。')
  })

  it('停止 / 恢复共享范围；允许读取新增材料的开关默认关闭', async () => {
    const bridge = conversationBridge(conversationDetail())
    await openPage(bridge)
    expect(screen.getByText('这段 dsh 会话里的 daybook 工具可以读取这个范围。')).toBeTruthy()
    const include = screen.getByRole('checkbox', { name: '允许读取对话开始后新增的材料' })
    expect(include.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(include)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '停止共享范围' }))
    await settle()
    expect(bridge.callsTo('conversations.setSharing')).toEqual([
      { id: CONVERSATION_ID, sharing: true, includeNewMaterial: true },
      { id: CONVERSATION_ID, sharing: false },
    ])
    expect(screen.getByText('已停止共享范围')).toBeTruthy()
  })

  it('列出产生的建议和保存的记录；可以拒绝它的全部待确认建议', async () => {
    const pending = view(taskProposal('跑 30 分钟对照'))
    const created = view(blockProposal(TASK_ID, { status: 'created' }), { taskTitle: '实现最小对照' })
    const saved = entryView(entry({ body: '先定标准再实现是对的', sourceKind: 'ai_conversation', sourceRef: CONVERSATION_ID, taskId: TASK_ID }))
    const bridge = conversationBridge(conversationDetail({ proposals: [pending, created], savedEntries: [saved] }))
      .handle('proposals.rejectByConversation', () => ok({ rejected: 1 }))
    await openPage(bridge)
    // 待确认的拼成一块，已处理的在下面回到中性外观
    expect(screen.getByRole('heading', { name: '提出了 2 条行动建议' })).toBeTruthy()
    expect(screen.getByRole('list', { name: '待确认的建议（1）' })).toBeTruthy()
    expect(screen.getByRole('list', { name: '已处理的建议（1）' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /去待确认：.*跑 30 分钟对照/ })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '保存了 1 条想法' })).toBeTruthy()
    expect(screen.getByText('先定标准再实现是对的')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '拒绝全部待确认（1）' }))
    const dialog = screen.getByRole('alertdialog', { name: '拒绝这段对话的 1 条待确认建议？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '拒绝此对话的全部建议' }))
    await settle()
    expect(bridge.callsTo('proposals.rejectByConversation')).toEqual([{ conversationId: CONVERSATION_ID }])
  })

  it('删除前提示可以同时拒绝它产生的待确认建议；删除后回到任务页', async () => {
    const bridge = conversationBridge(conversationDetail({ proposals: [view(taskProposal('跑 30 分钟对照'))] }))
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: '对话记录更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话记录…' }))
    const dialog = screen.getByRole('alertdialog', { name: '删除这条对话记录？' })
    expect(within(dialog).getByText('它提出的建议里还有 1 条在待确认：')).toBeTruthy()
    expect(within(dialog).getByText('删除后不能撤销。')).toBeTruthy()
    // 默认焦点在「取消」；两个选择是单选，没选之前删除按钮不可用
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    const remove = within(dialog).getByRole('button', { name: '删除对话记录' })
    expect((remove as HTMLButtonElement).disabled).toBe(true)
    const keep = within(dialog).getByRole('radio', { name: /^删除，保留 1 条建议/ })
    keep.focus()
    fireEvent.keyDown(keep, { key: 'ArrowDown' })
    const reject = within(dialog).getByRole('radio', { name: /^删除并拒绝 1 条建议/ })
    expect(reject.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除对话记录并拒绝 1 条建议' }))
    await settle()
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: CONVERSATION_ID, rejectPending: true }])
    expect(controller.state.taskDialog?.id).toBe(TASK_ID)
    // 任务现在只是个 Sheet：必须真的离开已删除的记录页，不能只在它上面叠一层
    expect(controller.state.page.name).not.toBe('conversation')
    expect(screen.queryByRole('heading', { name: HEADING })).toBeNull()
    expect(screen.queryByRole('alertdialog', { name: '删除这条对话记录？' })).toBeNull()
  })

  it('删除任务范围的对话时有返回栈：回到来的那一页；记录已不存在时即使还有旧数据也不再显示整页旧内容', async () => {
    let removed = false
    const bridge = conversationBridge(conversationDetail())
      .handle('conversations.get', () => (removed ? fail('daybook/not-found') : ok(conversationDetail())))
      .handle('conversations.remove', () => {
        removed = true
        return ok({})
      })
    const { controller } = await mountMain(bridge, { name: 'proposals' })
    controller.jump({ name: 'conversation', id: CONVERSATION_ID }, '待确认')
    await settle()
    expect(controller.state.back).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '对话记录更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话记录…' }))
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这条对话记录？' })).getByRole('button', { name: '删除对话记录' }))
    await settle()
    expect(controller.state.page.name).toBe('proposals')
    expect(controller.state.back).toHaveLength(0)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('记录被删除后（读到 not-found）页面显示「已经删除了」，不保留旧数据的整页内容', async () => {
    let removed = false
    const bridge = conversationBridge(conversationDetail())
      .handle('conversations.get', () => (removed ? fail('daybook/not-found') : ok(conversationDetail())))
    const { controller } = await openPage(bridge)
    expect(screen.getByRole('heading', { name: HEADING })).toBeTruthy()
    removed = true
    act(() => {
      controller.bump(['conversations'])
    })
    await settle()
    expect(screen.queryByRole('heading', { name: HEADING })).toBeNull()
    expect(screen.getByText('这条对话记录已经删除了')).toBeTruthy()
  })

  it('来源任务已删除：删除对话记录后回到项目页，没有项目时回收件箱，不去打不开的任务页（审查 #39）', async () => {
    for (const [projectId, page] of [[PROJECT_ID, { name: 'project', id: PROJECT_ID }], [null, { name: 'inbox' }]] as const) {
      const base = conversationDetail({ summary: conversationSummary({ projectId }) })
      const detail = { ...base, sources: base.sources.map(source => (source.ref.type === 'task' ? { ...source, status: 'deleted' as const } : source)) }
      const { controller } = await openPage(conversationBridge(detail))
      fireEvent.click(screen.getByRole('button', { name: '对话记录更多操作' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '删除对话记录…' }))
      const dialog = screen.getByRole('alertdialog', { name: '删除这条对话记录？' })
      fireEvent.click(within(dialog).getByRole('button', { name: '删除对话记录' }))
      await settle()
      expect(controller.state.taskDialog).toBeNull()
      expect(controller.state.page).toEqual(page)
      cleanup()
      disposeControllers()
    }
  })

  it('未附加范围的 dsh 会话：没有快照，也没有共享开关', async () => {
    const summary = conversationSummary({ mode: 'unscoped', taskId: null, projectId: null, scopeLabel: 'dsh 会话' })
    await openPage(conversationBridge(conversationDetail({ summary, snapshot: null, sources: [], openingQuestion: '' })))
    expect(screen.getByText('未附加范围')).toBeTruthy()
    expect(screen.getByText('这段对话没有附加范围，没有材料快照。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '停止共享范围' })).toBeNull()
  })
})

describe('在 dsh 里打开与建议行（V0.1.2 spec 5.13）', () => {
  it('dsh 没有运行：页头的「在 dsh 里打开」是不可用的按钮，点了弹说明浮层，写明这段对话属于哪个 profile、会话和开始时间', async () => {
    const bridge = conversationBridge(conversationDetail(), status()).handle('app.openDsh', () => ok({ opened: false, navigated: false }))
    await openPage(bridge)
    const button = screen.getByRole('button', { name: /^在 dsh 里打开/ })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(button)
    const why = screen.getByRole('dialog', { name: 'dsh 没有运行' })
    expect(within(why).getByText('这段对话属于 web · 会话 session-42 · 11-11 09:00 开始')).toBeTruthy()
    fireEvent.click(within(why).getByRole('button', { name: '打开 dsh' }))
    await settle()
    expect(bridge.callsTo('app.openDsh')).toEqual([{ target: 'app' }])
    expect(bridge.callsTo('conversations.openInDsh')).toEqual([])
  })

  it('dsh 没有运行时点开「在 dsh 里打开」的说明浮层，之后 dsh 连上、再退出：浮层不会自己弹出来抢焦点', async () => {
    const bridge = conversationBridge(conversationDetail(), status())
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: /^在 dsh 里打开/ }))
    expect(screen.getByRole('dialog', { name: 'dsh 没有运行' })).toBeTruthy()
    bridge.handle('app.status', () => ok(onlineStatus()))
    await act(controller.refreshStatus.bind(controller))
    await settle()
    expect(screen.queryByRole('dialog', { name: 'dsh 没有运行' })).toBeNull()
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    bridge.handle('app.status', () => ok(status()))
    await act(controller.refreshStatus.bind(controller))
    await settle()
    expect(screen.queryByRole('dialog', { name: 'dsh 没有运行' })).toBeNull()
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('建议行：待确认的去待确认页，已创建的直接打开创建出来的对象，已拒绝的去「已处理」', async () => {
    const pending = view(taskProposal('跑 30 分钟对照'))
    const created = view(taskProposal('整理对照结果', { status: 'created', result: [{ type: 'task', id: TASK_ID }] }))
    const rejected = view(taskProposal('不要的建议', { status: 'rejected' }))
    const bridge = conversationBridge(conversationDetail({ proposals: [pending, created, rejected] }))
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: /^去待确认：/ }))
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'pending' })
    expect(controller.state.back.at(-1)?.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
    controller.goBack()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /^在「已处理」里查看：/ }))
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'processed' })
    controller.goBack()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /^打开.*整理对照结果/ }))
    await settle()
    expect(controller.state.taskDialog?.id ?? (controller.state.page.name === 'task' ? controller.state.page.id : null)).toBe(TASK_ID)
  })

  it('项目时间线里的对话：元信息行写类别、时刻和状态，下一行是普通链接，「在 dsh 里打开」是图标按钮', async () => {
    const summary = conversationSummary({ mode: 'scope-only', sharing: false, taskId: null, projectId: PROJECT_ID, scopeLabel: '项目「方案验证」' })
    const bridge = conversationBridge(conversationDetail({ summary }))
      .handle('projects.get', () => ok({
        project: project({ id: PROJECT_ID, name: '方案验证' }),
        tasks: [],
        timeline: [{ kind: 'conversation', at: summary.startedAt, conversation: summary }],
        duplicateName: false, planned: { count: 0, durationMs: 0 },
      }))
    const { controller } = await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    fireEvent.click(screen.getByRole('button', { name: /时间线/, expanded: false }))
    await settle()
    const item = document.querySelector('.db-tl-item.db-coach-tl')
    expect(item?.querySelector('.db-tl-meta')?.textContent).toMatch(/^对话.*只附加范围/)
    const link = within(item as HTMLElement).getByRole('button', { name: '项目「方案验证」' })
    expect(link.className).toBe('db-tl-link')
    expect(within(item as HTMLElement).getByRole('button', { name: '在 dsh 里打开对话：项目「方案验证」' })).toBeTruthy()
    fireEvent.click(link)
    await settle()
    expect(controller.state.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
    expect(controller.state.back.at(-1)?.label).toBe('时间线')
  })
})

describe('没开成、正在开、结果不明（design-spec 10.3 第 7 步）', () => {
  it('没开成：说明原因，提供重试、放弃、在 dsh 中查看；放弃删除记录', async () => {
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting' }) }))
    const { controller } = await openPage(bridge)
    expect(screen.getAllByText('没开成').length).toBeGreaterThan(0)
    expect(screen.getByText('第一条消息没有发出去，对话没有开成。可以重试，或放弃这条记录。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '在 dsh 里查看' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '停止共享范围' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '放弃这次对话？' })).getByRole('button', { name: '放弃' }))
    await settle()
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: CONVERSATION_ID, rejectPending: false }])
    expect(screen.getByText('已放弃这次对话')).toBeTruthy()
    expect(controller.state.taskDialog?.id).toBe(TASK_ID)
    expect(controller.state.page.name).not.toBe('conversation')
  })

  it('重试：按原来的范围、问题和排除项重新打开预览；已绑定 dsh 会话的按原记录重试（retryOf），不另开一条、不删记录', async () => {
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting' }) }))
      .handle('materials.preview', () => ok(preview()))
      .handle('conversations.start', () => ok({ conversationId: CONVERSATION_ID, sessionId: 'session-42' }))
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '和教练聊 · 范围：任务「实现最小对照」' })
    const question = within(panel).getByRole('textbox', { name: '开场问题（可选）' })
    expect(question instanceof HTMLTextAreaElement ? question.value : null).toBe('我总觉得推进不顺，想理一下卡在哪。')
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual([ENTRY_2])
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => [params.scope, params.exclusions, params.question, params.retryOf])).toEqual([
      [{ kind: 'task', taskId: TASK_ID }, [ENTRY_2], '我总觉得推进不顺，想理一下卡在哪。', CONVERSATION_ID],
    ])
    expect(bridge.callsTo('conversations.remove')).toEqual([])
    expect(controller.state.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
  })

  it('重试一条还没绑定 dsh 会话的记录：新开一段，开成后删掉没开成的那条，转到新的对话记录', async () => {
    const next = fid('cnv', 2)
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting', dshSessionId: null }) }))
      .handle('materials.preview', () => ok(preview()))
      .handle('conversations.start', () => ok({ conversationId: next, sessionId: 'session-43' }))
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '和教练聊 · 范围：任务「实现最小对照」' })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.retryOf)).toEqual([undefined])
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: CONVERSATION_ID, rejectPending: false }])
    expect(controller.state.page).toEqual({ name: 'conversation', id: next })
  })

  it('请求还在路上时显示「正在开」，不给重试', async () => {
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting' }) }))
    const { controller } = await openPage(bridge)
    act(() => {
      // 这条记录是这次请求建的：同一个任务，开始时间不早于请求发出的时刻。
      controller.store.update(s => ({ ...s, coachStarts: [{ seq: 1, scope: { kind: 'task', taskId: TASK_ID }, sentAt: at('2026-11-11', '09:00') }] }))
    })
    expect(screen.getByText('正在 dsh 里开这段对话…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('结果不明：说明材料可能已经发出，提供在 dsh 中查看', async () => {
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'unknown' }) }))
    await openPage(bridge)
    expect(screen.getByText('开对话时超时或连接断开，结果不明：材料可能已经发出，请在 dsh 里查看。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '在 dsh 里查看' }))
    await settle()
    expect(bridge.callsTo('conversations.openInDsh')).toEqual([{ id: CONVERSATION_ID }])
  })
})

describe('任务页时间线上的对话（X-06、5.5）', () => {
  it('「对话 · 范围」带状态标记，点开进对话记录页；有会话时可以在 dsh 里打开', async () => {
    const summary = conversationSummary({ status: 'unknown', mode: 'scope-only' })
    const bridge = conversationBridge(conversationDetail({ summary }))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照' }), { conversations: [summary] })))
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
    expect(screen.getByText('结果不明')).toBeTruthy()
    expect(screen.getByText('只附加范围')).toBeTruthy()
    expect(screen.getByRole('button', { name: '在 dsh 里打开对话：任务「实现最小对照」' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '对话 · 任务「实现最小对照」' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
  })
})

describe('另开一段对话时，之前没开成的记录不当成正在开（design-spec 10.3 第 7 步）', () => {
  /**
   * 任务页的假主进程：任务的对话列表可变；开对话请求先挂着，测试里让它建出记录、再给出结果。
   * mainBridge 的 now 是 NOW：这次请求建的记录开始时间不早于 NOW。
   */
  type StartResult = IpcResult<AppResult<'conversations.start'>>

  function startingBridge(initial: ConversationSummary[]): {
    bridge: FakeBridge
    conversations: ConversationSummary[]
    finish: (result: StartResult) => void
  } {
    const conversations = [...initial]
    let pending: ((result: StartResult) => void) | null = null
    const bridge = mainBridge()
      .handle('app.status', () => ok(onlineStatus()))
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照' }), { conversations: [...conversations] })))
      .handle('materials.preview', () => ok(preview()))
      .handle('conversations.start', () => new Promise<StartResult>((resolve) => {
        pending = resolve
      }))
    return {
      bridge,
      conversations,
      finish: (result) => {
        pending?.(result)
      },
    }
  }

  it('请求在路上时，之前没开成的那条仍是「没开成」；这次请求建的才是「正在开」；失败后它也变成「没开成」', async () => {
    const old = conversationSummary({ id: fid('cnv', 7), status: 'starting', startedAt: at('2026-11-11', '09:00') })
    const { bridge, conversations, finish } = startingBridge([old])
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
    expect(screen.getAllByText('没开成')).toHaveLength(1)
    // 任务头上的「和教练聊」换成了「商量一下」（V0.1.9）；面板经总控打开，对话记录页的「重试」走的就是它
    act(() => {
      controller.openCoach({ scope: { kind: 'task', taskId: TASK_ID }, label: '实现最小对照' })
    })
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '和教练聊 · 范围：任务「实现最小对照」' })).getByRole('button', { name: '开始对话' }))
    await settle()
    // 主进程建好了这次的记录（还在开），通知数据变了：旧的那条照样是「没开成」，新的是「正在开」。
    conversations.push(conversationSummary({ id: fid('cnv', 8), status: 'starting', startedAt: NOW }))
    bridge.emit('data.changed', { kinds: ['conversations'] })
    await settle()
    expect(screen.getAllByText('没开成')).toHaveLength(1)
    expect(screen.getAllByText('正在开')).toHaveLength(1)
    finish(fail('daybook/coach/prompt-failed'))
    await settle()
    expect(screen.queryByText('正在开')).toBeNull()
    expect(screen.getAllByText('没开成')).toHaveLength(2)
  })
})

describe('重试又没开成（design-spec 10.3 第 7 步）', () => {
  it('按原记录重试又没开成：还是那一条记录（不另留一条）；在面板里再试接着按它重试，开成后不删任何记录', async () => {
    let attempts = 0
    const conversations: ConversationSummary[] = [conversationSummary({ status: 'starting' })]
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting' }) }))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照' }), { conversations: [...conversations] })))
      .handle('materials.preview', () => ok(preview()))
      .handle('conversations.start', () => {
        attempts += 1
        // 第一条消息又没发出去：主进程保留同一条记录（仍是 starting、仍绑着那个 dsh 会话）
        if (attempts === 1) return fail('daybook/coach/prompt-failed')
        return ok({ conversationId: CONVERSATION_ID, sessionId: 'session-42' })
      })
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '和教练聊 · 范围：任务「实现最小对照」' })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByText(/这次没开成，对话记录保留在任务或项目页的相关对话里/)).toBeTruthy()
    expect(controller.state.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.retryOf)).toEqual([CONVERSATION_ID, CONVERSATION_ID])
    expect(bridge.callsTo('conversations.remove')).toEqual([])
    expect(controller.state.page).toEqual({ name: 'conversation', id: CONVERSATION_ID })
  })

  it('没绑定会话的记录重试时留下了新的没开成的记录：删掉原来那条、转到新的；再试时按新的那条重试，不再删', async () => {
    const retried = fid('cnv', 2)
    const conversations: ConversationSummary[] = [conversationSummary({ status: 'starting', dshSessionId: null })]
    let attempts = 0
    const bridge = conversationBridge(conversationDetail({ summary: conversationSummary({ status: 'starting', dshSessionId: null }) }))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID, title: '实现最小对照' }), { conversations: [...conversations] })))
      .handle('materials.preview', () => ok(preview()))
      .handle('conversations.start', () => {
        attempts += 1
        if (attempts === 1) {
          // 第一条消息没发出去：主进程留下这次的记录（已绑定会话，仍是 starting）。
          conversations.push(conversationSummary({ id: retried, status: 'starting', startedAt: NOW, dshSessionId: 'session-43' }))
          return fail('daybook/coach/prompt-failed')
        }
        return ok({ conversationId: retried, sessionId: 'session-43' })
      })
    const { controller } = await openPage(bridge)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '和教练聊 · 范围：任务「实现最小对照」' })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByText(/这次没开成，对话记录保留在任务或项目页的相关对话里/)).toBeTruthy()
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: CONVERSATION_ID, rejectPending: false }])
    expect(controller.state.page).toEqual({ name: 'conversation', id: retried })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.retryOf)).toEqual([undefined, retried])
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: CONVERSATION_ID, rejectPending: false }])
    expect(controller.state.page).toEqual({ name: 'conversation', id: retried })
  })
})
