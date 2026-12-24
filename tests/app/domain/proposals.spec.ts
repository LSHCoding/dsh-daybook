// 行动建议（需求 P-03、P-04、X-05、AT-16、AT-20、AT-21、AT-22、AT-23、AT-36；design-spec 10.6、10.9；
// testing-plan 3「proposals」与 3.2 的补充用例）：真实的临时库，建议经 daybook_propose 的同一条路径提交。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tAi } from '../../../src/app/main/domain/ai/strings.ts'
import type { ConfirmOutcome, ProposalFields, ProposalView, Scope } from '../../../src/shared/types.ts'
import { call, CALLER, createAiEnv, seed, startConversation, type AiEnv, type Seed } from './ai/helpers.ts'
import { at, count, expectError, insertReview, MINUTE, SHANGHAI } from './helpers.ts'

let env: AiEnv
let data: Seed

beforeEach(() => {
  env = createAiEnv()
  data = seed(env)
})

afterEach(() => {
  env.close()
})

const taskScope = (): Scope => ({ kind: 'task', taskId: data.a.task })

/** 开一段任务甲一的对话，经 daybook_propose 提交建议，返回建议 ID。 */
async function proposeInConversation(proposals: unknown[]): Promise<{ conversationId: string; ids: string[] }> {
  const { conversationId, sessionId } = await startConversation(env, taskScope())
  const result = env.ai.tools.propose(call({ proposals }, [sessionId]), CALLER)
  return { conversationId, ids: result.results.map(item => item.id) }
}

/** 未附加范围的 dsh 会话提交的建议。 */
function proposeUnscoped(proposals: unknown[]): string[] {
  return env.ai.tools.propose(call({ proposals }, ['session-plain']), CALLER).results.map(item => item.id)
}

function view(id: string): ProposalView {
  return env.ai.proposals.view(id)
}

function only(outcomes: ConfirmOutcome[]): ConfirmOutcome {
  expect(outcomes).toHaveLength(1)
  return outcomes[0]!
}

function failure(outcome: ConfirmOutcome): string {
  return outcome.ok ? 'ok' : outcome.error.code
}

const block = (taskId: string, start: string, end: string): Record<string, unknown> => ({
  type: 'create_time_block', taskId, start, end, sourceIds: [], reason: '',
})

