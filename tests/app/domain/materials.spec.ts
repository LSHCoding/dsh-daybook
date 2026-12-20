// 范围与材料包的数据库一半（需求 X-01、X-02、AT-13、AT-14、AT-15；design-spec 10.1、10.2；testing-plan 3「materials」）：
// 从真实的临时库按四种范围收集；只选项目甲时载荷里没有项目乙的标题、正文、ID；排除项记住与恢复；发送时重新收集。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collectScopeRows, rowIds, scopeLabelOf, sourceStatuses } from '../../../src/app/main/domain/materials.ts'
import { escapeJsonForModel, scopeKey, type MaterialRows } from '../../../src/shared/materials.ts'
import { sessionElapsed } from '../../../src/shared/time-rules.ts'
import type { MaterialPreview, MaterialRef, PreviewItem, Scope } from '../../../src/shared/types.ts'
import { B_MARKERS, createAiEnv, request, seed, startConversation, type AiEnv, type Seed } from './ai/helpers.ts'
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

  it('日期范围勾了「含无项目任务」：这些任务和它们范围内的块、会话、记录进材料和统计；不勾时和原来完全一样', () => {
    const day = '2026-11-11'
    const scope: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: false }
    const before = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseBlock = env.s.blocks.create({
      kind: 'task', taskId: loose, title: '', startAt: at(SHANGHAI, day, '12:00'), endAt: at(SHANGHAI, day, '12:30'), note: '',
    }).id
    const looseSession = env.s.sessions.start({ taskId: loose })
    env.clock.now += 4 * MINUTE
    env.s.sessions.heartbeat(env.clock.now)
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'session', id: looseSession.id } }).id
    env.s.sessions.end({ id: looseSession.id })
    // 这几个不该进来：范围外才有动静的无项目任务、范围里什么都没有的无项目任务
    const otherDay = env.s.tasks.create({ title: '别的日子的杂事', dueDate: '2026-12-01' }).id
    const idle = env.s.tasks.create({ title: '没动过的杂事' }).id

    // 不勾：一个字都不多，还是原来那些行
    expect(collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)).toEqual(before)
    expect(collectScopeRows(env.db, { ...scope, includeNoProject: false }, env.clock.tz, env.clock.now)).toEqual(before)

    const on = collectScopeRows(env.db, { ...scope, includeNoProject: true }, env.clock.tz, env.clock.now)
    expect(on.tasks.map(t => t.id).sort()).toEqual([data.a.task, loose].sort())
    expect(on.blocks.map(b => b.id)).toEqual([data.a.block, looseBlock])
    expect(on.sessions.map(s => s.id)).toEqual([data.a.session, looseSession.id])
    expect(on.entries.map(e => e.id).sort()).toEqual([data.a.entry, data.a.projectEntry, looseEntry].sort())
    for (const id of [otherDay, idle, data.inbox, data.busy, data.b.task, data.b.entry]) expect(rowIds(on)).not.toContain(id)
    // 收件箱是另一个勾选，两个各管各的
    const both = collectScopeRows(env.db, { ...scope, includeInbox: true, includeNoProject: true }, env.clock.tz, env.clock.now)
    expect(both.entries.map(e => e.id)).toContain(data.inbox)
    expect(both.entries.map(e => e.id)).toContain(looseEntry)
    const inboxOnly = collectScopeRows(env.db, { ...scope, includeInbox: true }, env.clock.tz, env.clock.now)
    expect(inboxOnly.entries.map(e => e.id)).not.toContain(looseEntry)

    // 一个项目都没勾、只勾这一项也有材料
    const onlyLoose = collectScopeRows(env.db, { ...scope, projectIds: [], includeNoProject: true }, env.clock.tz, env.clock.now)
    expect(rowIds(onlyLoose).sort()).toEqual([loose, looseBlock, looseSession.id, looseEntry].sort())
    const preview = env.ai.materials.preview(request({ ...scope, projectIds: [], includeNoProject: true }))
    expect(preview.scopeLabel).toBe('2026-11-11 至 2026-11-11 · 无项目任务')
    expect(preview.stats).toMatchObject({
      tasks: { total: 1 }, blocks: { count: 1, plannedMinutes: 30 }, sessions: { count: 1, actualMinutes: 4 }, entries: { total: 1 },
    })
    expect(preview.noEntries).toBe(false)
  })

  it('日期范围的统计按范围截取：跨午夜的专注和时间块在相邻两天各算自己那天的部分，材料条目保持整段（审查 #166）', () => {
    const project = env.s.projects.create({ name: '跨午夜' }).project
    const task = env.s.tasks.create({ title: '夜里干活', projectId: project.id })
    env.s.sessions.add({ taskId: task.id, startAt: at(SHANGHAI, '2026-11-08', '23:00'), endAt: at(SHANGHAI, '2026-11-09', '01:00') })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, '2026-11-08', '22:00'), endAt: at(SHANGHAI, '2026-11-08', '23:59'), note: '' })
    const statsOf = (from: string, to: string): { actual: number; planned: number; sessions: number } => {
      const scope: Scope = { kind: 'range', from, to, projectIds: [project.id], includeInbox: false }
      const stats = env.ai.materials.preview({ scope, exclusions: [], excludeTypes: [], truncate: false }).stats
      return { actual: stats.sessions.actualMinutes, planned: stats.blocks.plannedMinutes, sessions: stats.sessions.count }
    }
    expect(statsOf('2026-11-08', '2026-11-08')).toEqual({ actual: 60, planned: 119, sessions: 1 })
    expect(statsOf('2026-11-09', '2026-11-09')).toEqual({ actual: 60, planned: 0, sessions: 1 })
    expect(statsOf('2026-11-08', '2026-11-09')).toEqual({ actual: 120, planned: 119, sessions: 1 })
    // 项目范围没有日期截取：整段
    const whole = env.ai.materials.preview({ scope: { kind: 'project', projectId: project.id }, exclusions: [], excludeTypes: [], truncate: false }).stats
    expect(whole.sessions.actualMinutes).toBe(120)
  })

  it('含无项目任务只收记录和任务都不挂项目的：两边对不上（手改导出文件）时，未勾选项目的内容不进材料（AT-13）', () => {
    const day = '2026-11-11'
    const on: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: false, includeNoProject: true }
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } }).id
    // 记录自己的项目为空，任务属于未勾选的项目乙
    env.db.prepare('UPDATE entries SET project_id = NULL WHERE id = ?').run(data.b.entry)
    // 反过来：记录挂在未勾选的项目乙上，任务没有项目。发出去的话会带着乙的名字
    const onB = env.s.entries.create({ body: '挂到乙的记录 B-ENTRY', target: { kind: 'task', id: loose } }).id
    env.db.prepare('UPDATE entries SET project_id = ? WHERE id = ?').run(data.b.project, onB)

    const rows = collectScopeRows(env.db, on, env.clock.tz, env.clock.now)
    expect(rows.entries.map(e => e.id).sort()).toEqual([data.a.entry, data.a.projectEntry, looseEntry].sort())
    const built = env.ai.materials.build(request(on))
    expectNoProjectB(JSON.stringify(built.result.payload))
    expect(JSON.stringify(built.result.payload)).toContain('杂事的记录')
    // 不勾时的提示数量和勾上之后多收的行同一个判定
    expect(env.ai.materials.preview(request({ ...on, includeNoProject: false })).noProjectActivity)
      .toEqual({ blocks: 0, sessions: 0, entries: 1 })
  })

  it('勾选收件箱和无项目任务时，独立专注的计时仍留在本地日历', () => {
    const day = '2026-11-11'
    env.clock.now = at(SHANGHAI, day, '14:00')
    const session = env.s.sessions.start({})
    env.clock.now += MINUTE
    env.s.sessions.end({ id: session.id })
    expect(env.s.sessions.range({ from: session.startedAt, to: env.clock.now }).map(row => row.sessionId)).toContain(session.id)
    const scope: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: true, includeNoProject: true }
    const rows = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    expect(rows.sessions.map(row => row.id)).toEqual([data.a.session])
  })

  it('没勾含无项目任务：预览给出这段时间无项目任务上的时间块、会话、记录数量，别的日子和别的任务不算', () => {
    const day = '2026-11-11'
    const off: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: false }
    // seed 里只有项目任务、忙碌块和收件箱，都不算无项目任务的活动
    expect(env.ai.materials.preview(request(off)).noProjectActivity).toEqual({ blocks: 0, sessions: 0, entries: 0 })

    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    env.s.blocks.create({ kind: 'task', taskId: loose, title: '', startAt: at(SHANGHAI, day, '12:00'), endAt: at(SHANGHAI, day, '12:30'), note: '' })
    env.s.blocks.create({ kind: 'task', taskId: loose, title: '', startAt: at(SHANGHAI, '2026-11-12', '12:00'), endAt: at(SHANGHAI, '2026-11-12', '12:30'), note: '' })
    const session = env.s.sessions.start({ taskId: loose })
    env.clock.now += 4 * MINUTE
    env.s.sessions.heartbeat(env.clock.now)
    env.s.entries.create({ body: '杂事的记录', target: { kind: 'session', id: session.id } })
    env.s.entries.create({ body: '杂事的另一条', target: { kind: 'task', id: loose } })
    env.s.sessions.end({ id: session.id })

    const before = env.ai.materials.preview(request(off))
    expect(before.noProjectActivity).toEqual({ blocks: 1, sessions: 1, entries: 2 })
    // 数量和勾上之后多收的行一致
    const on = env.ai.materials.preview(request({ ...off, includeNoProject: true }))
    expect(on.stats.blocks.count - before.stats.blocks.count).toBe(1)
    expect(on.stats.sessions.count - before.stats.sessions.count).toBe(1)
    expect(on.stats.entries.total - before.stats.entries.total).toBe(2)
    // 只有日期范围没勾的时候才有这个字段
    expect(on).not.toHaveProperty('noProjectActivity')
    expect(env.ai.materials.preview(request(projectScope()))).not.toHaveProperty('noProjectActivity')
    expect(env.ai.materials.preview(request(taskScope()))).not.toHaveProperty('noProjectActivity')
    const projectRange: Scope = { kind: 'project-range', projectId: data.a.project, from: day, to: day }
    expect(env.ai.materials.preview(request(projectRange))).not.toHaveProperty('noProjectActivity')
    // 别的日子没有这些活动
    expect(env.ai.materials.preview(request({ ...off, from: '2026-11-13', to: '2026-11-13' })).noProjectActivity)
      .toEqual({ blocks: 0, sessions: 0, entries: 0 })
    // 日期范围里没勾任何项目时也数（只勾收件箱的情形）
    expect(env.ai.materials.preview(request({ ...off, projectIds: [], includeInbox: true })).noProjectActivity)
      .toEqual({ blocks: 1, sessions: 1, entries: 2 })
  })

  it('范围标签：勾了含无项目任务时名单里加一项；项目 + 日期范围没有这个选项', () => {
    const range: Scope = { kind: 'range', from: '2026-11-01', to: '2026-11-07', projectIds: [data.a.project], includeInbox: true, includeNoProject: true }
    expect(scopeLabelOf(env.db, range, 'zh')).toBe('2026-11-01 至 2026-11-07 · 项目甲、收件箱、无项目任务')
    expect(scopeLabelOf(env.db, range, 'en')).toBe('2026-11-01 to 2026-11-07 · 项目甲, inbox, tasks without a project')
    expect(scopeLabelOf(env.db, { ...range, includeNoProject: false }, 'zh')).toBe('2026-11-01 至 2026-11-07 · 项目甲、收件箱')
    expect(scopeLabelOf(env.db, { ...range, projectIds: [], includeInbox: false }, 'zh')).toBe('2026-11-01 至 2026-11-07 · 无项目任务')
    // 参数校验接受这个字段，类型不对时报错
    expectError(() => env.ai.materials.preview(request({ ...range, includeNoProject: 'yes' } as unknown as Scope)), 'daybook/invalid-params', 'scope.includeNoProject')
    expectError(() => env.ai.materials.preview(request({
      kind: 'project-range', projectId: data.a.project, from: '2026-11-01', to: '2026-11-07', includeNoProject: true,
    } as unknown as Scope)), 'daybook/invalid-params')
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

  it('发给模型的标签不点名被隐藏的对象；不隐藏、或隐藏的不是标签点名的对象时和完整标签逐字相同（红线 4、D19）', () => {
    const projectRange: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-01', to: '2026-11-07' }
    const range: Scope = { kind: 'range', from: '2026-11-01', to: '2026-11-07', projectIds: [data.a.project, data.b.project], includeInbox: true }
    expect(scopeLabelOf(env.db, taskScope(), 'zh', new Set([data.a.task]))).toBe('任务「已排除的任务」')
    expect(scopeLabelOf(env.db, taskScope(), 'en', new Set([data.a.task]))).toBe('Task “excluded task”')
    expect(scopeLabelOf(env.db, projectScope(), 'zh', new Set([data.a.project]))).toBe('项目「已排除的项目」')
    expect(scopeLabelOf(env.db, projectRange, 'en', new Set([data.a.project]))).toBe('Project “excluded project” · 2026-11-01 to 2026-11-07')
    expect(scopeLabelOf(env.db, range, 'zh', new Set([data.b.project]))).toBe('2026-11-01 至 2026-11-07 · 项目甲、1 个已排除的项目、收件箱')
    expect(scopeLabelOf(env.db, range, 'en', new Set([data.b.project]))).toBe('2026-11-01 to 2026-11-07 · 项目甲, 1 excluded project, inbox')
    expect(scopeLabelOf(env.db, range, 'en', new Set([data.a.project, data.b.project]))).toBe('2026-11-01 to 2026-11-07 · 2 excluded projects, inbox')
    for (const scope of [taskScope(), projectScope(), projectRange, range]) {
      expect(scopeLabelOf(env.db, scope, 'zh', new Set([data.inbox, data.a.task2]))).toBe(scopeLabelOf(env.db, scope, 'zh'))
    }
    // 任务范围的标签不写项目名，排除它所属的项目不影响标签
    expect(scopeLabelOf(env.db, taskScope(), 'zh', new Set([data.a.project]))).toBe('任务「甲任务一」')
    // 项目多到只写个数时本来就没有名字
    const many: Scope = { ...range, projectIds: [data.a.project, data.b.project, data.a.project, data.b.project], includeInbox: false }
    expect(scopeLabelOf(env.db, many, 'zh', new Set([data.a.project]))).toBe('2026-11-01 至 2026-11-07 · 4 个项目')
  })
})

