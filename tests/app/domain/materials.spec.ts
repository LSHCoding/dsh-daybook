// 范围与材料包的数据库一半（需求 X-01、X-02、AT-13、AT-14、AT-15；design-spec 10.1、10.2；testing-plan 3「materials」）：
// 从真实的临时库按四种范围收集；只选项目甲时载荷里没有项目乙的标题、正文、ID；排除项记住与恢复；发送时重新收集。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collectScopeRows, rowIds, scopeLabelOf, sourceStatuses } from '../../../src/app/main/domain/materials.ts'
import { escapeJsonForModel } from '../../../src/shared/materials.ts'
import type { MaterialPreview, MaterialRef, PreviewItem, Scope } from '../../../src/shared/types.ts'
import { B_MARKERS, createAiEnv, request, seed, startConversation, type AiEnv, type Seed } from './ai/helpers.ts'
import { count, expectError, MINUTE } from './helpers.ts'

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
const projectScope = (): Scope => ({ kind: 'project', projectId: data.a.project })

function ids(preview: MaterialPreview, type: string): string[] {
  return preview.groups.find(group => group.type === type)?.items.map(item => item.ref.id) ?? []
}

function item(preview: MaterialPreview, id: string): PreviewItem | undefined {
  return preview.groups.flatMap(group => group.items).find(entry => entry.ref.id === id)
}

/** 序列化后的文本里不能出现项目乙的任何内容和 ID。 */
function expectNoProjectB(text: string): void {
  for (const marker of B_MARKERS) expect(text).not.toContain(marker)
  for (const id of [data.b.project, data.b.task, data.b.block, data.b.session, data.b.entry, data.busy]) expect(text).not.toContain(id)
}