describe('确认后创建对象（P-03、AT-20）', () => {
  it('三种建议：任务、时间块带 source = ai 和 proposal_id；记录是「用户确认的 AI 内容」，引用对话记录', async () => {
    const { conversationId, ids } = await proposeInConversation([
      { type: 'create_task', title: '先做一个小验证', description: '只跑一个数据集', dueDate: '2026-11-20', estimateMinutes: 60, sourceIds: [], reason: '理由' },
      block(data.a.task, '2026-11-12T09:30', '2026-11-12T10:30'),
      { type: 'save_entry', body: '值得保留的认识', sourceIds: [], reason: '' },
    ])
    const [taskP, blockP, entryP] = ids as [string, string, string]
    const outcomes = env.ai.proposals.confirm({ items: [{ id: taskP }, { id: blockP }, { id: entryP }] })
    expect(outcomes.map(o => o.ok)).toEqual([true, true, true])
    const resultOf = (outcome: ConfirmOutcome | undefined): string => (outcome?.ok === true ? outcome.result[0]?.id ?? '' : '')
    const task = env.s.tasks.find(resultOf(outcomes[0]))
    expect(task).toMatchObject({
      title: '先做一个小验证', description: '只跑一个数据集', dueDate: '2026-11-20', estimateMinutes: 60, projectId: data.a.project,
      source: 'ai', proposalId: taskP, status: 'todo',
    })
    const created = env.s.blocks.find(resultOf(outcomes[1]))
    expect(created).toMatchObject({
      kind: 'task', taskId: data.a.task, startAt: at(SHANGHAI, '2026-11-12', '09:30'), endAt: at(SHANGHAI, '2026-11-12', '10:30'),
      source: 'ai', proposalId: blockP, tz: SHANGHAI,
    })
    const entry = env.s.entries.get({ id: resultOf(outcomes[2]) }).entry
    expect(entry).toMatchObject({ body: '值得保留的认识', taskId: data.a.task, sourceKind: 'ai_conversation', sourceRef: conversationId })
    expect(view(taskP).proposal).toMatchObject({ status: 'created', result: [{ type: 'task', id: task?.id }] })
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
    expect(env.ai.proposals.list({ tab: 'processed' }).map(v => v.proposal.id).sort()).toEqual([taskP, blockP, entryP].sort())
  })

  it('三条建议只确认一条：只创建一个对象，另外两条没有任何业务写入（AT-20）', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '一', sourceIds: [], reason: '' },
      { type: 'create_task', title: '二', sourceIds: [], reason: '' },
      { type: 'save_entry', body: '三', sourceIds: [], reason: '' },
    ])
    const tasks = count(env.db, 'tasks')
    const entries = count(env.db, 'entries')
    expect(only(env.ai.proposals.confirm({ items: [{ id: ids[1]! }] })).ok).toBe(true)
    expect(count(env.db, 'tasks')).toBe(tasks + 1)
    expect(count(env.db, 'entries')).toBe(entries)
    expect(env.ai.proposals.list({ tab: 'pending' }).map(v => v.proposal.id).sort()).toEqual([ids[0], ids[2]].sort())
  })

  it('重复确认、重开数据库后再确认都只创建一次，返回原来的结果（AT-21）', async () => {
    const { ids } = await proposeInConversation([{ type: 'create_task', title: '只建一次', sourceIds: [], reason: '' }])
    const id = ids[0]!
    const first = only(env.ai.proposals.confirm({ items: [{ id }] }))
    const again = only(env.ai.proposals.confirm({ items: [{ id }] }))
    expect(first).toMatchObject({ ok: true, alreadyDone: false })
    expect(again).toMatchObject({ ok: true, alreadyDone: true, result: first.ok ? first.result : [] })
    // 同一批里点了两次
    expect(env.ai.proposals.confirm({ items: [{ id }, { id }] }).map(o => o.ok && o.alreadyDone)).toEqual([true, true])
    env.restart()
    const afterRestart = only(env.ai.proposals.confirm({ items: [{ id }] }))
    expect(afterRestart).toMatchObject({ ok: true, alreadyDone: true, result: first.ok ? first.result : [] })
    expect(count(env.db, 'tasks', "title = '只建一次'")).toBe(1)
  })

  it('批量确认：逐条执行，成功的标记，失败的写原因（不显示全部完成）', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '能建', sourceIds: [], reason: '' },
      { type: 'create_task', title: '引用无效', sourceIds: [data.b.entry], reason: '' },
    ])
    const outcomes = env.ai.proposals.confirm({ items: [{ id: ids[0]! }, { id: ids[1]! }, { id: 'prp_00000000000000000000000000000001' }] })
    expect(outcomes.map(failure)).toEqual(['ok', 'daybook/proposal/invalid-sources', 'daybook/not-found'])
  })

  it('确认是本地写入：dsh 离线、没有任何 Host 时照常确认（AT-36）', async () => {
    const { ids } = await proposeInConversation([{ type: 'save_entry', body: 'dsh 离线时确认的', sourceIds: [], reason: '' }])
    env.coach.offline = 'offline'
    env.dsh.profiles = []
    expect(only(env.ai.proposals.confirm({ items: [{ id: ids[0]! }] })).ok).toBe(true)
    expect(count(env.db, 'entries', "body = 'dsh 离线时确认的'")).toBe(1)
    expect(env.coach.calls).toHaveLength(1)
  })
})