describe('预览（X-01）', () => {
  it('项目的预览标出已归档任务，发送范围保持原有勾选', () => {
    const preview = env.ai.materials.preview(request(projectScope()))
    expect(item(preview, data.a.archivedTask)).toMatchObject({ archived: true, excluded: false })
    expect(item(preview, data.a.task)).not.toHaveProperty('archived')
  })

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

  it('排除了标签点名的对象：发出去的标签不写它的名字（逐条、整类、记住的排除项都算），预览和快照仍是完整标签（红线 4、D19）', async () => {
    const labelOf = (message: string): string => {
      const body = /<daybook_materials note="[^"]*">\n([\s\S]*?)\n<\/daybook_materials>/.exec(message)?.[1] ?? ''
      return (JSON.parse(body) as { scopeLabel: string }).scopeLabel
    }
    const task = await startConversation(env, taskScope(), { exclusions: [data.a.task] })
    expect(labelOf(env.coach.lastMessage())).toBe('任务「已排除的任务」')
    expect(env.coach.lastMessage()).not.toContain('甲任务一')
    expect(env.ai.conversations.get({ id: task.conversationId }).snapshot?.scopeLabel).toBe('任务「甲任务一」')
    // 这个范围记住了排除项：下一次不再勾选也不写名字，只附加范围的模式同样
    await startConversation(env, taskScope(), { mode: 'scope-only' })
    expect(labelOf(env.coach.lastMessage())).toBe('任务「已排除的任务」')
    expect(env.coach.lastMessage()).not.toContain('甲任务一')
    expect(env.ai.materials.preview(request(taskScope())).scopeLabel).toBe('任务「甲任务一」')
    env.ai.materials.restoreExclusions({ scope: taskScope() })
    // 整类排除
    await startConversation(env, taskScope(), { excludeTypes: ['task'] })
    expect(labelOf(env.coach.lastMessage())).toBe('任务「已排除的任务」')
    await startConversation(env, projectScope(), { excludeTypes: ['project'] })
    expect(labelOf(env.coach.lastMessage())).toBe('项目「已排除的项目」')
    expect(env.coach.lastMessage()).not.toContain('项目甲')
    // 没排除标签点名的对象：标签和界面上的一样
    await startConversation(env, { kind: 'task', taskId: data.a.task2 }, { exclusions: [data.a.project] })
    expect(labelOf(env.coach.lastMessage())).toBe('任务「甲任务二」')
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

  it('勾上含无项目任务：不勾时记住的排除项继续生效；勾选范围的恢复两个键一起清，不勾的范围只清自己的键', () => {
    const day = '2026-11-11'
    const off: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: false }
    const on: Scope = { ...off, includeNoProject: true }
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } }).id

    // 不勾时排除的记在基础键下：勾上之后还是排除，发送的材料里也没有，面板上能恢复
    env.ai.materials.rememberExclusions(scopeKey(off), [data.a.entry])
    const ticked = env.ai.materials.preview(request(on))
    expect(item(ticked, data.a.entry)?.excluded).toBe(true)
    expect(item(ticked, looseEntry)?.excluded).toBe(false)
    expect(ticked.rememberedExclusions).toBe(1)
    const built = env.ai.materials.build(request(on))
    expect(built.result.package.excluded.map(ref => ref.id)).toEqual([data.a.entry])
    expect(JSON.stringify(built.result.payload)).not.toContain('甲的记录')
    expect(built.key).toBe(`${scopeKey(off)}:noproject`)

    // 勾选时再记一条（写在勾选范围自己的键下）：两个键取并集，数量不重复计
    env.ai.materials.rememberExclusions(scopeKey(on), [data.a.entry, looseEntry])
    expect(env.ai.materials.preview(request(on)).rememberedExclusions).toBe(2)
    // 不勾的范围不读勾选时的键：无项目任务的条目不在它的面板上，也不算它记住的
    expect(env.ai.materials.preview(request(off)).rememberedExclusions).toBe(1)

    // 不勾的范围恢复：只清自己的键，勾选时排除的不跟着放开
    env.ai.materials.restoreExclusions({ scope: off })
    expect(item(env.ai.materials.preview(request(off)), data.a.entry)?.excluded).toBe(false)
    const still = env.ai.materials.preview(request(on))
    expect(item(still, looseEntry)?.excluded).toBe(true)
    expect(item(still, data.a.entry)?.excluded).toBe(true)
    expect(still.rememberedExclusions).toBe(2)

    // 勾选范围恢复：两个键都清掉，再切回不勾也不留
    env.ai.materials.rememberExclusions(scopeKey(off), [data.a.entry])
    env.ai.materials.restoreExclusions({ scope: on })
    expect(count(env.db, 'scope_memory')).toBe(0)
    const restored = env.ai.materials.preview(request(on))
    expect(restored.rememberedExclusions).toBe(0)
    expect(item(restored, data.a.entry)?.excluded).toBe(false)
    expect(item(restored, looseEntry)?.excluded).toBe(false)
    expect(item(env.ai.materials.preview(request(off)), data.a.entry)?.excluded).toBe(false)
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

describe('待核对的会话（R-01、9.7、AT-11）', () => {
  const secondTask = (): Scope => ({ kind: 'task', taskId: data.a.task2 })

  /** 按 30 秒一次的心跳走 minutes 分钟。 */
  function beat(minutes: number): void {
    for (let i = 0; i < minutes * 2; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
  }

  /** 在甲任务二上计时：工作 minutes 分钟，然后合盖 gapHours 小时。醒来后还没有心跳，库里还没置待核对。 */
  function workThenClose(minutes: number, gapHours: number): { id: string; lastActivityAt: number } {
    const session = env.s.sessions.start({ taskId: data.a.task2 })
    beat(minutes)
    const lastActivityAt = env.clock.now
    env.clock.now += gapHours * 60 * MINUTE
    return { id: session.id, lastActivityAt }
  }

  /** 同上，醒来的第一次心跳转为待核对。 */
  function workThenSleep(minutes: number, gapHours: number): { id: string; lastActivityAt: number } {
    const closed = workThenClose(minutes, gapHours)
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    return closed
  }

  it('材料和统计里的时长截止到最后活动时间，和界面同一口径；用户选择之后才按选择算', async () => {
    const { id } = workThenSleep(20, 8)
    const rows = collectScopeRows(env.db, secondTask(), env.clock.tz, env.clock.now)
    expect(rows.sessions[0]).toMatchObject({ id, durationMs: 20 * MINUTE, endedAt: null })
    expect(sessionElapsed(env.s.sessions.current()!.session, env.clock.now)).toBe(20 * MINUTE)
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions).toEqual({ count: 1, actualMinutes: 20 })
    await startConversation(env, secondTask())
    expect(env.coach.lastMessage()).toContain('"actualMinutes":20')
    expect(env.coach.lastMessage()).not.toContain('"actualMinutes":500')
    // 选了「继续计时（空白算入）」：这之后才算进去
    env.s.sessions.reconcile({ id, option: 'continue' })
    const continued = collectScopeRows(env.db, secondTask(), env.clock.tz, env.clock.now).sessions[0]
    expect(continued?.durationMs).toBe(500 * MINUTE)
  })

  it('暂停后合盖、丢弃空白、以最后活动时间结束：时长都不含空白', () => {
    const first = workThenSleep(20, 8)
    env.s.sessions.reconcile({ id: first.id, option: 'discard-gap' })
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(20)
    env.clock.now += 5 * MINUTE
    env.s.sessions.heartbeat(env.clock.now)
    env.s.sessions.pause({ id: first.id })
    env.clock.now += 8 * 60 * MINUTE
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(25)
    env.s.sessions.reconcile({ id: first.id, option: 'end-at-last-activity' })
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(25)
  })

  it('日期范围按最后活动时间判定：昨晚的待核对会话不落进今天，也不把任务带进今天的范围', () => {
    env.clock.now = at(SHANGHAI, '2026-11-12', '22:00')
    const { id } = workThenSleep(20, 10)
    expect(env.s.sessions.current()?.session.startedAt).toBe(at(SHANGHAI, '2026-11-12', '22:00'))
    const today: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-13', to: '2026-11-13' }
    const rowsToday = collectScopeRows(env.db, today, env.clock.tz, env.clock.now)
    expect(rowsToday.sessions).toEqual([])
    expect(rowsToday.tasks.map(t => t.id)).not.toContain(data.a.task2)
    const yesterday: Scope = { ...today, from: '2026-11-12', to: '2026-11-12' }
    const rowsYesterday = collectScopeRows(env.db, yesterday, env.clock.tz, env.clock.now)
    expect(rowsYesterday.sessions.map(s => s.id)).toEqual([id])
    expect(rowsYesterday.sessions[0]?.durationMs).toBe(20 * MINUTE)
    expect(rowsYesterday.tasks.map(t => t.id)).toContain(data.a.task2)
    // 用户把空白算入之后，它才算进今天
    env.s.sessions.reconcile({ id, option: 'continue' })
    expect(collectScopeRows(env.db, today, env.clock.tz, env.clock.now).sessions.map(s => s.id)).toEqual([id])
  })

  it('醒来后第一次心跳之前读材料：先比对间隔转为待核对并通知外壳，时长和日期范围都不带休眠（9.7、N-09）', async () => {
    env.clock.now = at(SHANGHAI, '2026-11-12', '22:00')
    const { id, lastActivityAt } = workThenClose(20, 10)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    const today: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-13', to: '2026-11-13' }
    // 昨晚的会话不因为这段休眠落进今天
    const preview = env.ai.materials.preview(request(today))
    expect(preview.stats.sessions).toEqual({ count: 0, actualMinutes: 0 })
    expect(ids(preview, 'task')).not.toContain(data.a.task2)
    expect(env.s.sessions.current()?.session).toMatchObject({ id, reconcilePending: true, lastActivityAt })
    expect(env.reconcileEvents.map(info => info.reason)).toEqual(['long-gap'])
    expect(env.emitted.at(-1)).toContain('sessions')
    // 已经转过了：之后的心跳和读取都不再重复通知
    env.clock.now += 30_000
    expect(env.s.sessions.heartbeat(env.clock.now)).toBeNull()
    env.ai.materials.preview(request(today))
    expect(env.reconcileEvents).toHaveLength(1)
    await startConversation(env, secondTask())
    expect(env.coach.lastMessage()).toContain('"actualMinutes":20')
    expect(env.coach.lastMessage()).not.toContain('"actualMinutes":620')
  })

  it('间隔没超过阈值时读材料不改会话：运行中的时长照常算到现在', () => {
    env.s.sessions.start({ taskId: data.a.task2 })
    env.clock.now += 10 * MINUTE
    const emitted = env.emitted.length
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(10)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    expect(env.reconcileEvents).toEqual([])
    expect(env.emitted).toHaveLength(emitted)
  })

  it('待核对、未结束的区间是时钟回拨之后才开始的：材料和界面都不算回拨量，和选「以最后活动时间结束」的结果一致', () => {
    const session = env.s.sessions.start({ taskId: data.a.task2 })
    beat(30)
    env.s.sessions.pause({ id: session.id })
    env.clock.now -= 20 * MINUTE
    // 回拨先进入待核对，用户选「保留已记录的时长」之后才能继续
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id: session.id, option: 'discard-gap' })
    env.s.sessions.resume({ id: session.id })
    beat(5)
    env.s.sessions.markOpenSessionsPendingOnStartup()
    const current = env.s.sessions.current()!.session
    expect(current.reconcilePending).toBe(true)
    expect(sessionElapsed(current, env.clock.now)).toBe(35 * MINUTE)
    expect(collectScopeRows(env.db, secondTask(), env.clock.tz, env.clock.now).sessions[0]?.durationMs).toBe(35 * MINUTE)
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(35)
    expect(env.s.tasks.detail({ id: data.a.task2 }).actualMs).toBe(35 * MINUTE)
    env.s.sessions.reconcile({ id: session.id, option: 'end-at-last-activity' })
    expect(env.ai.materials.preview(request(secondTask())).stats.sessions.actualMinutes).toBe(35)
  })

  it('待核对且时钟回拨过：隔很久再读，时长不跟着现在走；日期范围把回拨前的区间算进来（C35）', () => {
    // 23:50 开始，跨过午夜工作到 00:20，暂停，时钟回拨到 23:50，核对时选保留，继续 5 分钟后退出
    env.clock.now = at(SHANGHAI, '2026-11-12', '23:50')
    const session = env.s.sessions.start({ taskId: data.a.task2 })
    beat(30)
    env.s.sessions.pause({ id: session.id })
    env.clock.now -= 30 * MINUTE
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id: session.id, option: 'discard-gap' })
    env.s.sessions.resume({ id: session.id })
    beat(5)
    env.s.sessions.markPendingOnQuit()
    env.clock.now += 8 * 60 * MINUTE
    const nextDay: Scope = { kind: 'project-range', projectId: data.a.project, from: '2026-11-13', to: '2026-11-13' }
    const rows = collectScopeRows(env.db, nextDay, env.clock.tz, env.clock.now)
    expect(rows.sessions.map(s => s.id)).toEqual([session.id])
    expect(rows.sessions[0]?.durationMs).toBe(35 * MINUTE)
    expect(sessionElapsed(env.s.sessions.current()!.session, env.clock.now)).toBe(35 * MINUTE)
  })

  /** 11-13 00:05 开始，工作到 00:20，时钟回拨到 11-12 23:50，选保留，运行到 23:55。 */
  function rollBackOverMidnight(taskId: string): string {
    env.clock.now = at(SHANGHAI, '2026-11-13', '00:05')
    const session = env.s.sessions.start({ taskId })
    beat(15)
    env.clock.now = at(SHANGHAI, '2026-11-12', '23:50')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id: session.id, option: 'discard-gap' })
    beat(5)
    return session.id
  }

  const rowsOn = (date: string): MaterialRows => collectScopeRows(
    env.db,
    { kind: 'project-range', projectId: data.a.project, from: date, to: date },
    env.clock.tz,
    env.clock.now,
  )

  it('跨午夜回拨后选保留：运行中和结束后，两天的单日范围都取得到这个会话和它的任务，别的日子取不到（C35）', () => {
    const taskId = env.s.tasks.create({ title: '只有这次会话', projectId: data.a.project }).id
    const id = rollBackOverMidnight(taskId)
    const expectOnBothDays = (): void => {
      for (const date of ['2026-11-12', '2026-11-13']) {
        const rows = rowsOn(date)
        expect(rows.sessions.map(s => s.id)).toEqual([id])
        expect(rows.sessions[0]?.durationMs).toBe(20 * MINUTE)
        expect(rows.tasks.map(t => t.id)).toContain(taskId)
      }
      for (const date of ['2026-11-11', '2026-11-14']) expect(rowsOn(date).sessions.map(s => s.id)).not.toContain(id)
    }
    expectOnBothDays()
    env.s.sessions.end({ id })
    expectOnBothDays()
  })

  it('回拨跨过多天后选保留：只算区间实际落到的日子，中间没有工作的日子取不到（C35）', () => {
    // 11-13 10:00–10:30 工作，时钟回拨到 11-10 09:00，选保留，做 5 分钟后结束
    const taskId = env.s.tasks.create({ title: '跨多天回拨', projectId: data.a.project }).id
    env.clock.now = at(SHANGHAI, '2026-11-13', '10:00')
    const { id } = env.s.sessions.start({ taskId })
    beat(30)
    env.clock.now = at(SHANGHAI, '2026-11-10', '09:00')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    beat(5)
    const days = ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14']
    const daysWithSession = (): string[] => days.filter(date => rowsOn(date).sessions.some(s => s.id === id))
    expect(daysWithSession()).toEqual(['2026-11-10', '2026-11-13'])
    env.s.sessions.end({ id })
    expect(daysWithSession()).toEqual(['2026-11-10', '2026-11-13'])
  })

  describe('日期范围与暂停跨天的会话相交', () => {
    let id: string
    let taskId: string

    beforeEach(() => {
      taskId = env.s.tasks.create({ title: '暂停跨天的任务', projectId: data.a.project }).id
      env.clock.now = at(SHANGHAI, '2026-11-10', '17:00')
      id = env.s.sessions.start({ taskId }).id
      beat(10)
      env.s.sessions.pause({ id })
      env.clock.now = at(SHANGHAI, '2026-11-12', '09:00')
      env.s.sessions.heartbeat()
      env.s.sessions.reconcile({ id, option: 'discard-gap' })
      env.s.sessions.resume({ id })
      beat(10)
    })

    it('结束后，中间整天都暂停也能按日期取到这次会话及其任务', () => {
      env.s.sessions.end({ id })
      const days = ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13']
      const included = days.filter(date => rowsOn(date).sessions.some(row => row.id === id))
      expect(included).toEqual(['2026-11-10', '2026-11-11', '2026-11-12'])
      expect(rowsOn('2026-11-11').tasks.map(task => task.id)).toContain(taskId)
    })

    it('暂停跨天后回拨并保留时长，再次待核对时已关闭的区间仍参与判定', () => {
      env.clock.now = at(SHANGHAI, '2026-11-09', '08:00')
      env.s.sessions.heartbeat()
      env.s.sessions.reconcile({ id, option: 'discard-gap' })
      beat(5)
      env.clock.now = at(SHANGHAI, '2026-11-09', '12:00')
      env.s.sessions.heartbeat()
      expect(env.s.sessions.current()?.session).toMatchObject({
        reconcilePending: true,
        lastActivityAt: at(SHANGHAI, '2026-11-09', '08:05'),
      })
      const days = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13']
      const included = days.filter(date => rowsOn(date).sessions.some(row => row.id === id))
      expect(included).toEqual(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'])
      expect(rowsOn('2026-11-11').tasks.map(task => task.id)).toContain(taskId)
    })
  })

  it('回拨那天的区间长度为 0（选保留后时钟立刻调回、以最后活动时间结束）：那一天不算', () => {
    const taskId = env.s.tasks.create({ title: '零长度', projectId: data.a.project }).id
    env.clock.now = at(SHANGHAI, '2026-11-13', '00:05')
    const { id } = env.s.sessions.start({ taskId })
    beat(15)
    env.clock.now = at(SHANGHAI, '2026-11-12', '23:50')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    env.clock.now = at(SHANGHAI, '2026-11-13', '00:30')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id, option: 'end-at-last-activity' })
    expect(rowsOn('2026-11-12').sessions.map(s => s.id)).not.toContain(id)
    expect(rowsOn('2026-11-13').sessions.map(s => s.id)).toContain(id)
  })

  it('无项目任务回拨到前一天：「还有无项目活动」的提示数到这个会话', () => {
    const taskId = env.s.tasks.create({ title: '无项目任务', projectId: null }).id
    rollBackOverMidnight(taskId)
    const scope: Scope = { kind: 'range', from: '2026-11-12', to: '2026-11-12', projectIds: [data.a.project], includeInbox: false }
    expect(env.ai.materials.preview(request(scope)).noProjectActivity?.sessions).toBe(1)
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
