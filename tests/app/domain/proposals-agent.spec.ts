// 外部 Agent（MCP）的写入在领域层的落点（V0.1.4 design-spec 4.1–4.4）：proposeFromAgent 的来源记录、幂等键、待确认上限、
// 逐条拒绝；四种新建议的现算标记、待确认页的显示字段和确认时调的领域方法（红线 1–3）。真实的临时库。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentDraft } from '../../../src/app/main/domain/ai-tools.ts'
import { tAi } from '../../../src/app/main/domain/ai/strings.ts'
import type { McpAgent } from '../../../src/shared/mcp.ts'
import type { ConfirmOutcome, ProposalFields, ProposalView } from '../../../src/shared/types.ts'
import { call, CALLER, createAiEnv, seed, type AiEnv, type Seed } from './ai/helpers.ts'
import { at, count, expectError, MINUTE, SHANGHAI } from './helpers.ts'

let env: AiEnv
let data: Seed

beforeEach(() => {
  env = createAiEnv()
  data = seed(env)
})

afterEach(() => {
  env.close()
})

const local = (time: string, date = '2026-11-11'): number => at(SHANGHAI, date, time)

type Draft = Omit<AgentDraft, 'index' | 'dependsOnIndex' | 'reason'> & { dependsOnIndex?: number | null; reason?: string }

function submit(drafts: Draft[], agent: McpAgent = 'claude-code') {
  return env.ai.tools.proposeFromAgent({
    agent,
    drafts: drafts.map((draft, index) => ({ index, data: draft.data, dependsOnIndex: draft.dependsOnIndex ?? null, reason: draft.reason ?? '' })),
  })
}

/** 提交一条并返回建议 ID（必须是 pending）。 */
function submitOne(data: ProposalFields): string {
  const result = submit([{ data }]).results[0]
  if (result?.status !== 'pending') throw new Error(`expected pending, got ${JSON.stringify(result)}`)
  return result.id
}

function view(id: string): ProposalView {
  return env.ai.proposals.view(id)
}

function confirmOne(id: string, extra: { acceptOverlap?: boolean } = {}): ConfirmOutcome {
  const outcomes = env.ai.proposals.confirm({ items: [{ id, ...extra }] })
  expect(outcomes).toHaveLength(1)
  return outcomes[0]!
}

function failure(outcome: ConfirmOutcome): string {
  return outcome.ok ? 'ok' : outcome.error.code
}

const task = (title: string, extra: Partial<Extract<ProposalFields, { kind: 'create_task' }>['fields']> = {}): ProposalFields => ({
  kind: 'create_task', fields: { title, description: '', projectId: null, dueDate: null, estimateMinutes: null, ...extra },
})