describe('按范围收集（10.1 的表）', () => {
  it('任务：所属项目的意图、任务本身、它的时间块和会话、task_id 是它的记录；忙碌块和别的任务都不进', () => {
    const rows = collectScopeRows(env.db, taskScope(), env.clock.tz, env.clock.now)
    expect(rows.projects.map(p => p.id)).toEqual([data.a.project])
    expect(rows.projects[0]).toMatchObject({ name: '项目甲', intent: '甲的意图', archived: false })
    expect(rows.tasks.map(t => t.id)).toEqual([data.a.task])
    expect(rows.blocks.map(b => b.id)).toEqual([data.a.block])
    expect(rows.sessions.map(s => s.id)).toEqual([data.a.session])
    expect(rows.sessions[0]?.durationMs).toBe(5 * MINUTE)
    expect(rows.entries.map(e => e.id)).toEqual([data.a.entry])
    expect(rowIds(rows)).not.toContain(data.busy)
  })

  it('项目：全部任务（已归档的标注）、这些任务的块和会话、project_id 是它的记录（含直接挂在项目上的）', () => {
    const rows = collectScopeRows(env.db, projectScope(), env.clock.tz, env.clock.now)
    // 同一毫秒建的任务按 ID 排，这里只核对集合
    expect(rows.tasks.map(t => t.id).sort()).toEqual([data.a.task, data.a.task2, data.a.archivedTask].sort())
    expect(rows.tasks.find(t => t.id === data.a.archivedTask)?.archived).toBe(true)
    expect(rows.blocks.map(b => b.id)).toEqual([data.a.block])
    expect(rows.entries.map(e => e.id).sort()).toEqual([data.a.entry, data.a.projectEntry].sort())
    expect(rowIds(rows)).not.toContain(data.busy)
    expect(rowIds(rows)).not.toContain(data.inbox)
  })

  it('日期范围：只含勾选项目里范围内有活动的任务、范围内的块和会话、勾选项目在范围内的记录；勾了收件箱才有收件箱记录', () => {
    // 甲任务二在范围内没有任何东西：给它一个范围外的截止日期，它也不该进来
    env.s.tasks.update({ id: data.a.task2, dueDate: '2026-12-31' })
    const scope: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    const rows = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    expect(rows.projects.map(p => p.id)).toEqual([data.a.project])
    expect(rows.tasks.map(t => t.id)).toEqual([data.a.task])
    expect(rows.blocks.map(b => b.id)).toEqual([data.a.block])
    expect(rows.sessions.map(s => s.id)).toEqual([data.a.session])
    expect(rows.entries.map(e => e.id).sort()).toEqual([data.a.entry, data.a.projectEntry].sort())
    const withInbox = collectScopeRows(env.db, { ...scope, includeInbox: true }, env.clock.tz, env.clock.now)
    expect(withInbox.entries.map(e => e.id)).toContain(data.inbox)
    // 截止日期落在范围里的任务也算
    const dueRange: Scope = { kind: 'range', from: '2026-12-31', to: '2026-12-31', projectIds: [data.a.project], includeInbox: false }
    expect(collectScopeRows(env.db, dueRange, env.clock.tz, env.clock.now).tasks.map(t => t.id)).toEqual([data.a.task2])
    // 范围外的日子什么都没有
    const empty = collectScopeRows(env.db, { ...scope, from: '2026-11-12', to: '2026-11-13' }, env.clock.tz, env.clock.now)
    expect(rowIds(empty)).toEqual([data.a.project])
  })

  it('项目 + 日期范围：只取这一个项目，不含收件箱', () => {
    const scope: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-11', to: '2026-11-11' }
    const rows = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    expect(rowIds(rows)).not.toContain(data.inbox)
    expect(rows.tasks.map(t => t.id)).toEqual([data.a.task])
    expect(rowIds(rows).some(id => [data.b.task, data.b.entry, data.b.block].includes(id))).toBe(false)
  })

  it('范围标签按界面语言生成；日期范围里项目多时只给个数', () => {
    expect(scopeLabelOf(env.db, taskScope(), 'zh')).toBe('任务「甲任务一」')
    expect(scopeLabelOf(env.db, projectScope(), 'en')).toBe('Project “项目甲”')
    const range: Scope = { kind: 'range', from: '2026-11-01', to: '2026-11-07', projectIds: [data.a.project], includeInbox: true }
    expect(scopeLabelOf(env.db, range, 'zh')).toBe('2026-11-01 至 2026-11-07 · 项目甲、收件箱')
    const many: Scope = { ...range, projectIds: [data.a.project, data.b.project, data.a.project, data.b.project], includeInbox: false }
    expect(scopeLabelOf(env.db, many, 'en')).toBe('2026-11-01 to 2026-11-07 · 4 projects')
  })
})