describe('依赖同一批里的新任务建议（10.9）', () => {
  it('只确认时间块：同一事务里先建任务再建块，任务建议也变为已创建', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '小验证', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T14:00', end: '2026-11-12T15:00', sourceIds: [], reason: '' },
    ])
    const [taskP, blockP] = ids as [string, string]
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: blockP }] }))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.result.map(r => r.type)).toEqual(['task', 'block'])
    const createdTask = outcome.result[0]!.id
    expect(env.s.blocks.find(outcome.result[1]!.id)).toMatchObject({ taskId: createdTask, source: 'ai', proposalId: blockP })
    expect(env.s.tasks.find(createdTask)).toMatchObject({ title: '小验证', source: 'ai', proposalId: taskP })
    expect(only(env.ai.proposals.confirm({ items: [{ id: taskP }] }))).toMatchObject({ ok: true, alreadyDone: true, result: [{ type: 'task', id: createdTask }] })
    expect(view(blockP).taskTitle).toBe('小验证')
  })

  it('先确认依赖任务再确认块：待确认和已处理的块都显示已经创建的任务', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '先创建再安排', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T14:00', end: '2026-11-12T15:00', sourceIds: [], reason: '' },
    ])
    const [taskP, blockP] = ids as [string, string]
    const taskOutcome = only(env.ai.proposals.confirm({ items: [{ id: taskP }] }))
    if (!taskOutcome.ok) throw new Error('没有创建依赖任务')
    const taskId = taskOutcome.result[0]!.id
    env.s.tasks.update({ id: taskId, title: '更新后的任务名' })
    expect(view(blockP)).toMatchObject({ taskTitle: '更新后的任务名', proposal: { status: 'pending', dependsOn: taskP } })

    const outcome = only(env.ai.proposals.confirm({ items: [{ id: blockP }] }))
    if (!outcome.ok) throw new Error('没有创建时间块')
    expect(outcome.result.map(item => item.type)).toEqual(['block'])
    expect(env.s.blocks.find(outcome.result[0]!.id)?.taskId).toBe(taskId)
    const processed = env.ai.proposals.list({ tab: 'processed' }).find(item => item.proposal.id === blockP)
    expect(processed).toMatchObject({ taskTitle: '更新后的任务名', proposal: { status: 'created', dependsOn: taskP } })
  })

  it('任务建失败时块也不建：两条都留在待确认，库里没有半截（P-03）', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '项目被归档的任务', projectId: data.a.project, sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T14:00', end: '2026-11-12T15:00', sourceIds: [], reason: '' },
    ])
    env.s.projects.archive({ id: data.a.project })
    const tasks = count(env.db, 'tasks')
    const blocks = count(env.db, 'time_blocks')
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: ids[1]! }] })))).toBe('daybook/proposal/dependency-failed')
    expect(count(env.db, 'tasks')).toBe(tasks)
    expect(count(env.db, 'time_blocks')).toBe(blocks)
    expect([view(ids[0]!).proposal.status, view(ids[1]!).proposal.status]).toEqual(['pending', 'pending'])
    expect(view(ids[0]!).flags).toContain('target-changed')
  })

  it('块建失败时同一事务里先建的任务也回滚（需要决定的重叠）', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '和已有块重叠的', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-11T10:30', end: '2026-11-11T11:30', sourceIds: [], reason: '' },
    ])
    const tasks = count(env.db, 'tasks')
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: ids[1]! }] }))
    expect(failure(outcome)).toBe('daybook/proposal/needs-decision')
    expect(count(env.db, 'tasks')).toBe(tasks)
    expect(view(ids[0]!).proposal.status).toBe('pending')
  })

  it('只随块确认的新任务：重叠失败时不建任务，重试成功时沿用用户选的项目', () => {
    const [taskP, blockP] = proposeUnscoped([
      { type: 'create_task', title: '只随时间块创建', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-11T10:30', end: '2026-11-11T11:30', sourceIds: [], reason: '' },
    ]) as [string, string]
    const tasks = count(env.db, 'tasks')
    const blocks = count(env.db, 'time_blocks')
    const task = { id: taskP, projectId: data.a.project, onlyWithBlock: true }
    const failed = env.ai.proposals.confirm({ items: [task, { id: blockP }] })
    expect(failed.map(failure)).toEqual(['daybook/proposal/dependent-block-failed', 'daybook/proposal/needs-decision'])
    expect(count(env.db, 'tasks')).toBe(tasks)
    expect(count(env.db, 'time_blocks')).toBe(blocks)
    expect([view(taskP).proposal.status, view(blockP).proposal.status]).toEqual(['pending', 'pending'])

    const items = [task, { id: blockP, acceptOverlap: true }]
    const confirmed = env.ai.proposals.confirm({ items })
    expect(confirmed.map(outcome => outcome.ok && outcome.alreadyDone)).toEqual([false, false])
    const taskResult = view(taskP).proposal.result
    const taskId = taskResult?.[0]?.id ?? ''
    expect(env.s.tasks.find(taskId)).toMatchObject({ projectId: data.a.project })
    const blockResult = view(blockP).proposal.result
    expect(blockResult).toHaveLength(2)
    expect(blockResult?.[0]).toEqual({ type: 'task', id: taskId })
    expect(blockResult?.[1]?.type).toBe('block')
    expect(env.s.blocks.find(blockResult?.[1]?.id ?? '')?.taskId).toBe(taskId)
    expect(env.ai.proposals.confirm({ items }).map(outcome => outcome.ok && outcome.alreadyDone)).toEqual([true, true])
    expect(count(env.db, 'tasks')).toBe(tasks + 1)
    expect(count(env.db, 'time_blocks')).toBe(blocks + 1)
  })

  it('建议指向的任务被删除了：块标「目标已变化」，确认时报错，什么都不写（V0.1.1 删除任务）', async () => {
    const { ids } = await proposeInConversation([block(data.a.task2, '2026-11-12T09:30', '2026-11-12T10:30')])
    const blockP = ids[0]!
    env.s.tasks.remove({ id: data.a.task2 })
    expect(view(blockP).flags).toContain('target-changed')
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: blockP }] })))).toBe('daybook/proposal/target-changed')
    expect(count(env.db, 'time_blocks', 'task_id = ?', data.a.task2)).toBe(0)
    expect(view(blockP).proposal.status).toBe('pending')
  })

  it('依赖的任务建议被拒绝：块标「目标已变化」，必须改选一个已有任务才能确认', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '会被拒绝', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T14:00', end: '2026-11-12T15:00', sourceIds: [], reason: '' },
    ])
    const [taskP, blockP] = ids as [string, string]
    env.ai.proposals.reject({ ids: [taskP] })
    expect(view(blockP).flags).toContain('target-changed')
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: blockP }] })))).toBe('daybook/proposal/target-changed')
    const current = view(blockP).proposal.data
    if (current.kind !== 'create_time_block') throw new Error('kind')
    const edited = env.ai.proposals.edit({ id: blockP, data: { kind: 'create_time_block', fields: { ...current.fields, taskId: data.a.task2 } } })
    expect(edited.proposal.dependsOn).toBeNull()
    expect(edited.flags).not.toContain('target-changed')
    expect(edited.taskTitle).toBe('甲任务二')
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: blockP }] }))
    expect(outcome.ok && env.s.blocks.find(outcome.result[0]!.id)?.taskId).toBe(data.a.task2)
  })
})