describe('proposeFromAgent：来源记录与提交（4.1、4.3）', () => {
  it('每个 Agent 每天一条 unscoped 对话记录：会话 ID mcp:<agent>:<日期>，host_profile 是显示名；来源标签是 Agent 名，没有「无范围来源」', () => {
    const first = submit([{ data: task('整理周报') }])
    expect(first.results).toMatchObject([{ index: 0, status: 'pending', problems: [] }])
    const row = env.db.prepare('SELECT mode, status, dsh_session_id, host_profile, started_at FROM conversations WHERE id = ?').get(first.conversationId)
    expect(row).toEqual({ mode: 'unscoped', status: 'active', dsh_session_id: 'mcp:claude-code:2026-11-11', host_profile: 'Claude Code', started_at: env.clock.now })
    const id = first.results[0]?.status === 'pending' ? first.results[0].id : ''
    const shown = view(id)
    expect(shown.flags).toEqual([])
    expect(shown.originLabel).toBe(tAi('zh', 'origin.agent', { agent: 'Claude Code', time: '2026-11-11 09:10' }))
    expect(shown.proposal).toMatchObject({ origin: 'conversation', originId: first.conversationId, status: 'pending' })
    // 幂等键：mcp:<agent>:<日期>:<callId>:<序号>，callId 每次调用随机
    const key = env.db.prepare('SELECT idempotency_key FROM proposals WHERE id = ?').get(id)?.['idempotency_key']
    expect(key).toMatch(/^mcp:claude-code:2026-11-11:[0-9a-f]{16}:0$/)
    expect(env.arrived).toEqual([{ count: 1, origin: 'conversation' }])

    // 同一天同一个 Agent、相同参数再交一次：同一条记录，两组建议（客户端重发会多出一份，用户能看到）
    env.clock.now += 5 * MINUTE
    const second = submit([{ data: task('整理周报') }])
    expect(second.conversationId).toBe(first.conversationId)
    expect(second.results[0]).toMatchObject({ status: 'pending' })
    expect(second.results[0]).not.toMatchObject({ id })
    expect(count(env.db, 'proposals', "origin_id = ? AND status = 'pending'", first.conversationId ?? '')).toBe(2)

    // 别的 Agent、第二天：各自一条新记录
    const codex = submit([{ data: task('另一个') }], 'codex')
    expect(codex.conversationId).not.toBe(first.conversationId)
    env.clock.now = local('08:00', '2026-11-12')
    const nextDay = submit([{ data: task('第二天') }])
    expect(nextDay.conversationId).not.toBe(first.conversationId)
    expect(env.db.prepare('SELECT dsh_session_id FROM conversations WHERE id = ?').get(nextDay.conversationId)?.['dsh_session_id'])
      .toBe('mcp:claude-code:2026-11-12')
    env.locale.value = 'en'
    expect(view(id).originLabel).toBe(tAi('en', 'origin.agent', { agent: 'Claude Code', time: '2026-11-11 09:10' }))
  })

  it('待确认页：不同调用最新在前，同一次调用（同一毫秒）内按提交顺序，新任务排在依赖它的时间块前面（审查 #111）', () => {
    const named = (id: string): string => {
      const fields = view(id).proposal.data.fields as { title?: string; body?: string }
      return fields.title ?? fields.body ?? view(id).proposal.kind
    }
    const first = submit([{ data: task('旧一') }, { data: task('旧二') }])
    expect(first.results).toHaveLength(2)
    env.clock.now += 5 * MINUTE
    // 一次调用提交「第1步（带时间块）、第2步、第3步」：时间块依赖第 1 步的新任务
    const batch = submit([
      { data: task('第1步') },
      { data: { kind: 'create_time_block', fields: { taskId: null, startAt: local('16:00'), endAt: local('17:00'), tz: SHANGHAI, note: '' } }, dependsOnIndex: 0 },
      { data: task('第2步') },
      { data: task('第3步') },
    ])
    expect(batch.results.every(r => r.status === 'pending')).toBe(true)
    const order = env.ai.proposals.list({ tab: 'pending' }).map(item => named(item.proposal.id))
    expect(order).toEqual(['第1步', 'create_time_block', '第2步', '第3步', '旧一', '旧二'])
  })

  it('一条不合格只拒这一条：备注过长、标题过长、依赖被拒的新任务；别的照常提交', () => {
    const result = submit([
      { data: { kind: 'update_time_block', fields: { blockId: data.busy, note: 'x'.repeat(4001) } } },
      { data: task('x'.repeat(201)) },
      { data: { kind: 'create_time_block', fields: { taskId: null, startAt: local('13:00'), endAt: local('14:00'), tz: SHANGHAI, note: '' } }, dependsOnIndex: 1 },
      { data: task('正常的一条') },
    ])
    expect(result.results.map(r => r.status)).toEqual(['rejected-invalid', 'rejected-invalid', 'rejected-invalid', 'pending'])
    expect(result.results[0]?.problems).toEqual(['The note is too long.'])
    expect(result.results[1]?.problems).toEqual(['The title is too long.'])
    expect(result.results[2]?.problems[0]).toMatch(/new task for this time block was not submitted/)
    expect(result.created).toBe(1)
    // 全部被拒时不建对话记录
    const before = count(env.db, 'conversations')
    expect(submit([{ data: { kind: 'update_time_block', fields: { blockId: data.busy, note: 'x'.repeat(4001) } } }]).conversationId).toBeNull()
    expect(count(env.db, 'conversations')).toBe(before)
  })

  it('Agent 记录最多 200 条待确认（dsh 会话的 50 条上限不适用）；超出时整批不写', () => {
    for (let batch = 0; batch < 4; batch++) {
      expect(submit(Array.from({ length: 50 }, (_, n) => ({ data: task(`任务 ${batch}-${n}`) }))).created).toBe(50)
    }
    expectError(() => submit([{ data: task('第 201 条') }]), 'daybook/proposal/pending-limit', '200')
    expect(count(env.db, 'proposals', "status = 'pending'")).toBe(200)
  })

  it('dsh 侧 daybook_propose 的行为不变：传新四种报参数错误', () => {
    for (const type of ['update_task', 'set_task_status', 'update_time_block', 'add_focus_session']) {
      expectError(() => env.ai.tools.propose(call({ proposals: [{ type, taskId: data.a.task, sourceIds: [] }] }, ['session-plain']), CALLER),
        'daybook/invalid-params', 'proposals[0].type must be create_task, create_time_block or save_entry.')
    }
  })

  it('Agent 的对话记录不能「在 dsh 里打开」；新四种在待确认页不能编辑', async () => {
    const id = submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'doing' } })
    const conversationId = view(id).proposal.originId
    await expect(env.ai.conversations.openInDsh({ id: conversationId })).rejects.toMatchObject({ code: 'daybook/invalid-params' })
    expect(env.dsh.opened).toEqual([])
    expectError(() => env.ai.proposals.edit({ id, data: { kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'done' } } }),
      'daybook/invalid-params')
    // 「拒绝此对话的全部建议」对 Agent 记录照样可用
    expect(env.ai.proposals.rejectByConversation({ conversationId })).toEqual({ rejected: 1 })
  })
})