describe('预览（X-01）', () => {
  it('列出全部候选和数量；排除任务连带它的时间块、会话、记录；排除项目意图不连带', () => {
    const preview = env.ai.materials.preview(request(projectScope(), { exclusions: [data.a.task, data.a.project] }))
    expect(preview.scopeLabel).toBe('项目「项目甲」')
    expect(ids(preview, 'task').sort()).toEqual([data.a.task, data.a.task2, data.a.archivedTask].sort())
    for (const id of [data.a.task, data.a.block, data.a.session, data.a.entry, data.a.project]) {
      expect(item(preview, id)?.excluded).toBe(true)
    }
    expect(item(preview, data.a.task2)?.excluded).toBe(false)
    expect(item(preview, data.a.projectEntry)?.excluded).toBe(false)
    expect(preview.stats.tasks.total).toBe(2)
    expect(preview.stats.entries.total).toBe(1)
    expect(preview.noEntries).toBe(false)
    expect(preview.rememberedExclusions).toBe(0)
  })

  it('整类排除；排除之后没有记录时提示只有计划和统计（AT-17 的提前提示）', () => {
    const preview = env.ai.materials.preview(request(taskScope(), { excludeTypes: ['entry'] }))
    expect(preview.excludedTypes).toEqual(['entry'])
    expect(item(preview, data.a.entry)?.excluded).toBe(true)
    expect(preview.noEntries).toBe(true)
  })

  it('超出预算：不截取时标超限并列出会去掉的条目；选择截取后估算不超过预算；基础部分超限只能缩小范围（AT-15）', () => {
    for (let i = 0; i < 30; i++) {
      env.clock.now += MINUTE
      env.s.entries.create({ body: `第 ${i} 条很长的记录：${'细节'.repeat(80)}`, target: { kind: 'task', id: data.a.task } })
    }
    env.budget.value = 2_000
    const over = env.ai.materials.preview(request(taskScope()))
    expect(over.overBudget).toBe(true)
    expect(over.budget.estimated).toBeGreaterThan(2_000)
    expect(over.truncated.length).toBeGreaterThan(0)
    // 最旧的记录先去掉
    expect(over.truncated[0]?.id).toBe(data.a.entry)
    const truncated = env.ai.materials.preview(request(taskScope(), { truncate: true }))
    expect(truncated.budget.estimated).toBeLessThanOrEqual(2_000)
    expect(truncated.truncated.map(ref => ref.id)).toEqual(over.truncated.map(ref => ref.id))
    env.budget.value = 10
    expect(env.ai.materials.preview(request(taskScope(), { truncate: true })).budget.estimated).toBeGreaterThan(10)
  })

  it('预算取选定 Host 推来的值；不合理时用默认 24,000', () => {
    env.budget.value = 50_000
    expect(env.ai.materials.preview(request(taskScope())).budget.limit).toBe(50_000)
    env.budget.value = -1
    expect(env.ai.materials.preview(request(taskScope())).budget.limit).toBe(24_000)
  })

  it('参数校验：形状不对报参数错误（带字段路径）；对象不存在报 not-found；日期范围倒置报错', () => {
    expectError(() => env.ai.materials.preview(request({ kind: 'task', taskId: 'nope' } as unknown as Scope)), 'daybook/invalid-params')
    expectError(() => env.ai.materials.preview({ ...request(taskScope()), exclusions: ['x'] }), 'daybook/invalid-params', 'exclusions[0]')
    expectError(() => env.ai.materials.preview(request({ kind: 'task', taskId: `tsk_${'0'.repeat(32)}` })), 'daybook/not-found', 'task')
    const backwards: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-12', to: '2026-11-11' }
    expectError(() => env.ai.materials.preview(request(backwards)), 'daybook/invalid-params', 'scope.to')
    expectError(() => env.ai.materials.preview(request({ ...backwards, from: '2026-02-30' })), 'daybook/invalid-params')
    // 终点要加一天再换成时间点：9999-12-31 之后就是五位数的年份，挡在参数校验这一步
    const last: Scope = { kind: 'range', from: '9999-12-30', to: '9999-12-31', projectIds: [], includeInbox: true }
    expectError(() => env.ai.materials.preview(request(last)), 'daybook/invalid-params', 'scope.to')
    expect(env.ai.materials.preview(request({ ...last, to: '9999-12-30' })).stats.entries.total).toBe(0)
  })
})