describe('确认前的校验（P-04、X-05）', () => {
  it('截止日期提醒只在待确认页显示，截止当天可排，晚于截止的块仍可确认', async () => {
    const dueDate = '2026-11-12'
    env.s.tasks.update({ id: data.a.task, dueDate })
    const { sessionId } = await startConversation(env, taskScope())
    const { results } = env.ai.tools.propose(call({ proposals: [
      block(data.a.task, '2026-11-12T16:00', '2026-11-12T17:00'),
      block(data.a.task, '2026-11-20T09:00', '2026-11-20T10:00'),
      { type: 'create_task', title: '先做一个小验证', dueDate, sourceIds: [], reason: '' },
      { type: 'create_time_block', taskProposalIndex: 2, start: '2026-11-21T09:00', end: '2026-11-21T10:00', sourceIds: [], reason: '' },
    ] }, [sessionId]), CALLER)
    expect(results.map(result => result.problems)).toEqual([[], [], [], []])
    const [sameDay, late, , dependency] = results
    expect(view(sameDay!.id)).not.toHaveProperty('afterDueDate')
    expect(view(late!.id)).toHaveProperty('afterDueDate', dueDate)
    expect(view(dependency!.id)).toHaveProperty('afterDueDate', dueDate)
    const attempts = env.ai.proposals.confirm({ items: [{ id: late!.id }, { id: dependency!.id }] })
    expect(attempts.map(outcome => outcome.ok)).toEqual([true, true])
  })

  it('来源无效不能直接确认；去掉无效来源后可以（AT-16）', async () => {
    const { ids } = await proposeInConversation([{ type: 'create_task', title: '引用了不存在的来源', sourceIds: [data.a.entry, 'ent_ffffffffffffffffffffffffffffffff'], reason: '' }])
    const id = ids[0]!
    expect(view(id)).toMatchObject({ flags: ['invalid-sources'], invalidSourceIds: ['ent_ffffffffffffffffffffffffffffffff'] })
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id }] })))).toBe('daybook/proposal/invalid-sources')
    expect(count(env.db, 'tasks', "title = '引用了不存在的来源'")).toBe(0)
    expect(only(env.ai.proposals.confirm({ items: [{ id, removeInvalidSources: true }] })).ok).toBe(true)
    expect(view(id).proposal.sourceIds).toEqual([data.a.entry])
  })

  it('无范围来源：记录要补选归属、任务要补选项目（可以选「无项目」）；时间块指向的任务本身就是归属', () => {
    const [entryP, taskP, blockP] = proposeUnscoped([
      { type: 'save_entry', body: '未附加范围时想保存的', sourceIds: [], reason: '' },
      { type: 'create_task', title: '未附加范围时的任务', projectId: data.a.project, sourceIds: [], reason: '' },
      block(data.a.task, '2026-11-12T16:00', '2026-11-12T17:00'),
    ]) as [string, string, string]
    expect(view(entryP).flags).toEqual(['no-scope'])
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: entryP }] })))).toBe('daybook/proposal/needs-target')
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: taskP }] })))).toBe('daybook/proposal/needs-target')
    const entry = only(env.ai.proposals.confirm({ items: [{ id: entryP, target: { kind: 'project', id: data.a.project } }] }))
    expect(entry.ok && env.s.entries.get({ id: entry.result[0]!.id }).entry).toMatchObject({ projectId: data.a.project, taskId: null, sourceKind: 'ai_conversation' })
    const task = only(env.ai.proposals.confirm({ items: [{ id: taskP, projectId: null }] }))
    expect(task.ok && env.s.tasks.find(task.result[0]!.id)?.projectId).toBeNull()
    expect(only(env.ai.proposals.confirm({ items: [{ id: blockP }] })).ok).toBe(true)
  })

  it('目标已变化：任务或项目被归档、不存在时，标出来并要求编辑后才能确认；时间已过去只标出来，照样能确认', async () => {
    const { ids } = await proposeInConversation([
      block(data.a.task2, '2026-11-12T09:00', '2026-11-12T10:00'),
      { type: 'save_entry', body: '记到任务二', targetTaskId: data.a.task2, sourceIds: [], reason: '' },
      { type: 'create_task', title: '放到项目乙', projectId: data.b.project, sourceIds: [], reason: '' },
      block(data.a.task, '2026-11-11T09:00', '2026-11-11T09:05'),
    ])
    env.s.tasks.archive({ id: data.a.task2 })
    env.s.projects.archive({ id: data.b.project })
    for (const id of ids.slice(0, 3)) {
      expect(view(id).flags).toContain('target-changed')
      expect(failure(only(env.ai.proposals.confirm({ items: [{ id }] })))).toBe('daybook/proposal/target-changed')
    }
    expect(view(ids[3]!).flags).toContain('in-past')
    expect(count(env.db, 'time_blocks')).toBe(3)
    // 对话来的建议可以用来补记过去的安排（V0.1.7 需求 5）；规划、复盘来的仍然拦，见下面「复盘下一步与规划」
    expect(only(env.ai.proposals.confirm({ items: [{ id: ids[3]! }] })).ok).toBe(true)
    expect(count(env.db, 'time_blocks')).toBe(4)
  })

  it('与已有安排重叠：需要用户决定，选了「仍然创建」才创建，已有块不被移动或删除（AT-22）', async () => {
    const { ids } = await proposeInConversation([block(data.a.task2, '2026-11-11T10:30', '2026-11-11T11:30')])
    const id = ids[0]!
    const flagged = view(id)
    expect(flagged.flags).toEqual(['needs-decision'])
    expect(flagged.overlaps.map(o => o.block.id)).toEqual([data.a.block])
    const refused = only(env.ai.proposals.confirm({ items: [{ id }] }))
    expect(refused).toMatchObject({ ok: false, error: { code: 'daybook/proposal/needs-decision' } })
    expect(refused.ok ? [] : refused.overlaps?.map(o => o.block.id)).toEqual([data.a.block])
    expect(only(env.ai.proposals.confirm({ items: [{ id, acceptOverlap: true }] })).ok).toBe(true)
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ startAt: at(SHANGHAI, '2026-11-11', '10:00'), endAt: at(SHANGHAI, '2026-11-11', '11:00') })
  })

  it('确认时按当前日历重新校验：建议提交之后才出现的忙碌块也要用户决定（AT-23）', async () => {
    const { ids } = await proposeInConversation([block(data.a.task2, '2026-11-12T09:00', '2026-11-12T10:00')])
    expect(view(ids[0]!).flags).toEqual([])
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '临时加的会', startAt: at(SHANGHAI, '2026-11-12', '09:30'), endAt: at(SHANGHAI, '2026-11-12', '10:30'), note: '' })
    expect(view(ids[0]!).flags).toEqual(['needs-decision'])
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: ids[0]! }] })))).toBe('daybook/proposal/needs-decision')
  })

  it('跨午夜的时间块标出来，确认时拒绝（AT-28 的规则）', async () => {
    const { ids } = await proposeInConversation([block(data.a.task, '2026-11-12T23:30', '2026-11-13T00:30')])
    expect(view(ids[0]!).flags).toEqual(['crosses-midnight'])
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: ids[0]! }] })))).toBe('daybook/block/crosses-midnight')
  })
})