describe('确认新四种建议（4.2）', () => {
  it('新建任务带截止时刻；带时间安排的块依赖它，一起确认', () => {
    const result = submit([
      { data: task('写摘要', { dueDate: '2026-11-20', dueTime: '14:30', estimateMinutes: 45 }) },
      { data: { kind: 'create_time_block', fields: { taskId: null, startAt: local('13:00'), endAt: local('14:00'), tz: SHANGHAI, note: '' } }, dependsOnIndex: 0 },
    ])
    const [taskP, blockP] = result.results.map(r => (r.status === 'pending' ? r.id : '')) as [string, string]
    expect(view(blockP).proposal.dependsOn).toBe(taskP)
    const outcomes = env.ai.proposals.confirm({ items: [{ id: taskP, onlyWithBlock: true }, { id: blockP }] })
    expect(outcomes.map(o => o.ok)).toEqual([true, true])
    const created = outcomes[1]?.ok === true ? outcomes[1].result : []
    expect(created.map(r => r.type)).toEqual(['task', 'block'])
    expect(env.s.tasks.find(created[0]!.id)).toMatchObject({ title: '写摘要', dueDate: '2026-11-20', dueTime: '14:30', estimateMinutes: 45, source: 'ai', proposalId: taskP })
    expect(env.s.blocks.find(created[1]!.id)).toMatchObject({ taskId: created[0]!.id, source: 'ai', proposalId: blockP })
    // 截止时刻没有截止日期：内容不完整
    expect(view(submitOne(task('没日期', { dueTime: '09:00' }))).flags).toContain('invalid')
  })

  it('补记专注：建出已结束的会话，带 proposal_id；不关联计划块、不改任务状态（红线 2）；日历和任务详情能看出是 AI 补记', () => {
    const before = env.s.tasks.find(data.a.task2)?.status
    const id = submitOne({ kind: 'add_focus_session', fields: { taskId: data.a.task2, title: '', startAt: local('07:00'), endAt: local('08:00'), tz: SHANGHAI } })
    expect(view(id)).toMatchObject({ flags: [], taskTitle: '甲任务二' })
    const outcome = confirmOne(id)
    expect(outcome.ok).toBe(true)
    const sessionId = outcome.ok ? outcome.result[0]?.id ?? '' : ''
    expect(outcome.ok && outcome.result).toEqual([{ type: 'session', id: sessionId }])
    const { session } = env.s.sessions.detail({ id: sessionId })
    expect(session).toMatchObject({ taskId: data.a.task2, blockId: null, status: 'ended', startedAt: local('07:00'), endedAt: local('08:00'), proposalId: id })
    expect(env.s.tasks.find(data.a.task2)?.status).toBe(before)
    expect(env.s.sessions.range({ from: local('00:00'), to: local('23:59') }).find(iv => iv.sessionId === sessionId)).toMatchObject({ proposalId: id })
    expect(env.s.tasks.detail({ id: data.a.task2 }).sessions.find(s => s.id === sessionId)).toMatchObject({ proposalId: id })
    // 用户自己记的会话没有这个字段
    expect(env.s.sessions.detail({ id: data.a.session }).session).not.toHaveProperty('proposalId')
    expect(view(id).taskTitle).toBe('甲任务二')

    // 没有任务的专注带名字
    const named = submitOne({ kind: 'add_focus_session', fields: { taskId: null, title: '读论文', startAt: local('05:00'), endAt: local('06:00'), tz: SHANGHAI } })
    const namedOutcome = confirmOne(named)
    const namedId = namedOutcome.ok ? namedOutcome.result[0]?.id ?? '' : ''
    expect(env.s.sessions.detail({ id: namedId }).session).toMatchObject({ taskId: null, focusTitle: '读论文', proposalId: named })
  })

  it('补记专注：结束晚于现在标「内容不完整」并说明原因，确认时报 session/invalid-range；任务已归档是「目标已变化」', () => {
    const result = submit([
      { data: { kind: 'add_focus_session', fields: { taskId: data.a.task2, title: '', startAt: local('09:00'), endAt: local('12:00'), tz: SHANGHAI } } },
      { data: { kind: 'add_focus_session', fields: { taskId: data.a.archivedTask, title: '', startAt: local('06:00'), endAt: local('07:00'), tz: SHANGHAI } } },
    ])
    const [future, archived] = result.results
    expect(future?.problems).toEqual([tAi('zh', 'tool.problem.focusRange')])
    expect(archived?.problems).toEqual([tAi('zh', 'tool.problem.targetChanged')])
    const futureId = future?.status === 'pending' ? future.id : ''
    expect(view(futureId).flags).toContain('invalid')
    expect(failure(confirmOne(futureId))).toBe('daybook/session/invalid-range')
    expect(view(futureId).proposal.status).toBe('pending')
    expect(count(env.db, 'work_sessions', 'proposal_id IS NOT NULL')).toBe(0)
  })

  it('补记专注：超过 24 小时是「内容不完整」；和已有会话重叠是「需要决定」，选「仍然创建」才补记（审查 #28）', () => {
    const result = submit([
      { data: { kind: 'add_focus_session', fields: { taskId: data.a.task2, title: '', startAt: local('00:00', '2026-11-01'), endAt: local('00:00', '2026-11-11'), tz: SHANGHAI } } },
      { data: { kind: 'add_focus_session', fields: { taskId: data.a.task2, title: '', startAt: local('08:30'), endAt: local('09:02'), tz: SHANGHAI } } },
    ])
    const [tooLong, overlapping] = result.results.map(r => (r.status === 'pending' ? r.id : ''))
    expect(result.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.focusRange')])
    expect(view(tooLong!).flags).toEqual(['invalid'])
    expect(failure(confirmOne(tooLong!))).toBe('daybook/session/invalid-range')
    expect(result.results[1]?.problems).toEqual([tAi('zh', 'tool.problem.focusOverlap')])
    expect(view(overlapping!)).toMatchObject({ flags: ['needs-decision'], overlaps: [] })
    expect(failure(confirmOne(overlapping!))).toBe('daybook/proposal/needs-decision')
    expect(count(env.db, 'work_sessions', 'proposal_id IS NOT NULL')).toBe(0)
    expect(confirmOne(overlapping!, { acceptOverlap: true }).ok).toBe(true)
    expect(count(env.db, 'work_sessions', 'proposal_id IS NOT NULL')).toBe(1)
  })

  it('补记独立专注归项目：确认后会话挂到项目；关联了任务时项目不存；项目归档后是「目标已变化」，整条不补记', () => {
    const focus = (fields: Partial<Extract<ProposalFields, { kind: 'add_focus_session' }>['fields']>): ProposalFields => ({
      kind: 'add_focus_session', fields: { taskId: null, title: '', startAt: local('07:00'), endAt: local('08:00'), tz: SHANGHAI, ...fields },
    })
    const id = submitOne(focus({ title: '读论文', projectId: data.a.project }))
    expect(view(id)).toMatchObject({ flags: [], proposal: { data: { fields: { projectId: data.a.project } } } })
    const outcome = confirmOne(id)
    expect(outcome.ok && env.s.sessions.detail({ id: outcome.result[0]!.id })).toMatchObject({ session: { taskId: null, projectId: data.a.project }, projectName: '项目甲' })
    const onTask = submitOne(focus({ taskId: data.a.task2, projectId: data.b.project, startAt: local('06:00'), endAt: local('06:30') }))
    expect(view(onTask).proposal.data.fields).not.toHaveProperty('projectId')

    const late = submitOne(focus({ projectId: data.b.project, startAt: local('05:00'), endAt: local('05:30') }))
    env.s.projects.archive({ id: data.b.project })
    expect(view(late).flags).toEqual(['target-changed'])
    const before = count(env.db, 'work_sessions')
    expect(failure(confirmOne(late))).toBe('daybook/proposal/target-changed')
    expect(count(env.db, 'work_sessions')).toBe(before)
    expect(view(late).proposal.status).toBe('pending')
  })

  it('日常块：和任务块一起批量确认，过去的时间也建；重叠、跨午夜、空标题、项目归档照旧拦', () => {
    const routine = (title: string, from: number, to: number, projectId: string | null = null): ProposalFields => ({
      kind: 'create_time_block', fields: { taskId: null, startAt: from, endAt: to, tz: SHANGHAI, note: '', routine: { title, projectId } },
    })
    const batch = submit([
      { data: routine('晨跑', local('06:30'), local('07:00'), data.a.project) },
      { data: task('昨天写的初稿') },
      { data: { kind: 'create_time_block', fields: { taskId: null, startAt: local('14:00', '2026-11-10'), endAt: local('15:00', '2026-11-10'), tz: SHANGHAI, note: '' } }, dependsOnIndex: 1 },
    ])
    expect(batch.results.map(r => r.problems)).toEqual([[tAi('zh', 'tool.problem.inPast')], [], [tAi('zh', 'tool.problem.inPast')]])
    const ids = batch.results.map(r => (r.status === 'pending' ? r.id : ''))
    expect(view(ids[0]!)).toMatchObject({ flags: ['in-past'], taskTitle: null })
    const outcomes = env.ai.proposals.confirm({ items: ids.map(id => ({ id })) })
    expect(outcomes.map(o => o.ok)).toEqual([true, true, true])
    const first = outcomes[0]!
    expect(first.ok && env.s.blocks.find(first.result[0]!.id)).toMatchObject({ kind: 'routine', taskId: null, title: '晨跑', projectId: data.a.project, source: 'ai', proposalId: ids[0] })

    const overlapping = submitOne(routine('撞上任务块', local('10:30'), local('11:30')))
    expect(view(overlapping).flags).toEqual(['needs-decision'])
    expect(failure(confirmOne(overlapping))).toBe('daybook/proposal/needs-decision')
    expect(confirmOne(overlapping, { acceptOverlap: true }).ok).toBe(true)
    const midnight = submitOne(routine('通宵', local('23:00'), local('01:00', '2026-11-12')))
    expect(view(midnight).flags).toEqual(['crosses-midnight'])
    expect(failure(confirmOne(midnight))).toBe('daybook/block/crosses-midnight')
    const untitled = submitOne(routine('  ', local('20:00'), local('20:30')))
    expect(view(untitled).flags).toEqual(['invalid'])
    expect(confirmOne(untitled).ok).toBe(false)
    const archived = submitOne(routine('买菜', local('21:00'), local('21:30'), data.b.project))
    env.s.projects.archive({ id: data.b.project })
    expect(view(archived).flags).toEqual(['target-changed'])
    expect(failure(confirmOne(archived))).toBe('daybook/proposal/target-changed')
    // 改成别的项目就能确认；编辑后仍是日常块
    const edited = env.ai.proposals.edit({ id: archived, data: routine('买菜和水果', local('21:00'), local('21:30'), data.a.project) })
    expect(edited).toMatchObject({ flags: [], proposal: { data: { fields: { taskId: null, routine: { title: '买菜和水果', projectId: data.a.project } } } } })
    expect(confirmOne(archived).ok).toBe(true)
  })

  it('标题过长的日常块只拒这一条；旧建议（没有 routine、projectId）照常读取和确认', () => {
    const tooLong = submit([{ data: { kind: 'create_time_block', fields: { taskId: null, startAt: local('12:00'), endAt: local('13:00'), tz: SHANGHAI, note: '', routine: { title: 'x'.repeat(201), projectId: null } } } }])
    expect(tooLong.results[0]?.status).toBe('rejected-invalid')

    const blockId = submitOne({ kind: 'create_time_block', fields: { taskId: data.a.task2, startAt: local('12:00'), endAt: local('13:00'), tz: SHANGHAI, note: '' } })
    const focusId = submitOne({ kind: 'add_focus_session', fields: { taskId: null, title: '散步', startAt: local('06:00'), endAt: local('06:30'), tz: SHANGHAI } })
    const stored = (id: string): unknown => JSON.parse(String(env.db.prepare('SELECT fields_json FROM proposals WHERE id = ?').get(id)?.['fields_json']))
    // V0.1.6 存下来的样子：没有新键
    expect(Object.keys(stored(blockId) as object).sort()).toEqual(['endAt', 'note', 'startAt', 'taskId', 'tz'])
    expect(Object.keys(stored(focusId) as object).sort()).toEqual(['endAt', 'startAt', 'taskId', 'title', 'tz'])
    for (const id of [blockId, focusId]) {
      expect(view(id).flags).toEqual([])
      expect(confirmOne(id).ok).toBe(true)
    }
  })

  it('改任务：标题、截止日期与时刻、清空预计；说明不变；待确认页带任务名', () => {
    env.s.tasks.update({ id: data.a.task2, estimateMinutes: 30, description: '用户写的说明' })
    const id = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { title: '甲任务二（改）', dueDate: '2026-11-20', dueTime: '14:00', estimateMinutes: null } } })
    expect(view(id)).toMatchObject({ flags: [], taskTitle: '甲任务二' })
    const outcome = confirmOne(id)
    // 红线 1：被改字段的原值随结果存下来（任务本身不带 AI 改动的标记）；没改的字段不在里面
    expect(outcome.ok && outcome.result).toEqual([{
      type: 'task',
      id: data.a.task2,
      before: { title: '甲任务二', dueDate: null, dueTime: null, estimateMinutes: 30 },
    }])
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({
      title: '甲任务二（改）', dueDate: '2026-11-20', dueTime: '14:00', estimateMinutes: null, description: '用户写的说明', source: 'user',
    })
    // 已处理页：结果指向被改的任务
    const processed = env.ai.proposals.list({ tab: 'processed' }).find(v => v.proposal.id === id)
    expect(processed).toMatchObject({ taskTitle: '甲任务二（改）', proposal: { status: 'created', result: [{ type: 'task', id: data.a.task2, before: { title: '甲任务二' } }] } })
  })

  it('连带清掉的字段也记进 before：清截止日期时的截止时刻、重新打开时的完成时间（红线 1，审查 #31）', () => {
    env.s.tasks.update({ id: data.a.task2, dueDate: '2026-11-20', dueTime: '14:30' })
    const cleared = confirmOne(submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { dueDate: null } } }))
    expect(cleared.ok && cleared.result).toEqual([{ type: 'task', id: data.a.task2, before: { dueDate: '2026-11-20', dueTime: '14:30' } }])
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ dueDate: null, dueTime: null })
    // 原来没有截止时刻的，不多记
    const plain = confirmOne(submitOne({ kind: 'update_task', fields: { taskId: data.a.task, changes: { dueDate: null } } }))
    expect(plain.ok && plain.result).toEqual([{ type: 'task', id: data.a.task, before: { dueDate: null } }])

    const completedAt = env.s.tasks.setStatus({ id: data.a.task2, status: 'done' }).completedAt
    env.clock.now += 30 * MINUTE
    const reopened = confirmOne(submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'todo' } }))
    expect(reopened.ok && reopened.result).toEqual([{ type: 'task', id: data.a.task2, before: { status: 'done', completedAt } }])
    expect(env.s.tasks.find(data.a.task2)?.completedAt).toBeNull()
    // 不是从已完成改走的，不记完成时间
    const started = confirmOne(submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'doing' } }))
    expect(started.ok && started.result).toEqual([{ type: 'task', id: data.a.task2, before: { status: 'todo' } }])
  })

  it('改任务：换项目——没有历史的照常移动，有会话或记录的报 move-has-history 并留在待确认；移出项目用 null', () => {
    const free = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { projectId: data.b.project } } })
    expect(confirmOne(free).ok).toBe(true)
    expect(env.s.tasks.find(data.a.task2)?.projectId).toBe(data.b.project)
    const out = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { projectId: null } } })
    expect(confirmOne(out).ok).toBe(true)
    expect(env.s.tasks.find(data.a.task2)?.projectId).toBeNull()

    const blocked = submitOne({ kind: 'update_task', fields: { taskId: data.a.task, changes: { title: '一起改的标题', projectId: data.b.project } } })
    expect(view(blocked).flags).toEqual([])
    expect(failure(confirmOne(blocked))).toBe('daybook/task/move-has-history')
    // 整条回滚：标题也没改
    expect(env.s.tasks.find(data.a.task)).toMatchObject({ title: '甲任务一', projectId: data.a.project })
    expect(view(blocked).proposal.status).toBe('pending')
    // 换到已归档的项目：目标已变化
    env.s.projects.archive({ id: data.b.project })
    expect(view(submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { projectId: data.b.project } } })).flags).toEqual(['target-changed'])
  })

  it('改任务：归档、取消归档；已归档的任务只接受带 archived: false 的修改', () => {
    const archive = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { archived: true } } })
    expect(confirmOne(archive).ok).toBe(true)
    expect(env.s.tasks.find(data.a.task2)?.archivedAt).not.toBeNull()
    const rename = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { title: '归档后改名' } } })
    expect(view(rename).flags).toEqual(['target-changed'])
    expect(failure(confirmOne(rename))).toBe('daybook/proposal/target-changed')
    // 取消归档的同时改别的字段：只放行单独的 archived: false（design-spec 4.2），其余是目标已变化
    const combined = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { archived: false, title: '取消归档并改名' } } })
    expect(view(combined).flags).toEqual(['target-changed'])
    expect(failure(confirmOne(combined))).toBe('daybook/proposal/target-changed')
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ title: '甲任务二' })
    expect(env.s.tasks.find(data.a.task2)?.archivedAt).not.toBeNull()
    const restore = submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { archived: false } } })
    expect(view(restore).flags).toEqual([])
    const restored = confirmOne(restore)
    expect(restored.ok && restored.result).toEqual([{ type: 'task', id: data.a.task2, before: { archived: true } }])
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ archivedAt: null, title: '甲任务二' })
    // 截止时刻却没有截止日期（任务本来也没有）：内容不完整
    expect(view(submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { dueTime: '10:00' } } })).flags).toEqual(['invalid'])
  })

  it('已归档项目里的任务按已归档处理：改名、改状态、单独取消归档都是「目标已变化」，确认时不生效（审查 #27）', () => {
    const oldTask = env.s.tasks.create({ title: '乙的旧任务', projectId: data.b.project }).id
    env.s.tasks.archive({ id: oldTask })
    env.s.projects.archive({ id: data.b.project })
    const result = submit([
      { data: { kind: 'update_task', fields: { taskId: data.b.task, changes: { title: '归档项目里改名' } } } },
      { data: { kind: 'set_task_status', fields: { taskId: data.b.task, status: 'done' } } },
      { data: { kind: 'update_task', fields: { taskId: oldTask, changes: { archived: false } } } },
      { data: { kind: 'update_task', fields: { taskId: data.b.task, changes: { archived: true } } } },
    ])
    const ids = result.results.map(r => (r.status === 'pending' ? r.id : ''))
    for (const [index, id] of ids.entries()) {
      expect(result.results[index]?.problems).toEqual([tAi('zh', 'tool.problem.targetChanged')])
      expect(view(id).flags).toEqual(['target-changed'])
      expect(failure(confirmOne(id))).toBe('daybook/proposal/target-changed')
      expect(view(id).proposal.status).toBe('pending')
    }
    expect(env.s.tasks.find(data.b.task)).toMatchObject({ title: '乙任务 B-TASK', status: 'todo', archivedAt: null })
    expect(env.s.tasks.find(oldTask)?.archivedAt).not.toBeNull()
  })

  it('改状态：完成、重新打开；有进行中的专注时标「专注进行中」（不是「内容不完整」），确认报 task/session-open，结束专注后标记自己消失，不替用户结束计时（红线 2）', () => {
    const done = submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'done' } })
    const finished = confirmOne(done)
    expect(finished.ok && finished.result).toEqual([{ type: 'task', id: data.a.task2, before: { status: 'todo' } }])
    expect(env.s.tasks.find(data.a.task2)?.status).toBe('done')
    expect(confirmOne(submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'todo' } })).ok).toBe(true)
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ status: 'todo', completedAt: null })

    const running = env.s.sessions.start({ taskId: data.a.task })
    const result = submit([{ data: { kind: 'set_task_status', fields: { taskId: data.a.task, status: 'done' } } }])
    expect(result.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.sessionOpen')])
    const blocked = result.results[0]?.status === 'pending' ? result.results[0].id : ''
    // 暂时性的原因单独一个标记，界面据此写「结束专注后才能确认」，不让用户误以为内容有问题而拒绝（审查 #138）
    expect(view(blocked)).toMatchObject({ flags: ['session-open'], taskTitle: '甲任务一' })
    expect(failure(confirmOne(blocked))).toBe('daybook/task/session-open')
    expect(env.s.sessions.current()?.session).toMatchObject({ id: running.id, status: 'running' })
    expect(env.s.tasks.find(data.a.task)?.status).not.toBe('done')
    // 专注结束后，同一条建议不再有标记、可以确认
    env.s.sessions.end({ id: running.id })
    expect(view(blocked).flags).toEqual([])
    expect(confirmOne(blocked).ok).toBe(true)
    expect(env.s.tasks.find(data.a.task)?.status).toBe('done')
    // 已归档的任务：目标已变化
    expect(view(submitOne({ kind: 'set_task_status', fields: { taskId: data.a.archivedTask, status: 'done' } })).flags).toEqual(['target-changed'])
  })

  it('改时间块：经 blocks.update 写出 AI 来源的变更记录，会话时间不动；待确认页带原起止，已处理页从变更记录取原起止', () => {
    const sessionBefore = env.s.sessions.detail({ id: data.a.session }).session
    const id = submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, startAt: local('12:00'), endAt: local('13:00') } })
    expect(view(id)).toMatchObject({ flags: [], taskTitle: '甲任务一', blockBefore: { startAt: local('10:00'), endAt: local('11:00') } })
    const outcome = confirmOne(id)
    expect(outcome.ok && outcome.result).toEqual([{ type: 'block', id: data.a.block }])
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ startAt: local('12:00'), endAt: local('13:00'), note: '' })
    const change = env.db.prepare('SELECT old_start, old_end, new_start, new_end, source, proposal_id FROM time_block_changes WHERE block_id = ?').get(data.a.block)
    expect(change).toEqual({ old_start: local('10:00'), old_end: local('11:00'), new_start: local('12:00'), new_end: local('13:00'), source: 'ai', proposal_id: id })
    expect(env.s.sessions.detail({ id: data.a.session }).session).toEqual(sessionBefore)
    expect(view(id).blockBefore).toEqual({ startAt: local('10:00'), endAt: local('11:00') })

    // 只改备注：起止沿用现有块，不写变更记录
    const note = submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, note: '先读再写' } })
    const noted = confirmOne(note)
    // 备注的原值（空）随结果存下；起止没动，结果里没有别的
    expect(noted.ok && noted.result).toEqual([{ type: 'block', id: data.a.block, before: { note: '' } }])
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ startAt: local('12:00'), endAt: local('13:00'), note: '先读再写' })
    expect(count(env.db, 'time_block_changes', 'block_id = ?', data.a.block)).toBe(1)
    expect(view(note).blockBefore).toEqual({ startAt: local('12:00'), endAt: local('13:00') })

    // 红线 1：再改一次备注，用户原来写的那段原文留在这条建议的结果里，不会因为被覆盖而找不回来
    const overwrite = submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, note: '' } })
    const overwritten = confirmOne(overwrite)
    expect(overwritten.ok && overwritten.result).toEqual([{ type: 'block', id: data.a.block, before: { note: '先读再写' } }])
    expect(env.s.blocks.find(data.a.block)?.note).toBe('')
    expect(view(overwrite).proposal.result).toEqual([{ type: 'block', id: data.a.block, before: { note: '先读再写' } }])
  })

  it('改时间块：日常块也能挪，待确认页带日常标题和原起止；标题、项目不动，变更记录照写；重叠要用户决定；项目归档后仍能挪', () => {
    const block = env.s.blocks.find(data.busy)
    const id = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, startAt: local('17:15'), endAt: local('18:00'), note: '改到五点一刻' } })
    expect(view(id)).toMatchObject({ flags: [], taskTitle: null, routineTitle: '周会 B-MEETING', blockBefore: { startAt: local('16:00'), endAt: local('17:00') } })
    const outcome = confirmOne(id)
    expect(outcome.ok && outcome.result).toEqual([{ type: 'block', id: data.busy, before: { note: '' } }])
    expect(env.s.blocks.find(data.busy)).toMatchObject({
      kind: 'routine', taskId: null, title: '周会 B-MEETING', projectId: block?.projectId, startAt: local('17:15'), endAt: local('18:00'), note: '改到五点一刻',
    })
    expect(count(env.db, 'time_block_changes', "block_id = ? AND source = 'ai'", data.busy)).toBe(1)
    // 已处理页：标题照给，原起止取自变更记录
    expect(view(id)).toMatchObject({ routineTitle: '周会 B-MEETING', blockBefore: { startAt: local('16:00'), endAt: local('17:00') } })

    const overlap = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, startAt: local('10:30'), endAt: local('11:30') } })
    expect(view(overlap).flags).toEqual(['needs-decision'])
    expect(failure(confirmOne(overlap))).toBe('daybook/proposal/needs-decision')
    expect(confirmOne(overlap, { acceptOverlap: true }).ok).toBe(true)
    expect(view(submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, endAt: local('01:00', '2026-11-12') } })).flags).toContain('crosses-midnight')

    // 和界面上拖动日常块同一条规则：挂着的项目后来归档了，照样能改时间
    env.s.blocks.update(data.busy, { projectId: data.b.project }, { acceptOverlap: true })
    env.s.projects.archive({ id: data.b.project })
    const archived = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, startAt: local('19:00'), endAt: local('19:30') } })
    expect(view(archived).flags).toEqual([])
    expect(confirmOne(archived).ok).toBe(true)
    expect(env.s.blocks.find(data.busy)).toMatchObject({ projectId: data.b.project, startAt: local('19:00') })
  })

  it('改日常块的标题、项目（V0.1.9）：原值留在结果里，重复确认只改一次；目标变了、标题空了各有标记', () => {
    const id = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { title: '站会', projectId: data.a.project } } })
    const old = env.s.blocks.find(data.busy)
    expect(view(id)).toMatchObject({ flags: [], routineTitle: '周会 B-MEETING' })
    const outcome = confirmOne(id)
    expect(outcome.ok && outcome.result).toEqual([{ type: 'block', id: data.busy, before: { title: '周会 B-MEETING', projectId: old?.projectId ?? null } }])
    expect(env.s.blocks.find(data.busy)).toMatchObject({ kind: 'routine', title: '站会', projectId: data.a.project, startAt: old?.startAt, endAt: old?.endAt })
    expect(count(env.db, 'time_block_changes', 'block_id = ?', data.busy)).toBe(0)
    // 用户之后又改了名字，再点一次确认不会盖回去
    env.s.blocks.update(data.busy, { title: '我改的' })
    expect(confirmOne(id)).toMatchObject({ ok: true, alreadyDone: true })
    expect(env.s.blocks.find(data.busy)?.title).toBe('我改的')

    const blank = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { title: ' ' } } })
    expect(view(blank).flags).toContain('invalid')
    expect(failure(confirmOne(blank))).toBe('daybook/proposal/invalid')
    expect(view(submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: {} } })).flags).toContain('invalid')

    // 项目归档了、块变成了任务块：目标已变化，什么都不改
    const moved = submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { projectId: data.b.project } } })
    env.s.projects.archive({ id: data.b.project })
    expect(view(moved).flags).toEqual(['target-changed'])
    expect(failure(confirmOne(moved))).toBe('daybook/proposal/target-changed')
    const onTask = submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, routine: { title: 'x' } } })
    expect(view(onTask).flags).toEqual(['target-changed'])
    expect(failure(confirmOne(onTask))).toBe('daybook/proposal/target-changed')
    // 日常块挂着的项目后来归档了，照样能改标题
    env.s.projects.archive({ id: data.a.project })
    expect(confirmOne(submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { title: '晨会' } } })).ok).toBe(true)
  })

  it('改时间块：与别的块重叠要用户决定（直接确认报 needs-decision，选「仍然修改」才改）；跨午夜、块不存在各有标记', () => {
    const result = submit([{ data: { kind: 'update_time_block', fields: { blockId: data.a.block, startAt: local('14:30'), endAt: local('15:30') } } }])
    expect(result.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.overlap')])
    const id = result.results[0]?.status === 'pending' ? result.results[0].id : ''
    expect(view(id).flags).toEqual(['needs-decision'])
    const refused = confirmOne(id)
    expect(failure(refused)).toBe('daybook/proposal/needs-decision')
    expect(!refused.ok && refused.overlaps?.map(o => o.block.id)).toEqual([data.b.block])
    expect(env.s.blocks.find(data.a.block)?.startAt).toBe(local('10:00'))
    expect(confirmOne(id, { acceptOverlap: true }).ok).toBe(true)
    expect(env.s.blocks.find(data.a.block)?.startAt).toBe(local('14:30'))

    // 这个块现在和别的块重叠（用户选了仍然修改）：只改备注、起止没变，不会产生新的重叠，不再要用户决定（审查 #116）
    const noteOnly = submit([{ data: { kind: 'update_time_block', fields: { blockId: data.a.block, note: '只改备注' } } }])
    expect(noteOnly.results[0]?.problems).toEqual([])
    const noteId = noteOnly.results[0]?.status === 'pending' ? noteOnly.results[0].id : ''
    expect(view(noteId)).toMatchObject({ flags: [], overlaps: [] })
    expect(confirmOne(noteId).ok).toBe(true)
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ note: '只改备注', startAt: local('14:30') })
    // 起止写了但和现值相同，也一样
    const same = submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, startAt: local('14:30'), endAt: local('15:30'), note: '再改' } })
    expect(view(same).flags).toEqual([])
    expect(confirmOne(same).ok).toBe(true)
    // 起止真的动了、仍然重叠的照旧要决定
    expect(view(submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, endAt: local('15:45') } })).flags).toEqual(['needs-decision'])

    expect(view(submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, endAt: local('01:00', '2026-11-12') } })).flags)
      .toContain('crosses-midnight')
    env.s.blocks.remove({ id: data.b.block })
    const gone = submit([{ data: { kind: 'update_time_block', fields: { blockId: data.b.block, note: 'x' } } }])
    expect(gone.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.blockChanged')])
    const goneId = gone.results[0]?.status === 'pending' ? gone.results[0].id : ''
    expect(view(goneId)).toMatchObject({ flags: ['target-changed'], blockBefore: null })
    expect(failure(confirmOne(goneId))).toBe('daybook/proposal/target-changed')
  })

  it('重启之后读出来的新四种和存进去的一样', () => {
    const ids = [
      submitOne({ kind: 'add_focus_session', fields: { taskId: null, title: '散步时想到的', startAt: local('06:00'), endAt: local('06:30'), tz: SHANGHAI } }),
      submitOne({ kind: 'update_task', fields: { taskId: data.a.task2, changes: { dueDate: null, archived: false } } }),
      submitOne({ kind: 'set_task_status', fields: { taskId: data.a.task2, status: 'doing' } }),
      submitOne({ kind: 'update_time_block', fields: { blockId: data.a.block, startAt: local('10:30') } }),
      submitOne({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { title: '站会', projectId: null } } }),
    ]
    const before = ids.map(id => view(id).proposal.data)
    env.restart()
    expect(ids.map(id => view(id).proposal.data)).toEqual(before)
    expect(before[0]).toEqual({ kind: 'add_focus_session', fields: { taskId: null, title: '散步时想到的', startAt: local('06:00'), endAt: local('06:30'), tz: SHANGHAI } })
    expect(before[4]).toEqual({ kind: 'update_time_block', fields: { blockId: data.busy, routine: { title: '站会', projectId: null } } })
    expect(before[3]).toEqual({ kind: 'update_time_block', fields: { blockId: data.a.block, startAt: local('10:30') } })
    expect(env.ai.proposals.count({})).toEqual({ pending: 5 })
  })
})