describe('发送（AT-13、AT-14、X-01 边界）', () => {
  it('只选项目甲：发出的第一条消息里没有项目乙的任何标题、正文和 ID', async () => {
    await startConversation(env, projectScope())
    const message = env.coach.lastMessage()
    expect(message).toContain('甲的记录：评价标准还没定')
    expectNoProjectB(message)
    // 任务范围同样
    await startConversation(env, taskScope())
    expectNoProjectB(env.coach.lastMessage())
  })

  it('排除一条记录后它不在载荷里，覆盖说明里记着排除了几条，快照里留下被排除的引用（AT-14）', async () => {
    const { conversationId } = await startConversation(env, taskScope(), { exclusions: [data.a.entry] })
    const message = env.coach.lastMessage()
    expect(message).not.toContain('甲的记录')
    expect(message).not.toContain(data.a.entry)
    expect(message).toContain(escapeJsonForModel('"excludedCount":1'))
    const detail = env.ai.conversations.get({ id: conversationId })
    expect(detail.snapshot?.excluded.map(ref => ref.id)).toEqual([data.a.entry])
    expect(detail.snapshot?.items.map(ref => ref.id)).not.toContain(data.a.entry)
  })

  it('发送时记住排除项，同一范围的下一次预览自动带上并能一键恢复', async () => {
    expect(env.ai.materials.preview(request(taskScope(), { exclusions: [data.a.entry] })).rememberedExclusions).toBe(0)
    await startConversation(env, taskScope(), { exclusions: [data.a.entry] })
    const next = env.ai.materials.preview(request(taskScope()))
    expect(next.rememberedExclusions).toBe(1)
    expect(item(next, data.a.entry)?.excluded).toBe(true)
    // 别的范围不受影响
    expect(item(env.ai.materials.preview(request(projectScope())), data.a.entry)?.excluded).toBe(false)
    env.ai.materials.restoreExclusions({ scope: taskScope() })
    const restored = env.ai.materials.preview(request(taskScope()))
    expect(restored.rememberedExclusions).toBe(0)
    expect(item(restored, data.a.entry)?.excluded).toBe(false)
    expect(count(env.db, 'scope_memory')).toBe(0)
  })

  it('预览之后数据变了：发送时按当前数据重新收集，排除项按 ID 保留', async () => {
    const preview = env.ai.materials.preview(request(taskScope(), { exclusions: [data.a.entry] }))
    expect(ids(preview, 'entry')).toEqual([data.a.entry])
    env.clock.now += MINUTE
    const late = env.s.entries.create({ body: '预览之后才写的记录', target: { kind: 'task', id: data.a.task } }).id
    const { conversationId } = await startConversation(env, taskScope(), { exclusions: [data.a.entry] })
    expect(env.coach.lastMessage()).toContain('预览之后才写的记录')
    const snapshot = env.ai.conversations.get({ id: conversationId }).snapshot
    expect(snapshot?.items.map(ref => ref.id)).toContain(late)
    expect(snapshot?.excluded.map(ref => ref.id)).toEqual([data.a.entry])
  })

  it('超限且没有选截取不能发送；只剩基础部分也超限时只能缩小范围；都不留下对话记录', async () => {
    env.budget.value = 300
    for (let i = 0; i < 5; i++) env.s.entries.create({ body: '很长的记录'.repeat(100), target: { kind: 'task', id: data.a.task } })
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ code: 'daybook/scope/over-budget' })
    env.budget.value = 5
    await expect(startConversation(env, taskScope(), { truncate: true })).rejects.toMatchObject({ code: 'daybook/scope/base-over-budget' })
    expect(count(env.db, 'conversations')).toBe(0)
    expect(env.coach.calls).toHaveLength(0)
  })
})

describe('来源状态（AT-19）', () => {
  it('按快照里的更新时间比对：未变、已修改、已删除', () => {
    const rows = collectScopeRows(env.db, taskScope(), env.clock.tz, env.clock.now)
    const refs: MaterialRef[] = [
      { type: 'entry', id: data.a.entry, updatedAt: rows.entries[0]?.updatedAt ?? 0 },
      { type: 'task', id: data.a.task, updatedAt: rows.tasks[0]?.updatedAt ?? 0 },
      { type: 'block', id: data.a.block, updatedAt: rows.blocks[0]?.updatedAt ?? 0 },
    ]
    env.clock.now += MINUTE
    env.s.entries.update({ id: data.a.entry, body: '改过的记录' })
    env.s.blocks.remove({ id: data.a.block })
    expect(sourceStatuses(env.db, refs).map(s => s.status)).toEqual(['modified', 'ok', 'deleted'])
  })
})