describe('拒绝、编辑、列表', () => {
  it('拒绝不写任何对象；已经处理过的跳过；「拒绝此对话的全部建议」', async () => {
    const { conversationId, ids } = await proposeInConversation([
      { type: 'create_task', title: '一', sourceIds: [], reason: '' },
      { type: 'create_task', title: '二', sourceIds: [], reason: '' },
      { type: 'create_task', title: '三', sourceIds: [], reason: '' },
    ])
    const tasks = count(env.db, 'tasks')
    env.ai.proposals.confirm({ items: [{ id: ids[0]! }] })
    const changes = env.changes.count
    env.ai.proposals.reject({ ids: [ids[0]!, ids[1]!] })
    expect([view(ids[0]!).proposal.status, view(ids[1]!).proposal.status]).toEqual(['created', 'rejected'])
    expect(view(ids[1]!).proposal.decidedAt).toBe(env.clock.now)
    expect(env.changes.count).toBeGreaterThan(changes)
    expect(env.ai.proposals.rejectByConversation({ conversationId })).toEqual({ rejected: 1 })
    expect(env.ai.proposals.rejectByConversation({ conversationId })).toEqual({ rejected: 0 })
    expect(count(env.db, 'tasks')).toBe(tasks + 1)
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: ids[1]! }] })))).toBe('daybook/proposal/not-pending')
  })

  it('编辑：只能改待确认的；改完按当前数据重新校验；字段超长、类型不符报错', async () => {
    const { ids } = await proposeInConversation([
      { type: 'create_task', title: '原标题', sourceIds: [], reason: '' },
      block(data.a.task, '2026-11-12T09:00', '2026-11-12T10:00'),
    ])
    const [taskP, blockP] = ids as [string, string]
    const fields: ProposalFields = { kind: 'create_task', fields: { title: '改过的标题', description: '', projectId: null, dueDate: null, estimateMinutes: 30 } }
    expect(env.ai.proposals.edit({ id: taskP, data: fields }).proposal.data).toEqual(fields)
    expectError(() => env.ai.proposals.edit({ id: taskP, data: { ...fields, fields: { ...fields.fields, title: '长'.repeat(201) } } }), 'daybook/proposal/too-long', 'title')
    expectError(() => env.ai.proposals.edit({ id: taskP, data: { kind: 'save_entry', fields: { body: 'x', target: null } } }), 'daybook/invalid-params', 'data.kind')
    expectError(() => env.ai.proposals.edit({ id: taskP, data: { ...fields, fields: { ...fields.fields, dueDate: '2026-13-01' } } }), 'daybook/invalid-params')
    const past: ProposalFields = {
      kind: 'create_time_block',
      fields: { taskId: data.a.task, startAt: env.clock.now - 60 * MINUTE, endAt: env.clock.now - 30 * MINUTE, tz: 'Europe/London', note: '备注' },
    }
    const edited = env.ai.proposals.edit({ id: blockP, data: past })
    expect(edited.flags).toEqual(['in-past'])
    // 时区只读：按当前时区存
    expect(edited.proposal.data.kind === 'create_time_block' && edited.proposal.data.fields.tz).toBe(SHANGHAI)
    env.ai.proposals.reject({ ids: [taskP] })
    expectError(() => env.ai.proposals.edit({ id: taskP, data: fields }), 'daybook/proposal/not-pending')
  })

  it('改来源后重新校验：对话还在时按它的依据（实际发送的 ∪ 工具返回过的）', async () => {
    const { ids } = await proposeInConversation([{ type: 'create_task', title: 'x', sourceIds: [], reason: '' }])
    const current = view(ids[0]!).proposal.data
    const edited = env.ai.proposals.edit({ id: ids[0]!, data: current, sourceIds: [data.a.entry, data.b.entry] })
    expect(edited).toMatchObject({ flags: ['invalid-sources'], invalidSourceIds: [data.b.entry] })
    expect(env.ai.proposals.edit({ id: ids[0]!, data: current, sourceIds: [data.a.entry] }).flags).toEqual([])
  })

  it('对话记录删除后：留下的建议按提交时的来源校验判定，来源显示已删除，仍可确认（需求覆盖审查 14）', async () => {
    const { conversationId, ids } = await proposeInConversation([
      { type: 'save_entry', body: '来源有效', sourceIds: [data.a.entry], reason: '' },
      { type: 'save_entry', body: '来源无效', sourceIds: [data.b.entry], reason: '' },
    ])
    expect(view(ids[0]!)).toMatchObject({ originLabel: '任务「甲任务一」', originDeleted: false })
    env.ai.conversations.remove({ id: conversationId, rejectPending: false })
    expect(view(ids[0]!)).toMatchObject({ flags: [], originDeleted: true, originLabel: '' })
    expect(view(ids[1]!)).toMatchObject({ flags: ['invalid-sources'], invalidSourceIds: [data.b.entry], originDeleted: true })
    // 改来源时，删掉的对话不再有依据：只认提交时判为有效的
    const resourced = env.ai.proposals.edit({ id: ids[0]!, data: view(ids[0]!).proposal.data, sourceIds: [data.a.entry, data.a.task] })
    expect(resourced.invalidSourceIds).toEqual([data.a.task])
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: ids[0]!, removeInvalidSources: true }] }))
    expect(outcome.ok).toBe(true)
    const saved = env.s.entries.listForTask(data.a.task).find(v => v.entry.body === '来源有效')
    expect(saved).toMatchObject({ sourceDeleted: true, entry: { sourceRef: conversationId } })
  })

  it('待确认页按时间倒序；已处理页按处理时间倒序；新建议、确认、拒绝都通知待确认数可能变了', async () => {
    const { ids } = await proposeInConversation([{ type: 'create_task', title: '早', sourceIds: [], reason: '' }])
    env.clock.now += MINUTE
    const later = env.ai.tools.propose(call({ proposals: [{ type: 'create_task', title: '晚', sourceIds: [], reason: '' }] }, ['session-1'], 'call_1'), CALLER)
    expect(env.ai.proposals.list({ tab: 'pending' }).map(v => v.proposal.id)).toEqual([later.results[0]!.id, ids[0]])
    expect(env.arrived).toEqual([{ count: 1, origin: 'conversation' }, { count: 1, origin: 'conversation' }])
    const before = env.changes.count
    env.ai.proposals.reject({ ids: [ids[0]!] })
    env.clock.now += MINUTE
    env.ai.proposals.confirm({ items: [{ id: later.results[0]!.id }] })
    expect(env.changes.count).toBe(before + 2)
    expect(env.ai.proposals.list({ tab: 'processed' }).map(v => v.proposal.id)).toEqual([later.results[0]!.id, ids[0]])
  })
})

describe('复盘下一步与规划（确定的幂等键，审查 SEC-07）', () => {
  function insertPlan(id: string): void {
    env.db.prepare('INSERT INTO plans (id, request_json, current_version_id, created_at, updated_at) VALUES (?, ?, NULL, 1, 1)')
      .run(id, JSON.stringify({ horizon: 'next7', startDate: '2026-11-12' }))
  }

  it('复盘的下一步：重复提交返回同一条建议；保留为认识确认后是「从复盘保留的认识」', () => {
    const reviewId = 'rev_00000000000000000000000000000001'
    insertReview(env.db, { id: reviewId, scope: { kind: 'project', projectId: data.a.project }, projectIds: [data.a.project], versions: [{ id: 'rvv_00000000000000000000000000000001', snapshot: { scopeLabel: '项目「项目甲」' }, generatedAt: 1 }] })
    const key = 'review:rvv_00000000000000000000000000000001:0:entry'
    const first = env.ai.proposals.submitFromOrigin({ origin: 'review', originId: reviewId, key, data: { kind: 'save_entry', fields: { body: '保留的认识', target: { kind: 'project', id: data.a.project } } } })
    const again = env.ai.proposals.submitFromOrigin({ origin: 'review', originId: reviewId, key, data: { kind: 'save_entry', fields: { body: '第二次点击', target: null } } })
    expect(first.created).toBe(true)
    expect(again).toMatchObject({ created: false, view: { proposal: { id: first.view.proposal.id } } })
    expect(count(env.db, 'proposals')).toBe(1)
    expect(first.view).toMatchObject({ originLabel: '项目「项目甲」', flags: [] })
    expect(env.arrived).toEqual([])
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: first.view.proposal.id }] }))
    expect(outcome.ok && env.s.entries.get({ id: outcome.result[0]!.id }).entry).toMatchObject({ sourceKind: 'review_insight', sourceRef: reviewId, projectId: data.a.project })
    expectError(() => env.ai.proposals.submitFromOrigin({ origin: 'review', originId: data.a.task, key: 'k', data: first.view.proposal.data }), 'daybook/invalid-params', 'originId')
  })

  it('规划、复盘来的时间块：时间已过去仍然拦下，任务和块都不建（V0.1.7 只放开对话来源）', () => {
    const planId = 'pln_00000000000000000000000000000002'
    insertPlan(planId)
    const reviewId = 'rev_00000000000000000000000000000002'
    insertReview(env.db, { id: reviewId, scope: { kind: 'project', projectId: data.a.project }, projectIds: [data.a.project], versions: [{ id: 'rvv_00000000000000000000000000000002', snapshot: { scopeLabel: '项目「项目甲」' }, generatedAt: 1 }] })
    const past: ProposalFields = {
      kind: 'create_time_block',
      fields: { taskId: data.a.task2, startAt: at(SHANGHAI, '2026-11-11', '07:00'), endAt: at(SHANGHAI, '2026-11-11', '08:00'), tz: SHANGHAI, note: '' },
    }
    const blocks = count(env.db, 'time_blocks')
    for (const [origin, originId] of [['plan', planId], ['review', reviewId]] as const) {
      const { id } = env.ai.proposals.submitFromOrigin({ origin, originId, key: `${origin}:past:0`, data: past }).view.proposal
      expect(view(id).flags).toEqual(['in-past'])
      expect(failure(only(env.ai.proposals.confirm({ items: [{ id }] })))).toBe('daybook/proposal/in-past')
      expect(view(id).proposal.status).toBe('pending')
    }
    expect(count(env.db, 'time_blocks')).toBe(blocks)
  })

  it('规划：新任务和引用它的块各有确定的键；不进待确认页的「全部」，确认后出现在「已处理」；重复调用不产生第二批', () => {
    const planId = 'pln_00000000000000000000000000000001'
    insertPlan(planId)
    const submit = (): { task: string; block: string } => {
      const task = env.ai.proposals.submitFromOrigin({
        origin: 'plan', originId: planId, key: 'plan:plv_1:newTask:0',
        data: { kind: 'create_task', fields: { title: '规划里的新任务', description: '', projectId: data.a.project, dueDate: null, estimateMinutes: 60 } },
      })
      const created = env.ai.proposals.submitFromOrigin({
        origin: 'plan', originId: planId, key: 'plan:plv_1:block:0', dependsOnKey: 'plan:plv_1:newTask:0',
        data: { kind: 'create_time_block', fields: { taskId: null, startAt: at(SHANGHAI, '2026-11-12', '14:00'), endAt: at(SHANGHAI, '2026-11-12', '15:00'), tz: SHANGHAI, note: '' } },
      })
      return { task: task.view.proposal.id, block: created.view.proposal.id }
    }
    const first = submit()
    expect(submit()).toEqual(first)
    expect(count(env.db, 'proposals')).toBe(2)
    expect(view(first.block).proposal.dependsOn).toBe(first.task)
    expect(view(first.block).originLabel).toBe(tAi('zh', 'origin.planWeek', { date: '2026-11-12' }))
    expect(env.ai.proposals.list({ tab: 'pending' })).toEqual([])
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
    expect(env.ai.proposals.listForOrigin('plan', planId).map(v => v.proposal.id)).toEqual([first.task, first.block])
    const outcome = only(env.ai.proposals.confirm({ items: [{ id: first.block }] }))
    expect(outcome.ok && outcome.result.map(r => r.type)).toEqual(['task', 'block'])
    expect(env.ai.proposals.list({ tab: 'processed' }).map(v => v.proposal.id).sort()).toEqual([first.task, first.block].sort())
    expectError(() => env.ai.proposals.submitFromOrigin({ origin: 'plan', originId: planId, key: 'plan:plv_1:block:1', dependsOnKey: 'nope', data: view(first.block).proposal.data }),
      'daybook/invalid-params', 'dependsOnKey')
    // 规划不产生记录
    const entry = env.ai.proposals.submitFromOrigin({ origin: 'plan', originId: planId, key: 'plan:plv_1:entry:0', data: { kind: 'save_entry', fields: { body: 'x', target: { kind: 'inbox' } } } })
    expect(failure(only(env.ai.proposals.confirm({ items: [{ id: entry.view.proposal.id }] })))).toBe('daybook/proposal/invalid')
  })
})
