import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROJECT_COLOR_COUNT, type DomainMethod } from '../../../src/app/main/domain/index.ts'
import { APP_METHODS } from '../../../src/shared/app-api.ts'
import { sourceStatuses } from '../../../src/app/main/domain/materials.ts'
import { LIMITS } from '../../../src/app/main/domain/params.ts'
import {
  advance, at, count, createEnv, expectError, fakeId, HOUR, insertConversation, insertReview, MINUTE, NEW_YORK, SHANGHAI, type TestEnv,
} from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

describe('createDomain', () => {
  it('handlers 覆盖 AppApi 里全部领域方法，包括专注', () => {
    const expected = APP_METHODS.filter(m => /^(projects|notes|tasks|blocks|sessions|focus|entries)\./.test(m) || m === 'search.query')
    expect(Object.keys(env.h).sort()).toEqual([...expected].sort())
    const sample: DomainMethod = 'search.query'
    expect(typeof env.h[sample]).toBe('function')
  })

  it('handlers 校验参数：类型不对、多出的字段都报 daybook/invalid-params 并带路径', () => {
    expectError(() => env.h['projects.create']({ name: 42 } as never), 'daybook/invalid-params', 'name')
    expectError(() => env.h['projects.create']({ name: 'x', extra: true } as never), 'daybook/invalid-params', 'extra')
    expectError(() => env.h['tasks.detail']({ id: 'prj_00000000000000000000000000000001' }), 'daybook/invalid-params', 'id')
    expectError(() => env.h['blocks.create'](undefined as never), 'daybook/invalid-params', '(root)')
    expectError(() => env.h['sessions.current']({ x: 1 } as never), 'daybook/invalid-params', 'x')
  })
})

describe('项目概况的计划汇总', () => {
  it('planned 按任务归属统计个数和总时长，不含别的项目和日常块', () => {
    const { project } = env.s.projects.create({ name: 'A' })
    const other = env.s.projects.create({ name: 'B' }).project
    const task = env.s.tasks.create({ title: 't', projectId: project.id })
    const elsewhere = env.s.tasks.create({ title: 'u', projectId: other.id })
    const t0 = env.clock.now
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: t0, endAt: t0 + HOUR, note: '' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: t0 + 2 * HOUR, endAt: t0 + 2 * HOUR + 30 * MINUTE, note: '' })
    env.s.blocks.create({ kind: 'task', taskId: elsewhere.id, title: '', startAt: t0 + 4 * HOUR, endAt: t0 + 5 * HOUR, note: '' })
    expect(env.s.projects.get({ id: project.id }).planned).toEqual({ count: 2, durationMs: 90 * MINUTE })
    expect(env.s.projects.get({ id: other.id }).planned).toEqual({ count: 1, durationMs: HOUR })
    const empty = env.s.projects.create({ name: 'C' }).project
    expect(env.s.projects.get({ id: empty.id }).planned).toEqual({ count: 0, durationMs: 0 })
  })
})

describe('项目（T-01）', () => {
  it('不填意图也能建项目；名称去首尾空白；空名称被拒', () => {
    const { project, duplicateName } = env.s.projects.create({ name: '  完成一个小规模方案验证  ' })
    expect(project.name).toBe('完成一个小规模方案验证')
    expect(project.intent).toBe('')
    expect(project.archivedAt).toBeNull()
    expect(duplicateName).toBe(false)
    expectError(() => env.s.projects.create({ name: '   ' }), 'daybook/project/name-required')
    expect(env.emitted).toContainEqual(['projects'])
  })

  it('同名允许创建但提示（全角半角、大小写不敏感）', () => {
    env.s.projects.create({ name: 'Alpha' })
    const second = env.s.projects.create({ name: 'ａｌｐｈａ' })
    expect(second.duplicateName).toBe(true)
    expect(env.s.projects.get({ id: second.project.id }).duplicateName).toBe(true)
    const other = env.s.projects.create({ name: 'Beta' })
    expect(other.duplicateName).toBe(false)
  })

  it('项目色按创建顺序在 12 色里轮流分配', () => {
    const colors = Array.from({ length: PROJECT_COLOR_COUNT + 2 }, (_, i) => env.s.projects.create({ name: `P${i}` }).project.color)
    expect(colors).toEqual([...Array.from({ length: PROJECT_COLOR_COUNT }, (_, i) => i), 0, 1])
  })

  it('编辑名称与意图，搜索按新文本', () => {
    const { project } = env.s.projects.create({ name: '旧名称', intent: '旧的意图' })
    env.clock.now += MINUTE
    const updated = env.s.projects.update({ id: project.id, name: '新名称', intent: '新的完成标准' })
    expect(updated.name).toBe('新名称')
    expect(updated.updatedAt).toBe(env.clock.now)
    const search = (text: string): number =>
      env.s.search.query({ text, includeInbox: true, includeArchived: true, limit: 10, offset: 0 }).hits.length
    expect(search('旧名称')).toBe(0)
    expect(search('完成标准')).toBe(1)
    expectError(() => env.s.projects.update({ id: project.id, name: ' ' }), 'daybook/project/name-required')
  })

  it('归档不级联（AT-27）：任务、时间块、会话、记录都在，日常列表隐藏，历史仍可进入', () => {
    const { project } = env.s.projects.create({ name: '有工作记录的项目' })
    const task = env.s.tasks.create({ title: '任务 A', projectId: project.id })
    const done = env.s.tasks.create({ title: '任务 B', projectId: project.id })
    env.s.tasks.setStatus({ id: done.id, status: 'done' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    const session = env.s.sessions.start({ taskId: task.id })
    advance(env, 20 * MINUTE)
    env.s.entries.create({ body: '记一条', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })

    const { project: archived, hiddenTaskCount } = env.s.projects.archive({ id: project.id })
    expect(archived.archivedAt).toBe(env.clock.now)
    // 只数未完成、未归档的任务
    expect(hiddenTaskCount).toBe(1)
    expect(count(env.db, 'tasks', 'project_id = ? AND archived_at IS NULL', project.id)).toBe(2)
    expect(count(env.db, 'time_blocks')).toBe(1)
    expect(count(env.db, 'work_sessions')).toBe(1)
    expect(count(env.db, 'entries')).toBe(1)
    expect(env.s.tasks.find(task.id)?.status).toBe('todo')

    expect(env.s.projects.list({}).map(p => p.id)).not.toContain(project.id)
    expect(env.s.projects.list({ includeArchived: true }).map(p => p.id)).toContain(project.id)
    expect(env.s.tasks.list({}).map(i => i.task.id)).not.toContain(task.id)
    const withArchived = env.s.tasks.list({ includeArchived: true, includeDone: true }).filter(i => i.task.projectId === project.id)
    expect(withArchived).toHaveLength(2)
    expect(withArchived.every(i => i.projectArchived)).toBe(true)
    // 从历史复盘、对话引用仍能进入：项目页和任务详情照常可读
    const detail = env.s.projects.get({ id: project.id })
    expect(detail.tasks).toHaveLength(2)
    // 两条任务：任务 B 的完成，任务 A 还没结束的计划块
    expect(detail.timeline.map(i => i.kind).sort()).toEqual(['entry', 'session', 'task', 'task'])
    expect(env.s.tasks.detail({ id: task.id }).entries).toHaveLength(1)
    // 日历上的块还在，带「已归档」标记
    const calendar = env.s.blocks.range({ from: env.clock.now - 2 * HOUR, to: env.clock.now + 2 * HOUR })
    expect(calendar.blocks[0]?.archived).toBe(true)

    // 再次归档不改归档时间
    env.clock.now += HOUR
    expect(env.s.projects.archive({ id: project.id }).project.archivedAt).toBe(archived.archivedAt)
    const restored = env.s.projects.unarchive({ id: project.id })
    expect(restored.archivedAt).toBeNull()
    expect(env.s.tasks.list({}).map(i => i.task.id)).toContain(task.id)
  })

  it('不存在的项目报 daybook/not-found', () => {
    expectError(() => env.s.projects.get({ id: 'prj_00000000000000000000000000000001' }), 'daybook/not-found', 'project')
  })
})

describe('任务（T-02）', () => {
  it('拖选时段新建任务：计划块与任务一起入库，重叠或无效区间会回滚', async () => {
    const startAt = env.clock.now + 15 * MINUTE
    const endAt = startAt + 30 * MINUTE
    const occupied = env.s.blocks.create({ kind: 'routine', taskId: null, title: '会议', startAt, endAt, note: '' })
    env.emitted.length = 0
    const schedule = { startAt, endAt, acceptOverlap: false }
    expectError(() => env.h['tasks.create']({ title: '整理资料', schedule }), 'daybook/block/overlap', occupied.id)
    expectError(() => env.h['tasks.create']({ title: '整理资料', schedule: { ...schedule, endAt: startAt } }), 'daybook/block/invalid-range')
    expectError(() => env.h['tasks.create']({ title: '整理资料', schedule: { ...schedule, acceptOverlap: undefined } } as never),
      'daybook/invalid-params', 'schedule.acceptOverlap')
    expect(count(env.db, 'tasks')).toBe(0)
    expect(count(env.db, 'search_map', "kind = 'task'")).toBe(0)
    expect(count(env.db, 'time_blocks')).toBe(1)
    expect(env.emitted).toEqual([])

    const task = await env.h['tasks.create']({ title: '整理资料', schedule: { ...schedule, acceptOverlap: true } })
    expect(env.s.tasks.detail({ id: task.id }).blocks.map(item => item.block)).toMatchObject([
      { kind: 'task', taskId: task.id, startAt, endAt, source: 'user' },
    ])
    expect(count(env.db, 'search_map', "kind = 'task'")).toBe(1)
    expect(count(env.db, 'work_sessions')).toBe(0)
    expect(env.emitted).toEqual([['blocks', 'tasks']])
  })

  it('无项目的任务能创建和搜索；不排程也存在；重启后状态一致', () => {
    const task = env.s.tasks.create({ title: '  给房东打电话  ' })
    expect(task.title).toBe('给房东打电话')
    expect(task).toMatchObject({ projectId: null, status: 'todo', source: 'user', proposalId: null, completedAt: null })
    expect(env.s.search.query({ text: '房东', includeInbox: false, includeArchived: false, limit: 10, offset: 0 }).hits.map(h => h.id)).toEqual([task.id])
    env.s.tasks.setStatus({ id: task.id, status: 'doing' })
    env.reopen()
    expect(env.s.tasks.find(task.id)?.status).toBe('doing')
    expect(env.s.tasks.list({ projectId: null }).map(i => i.task.id)).toEqual([task.id])
  })

  it('字段校验：标题必填、截止日期必须是真实日期、预计投入是正整数分钟', () => {
    expectError(() => env.s.tasks.create({ title: '' }), 'daybook/task/title-required')
    expectError(() => env.s.tasks.create({ title: 'x', dueDate: '2026-02-30' }), 'daybook/task/invalid-due-date')
    expectError(() => env.s.tasks.create({ title: 'x', dueDate: '2026/03/01' }), 'daybook/task/invalid-due-date')
    for (const bad of [0, -5, 1.5]) expectError(() => env.s.tasks.create({ title: 'x', estimateMinutes: bad }), 'daybook/task/invalid-estimate')
    expectError(() => env.s.tasks.create({ title: 'x', estimateMinutes: '30' as never }), 'daybook/invalid-params', 'estimateMinutes')
    expectError(() => env.s.tasks.create({ title: 'x'.repeat(201) }), 'daybook/invalid-params', 'title')
    expectError(() => env.s.tasks.create({ title: 'x', projectId: 'prj_00000000000000000000000000000009' }), 'daybook/not-found', 'project')
    const { project } = env.s.projects.create({ name: 'P' })
    env.s.projects.archive({ id: project.id })
    expectError(() => env.s.tasks.create({ title: 'x', projectId: project.id }), 'daybook/project/archived')
    expect(count(env.db, 'tasks')).toBe(0)
  })

  it('所在项目已归档的任务只读：改字段、改状态、归档、取消归档、换项目都报 project/archived，取消项目归档后照常（审查 #27）', () => {
    const { project } = env.s.projects.create({ name: 'P' })
    const task = env.s.tasks.create({ title: '旧任务', projectId: project.id })
    const archivedTask = env.s.tasks.create({ title: '已归档的旧任务', projectId: project.id })
    env.s.tasks.archive({ id: archivedTask.id })
    env.s.projects.archive({ id: project.id })
    expectError(() => env.s.tasks.update({ id: task.id, title: '改名' }), 'daybook/project/archived')
    expectError(() => env.s.tasks.setStatus({ id: task.id, status: 'done' }), 'daybook/project/archived')
    expectError(() => env.s.tasks.archive({ id: task.id }), 'daybook/project/archived')
    expectError(() => env.s.tasks.unarchive({ id: archivedTask.id }), 'daybook/project/archived')
    expectError(() => env.s.tasks.move({ id: task.id, projectId: null }), 'daybook/project/archived')
    expectError(() => env.s.tasks.remove({ id: task.id }), 'daybook/project/archived')
    expect(env.s.tasks.find(task.id)).toMatchObject({ title: '旧任务', status: 'todo', archivedAt: null, projectId: project.id })
    expect(env.s.tasks.find(archivedTask.id)?.archivedAt).not.toBeNull()
    env.s.projects.unarchive({ id: project.id })
    expect(env.s.tasks.update({ id: task.id, title: '改名' }).title).toBe('改名')
    expect(env.s.tasks.unarchive({ id: archivedTask.id }).archivedAt).toBeNull()
    expect(env.s.tasks.remove({ id: task.id }).movedEntries).toBe(0)
  })

  it('由已确认的 AI 建议创建的任务带来源和建议 ID（D38）', () => {
    const proposalId = 'prp_0123456789abcdef0123456789abcdef'
    const task = env.s.tasks.create({ title: '来自建议' }, { source: 'ai', proposalId })
    expect(task.source).toBe('ai')
    expect(task.proposalId).toBe(proposalId)
    expectError(() => env.s.tasks.create({ title: 'x' }, { source: 'robot' as never }), 'daybook/invalid-params', 'source')
  })

  it('完成与重新打开：完成时间随状态写入与清除', () => {
    const task = env.s.tasks.create({ title: 'T' })
    env.clock.now += HOUR
    const done = env.s.tasks.setStatus({ id: task.id, status: 'done' })
    expect(done.completedAt).toBe(env.clock.now)
    const reopened = env.s.tasks.setStatus({ id: task.id, status: 'todo' })
    expect(reopened.status).toBe('todo')
    expect(reopened.completedAt).toBeNull()
    // 完成任务不伪造会话
    expect(count(env.db, 'work_sessions')).toBe(0)
  })

  it('有未结束的会话时完成：不选报 session-open；end 先结束会话；keep 保持会话照常计时（T-02、D40）', () => {
    const a = env.s.tasks.create({ title: 'A' })
    const session = env.s.sessions.start({ taskId: a.id })
    advance(env, 10 * MINUTE)
    expectError(() => env.s.tasks.setStatus({ id: a.id, status: 'done' }), 'daybook/task/session-open')
    expect(env.s.tasks.find(a.id)?.status).toBe('todo')

    const kept = env.s.tasks.setStatus({ id: a.id, status: 'done', openSession: 'keep' })
    expect(kept.status).toBe('done')
    expect(env.s.sessions.current()?.session.status).toBe('running')

    env.s.tasks.setStatus({ id: a.id, status: 'todo' })
    const ended = env.s.tasks.setStatus({ id: a.id, status: 'done', openSession: 'end' })
    expect(ended.status).toBe('done')
    expect(env.s.sessions.current()).toBeNull()
    const finished = env.s.sessions.detail({ id: session.id }).session
    expect(finished.status).toBe('ended')
    expect(finished.endedAt).toBe(env.clock.now)
    expect(env.emitted.at(-1)).toEqual(expect.arrayContaining(['tasks', 'sessions']))
  })

  it('另一个任务的会话不妨碍完成', () => {
    const a = env.s.tasks.create({ title: 'A' })
    const b = env.s.tasks.create({ title: 'B' })
    env.s.sessions.start({ taskId: b.id })
    expect(env.s.tasks.setStatus({ id: a.id, status: 'done' }).status).toBe('done')
  })

  it('编辑字段；改截止日期不动时间块（C-05）', () => {
    const task = env.s.tasks.create({ title: 'T', dueDate: '2026-11-20', estimateMinutes: 60 })
    const block = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    env.clock.now += MINUTE
    const updated = env.s.tasks.update({ id: task.id, dueDate: '2026-11-12', estimateMinutes: null, description: '说明' })
    expect(updated).toMatchObject({ dueDate: '2026-11-12', estimateMinutes: null, description: '说明', title: 'T' })
    expect(env.s.blocks.find(block.id)).toEqual(block)
    expect(count(env.db, 'time_block_changes')).toBe(0)
    expect(env.s.tasks.update({ id: task.id, dueDate: null }).dueDate).toBeNull()
    expectError(() => env.s.tasks.update({ id: task.id, dueDate: '2026-13-01' }), 'daybook/task/invalid-due-date')
  })

  it('说明和笔记正文同一个上限：超过 2 万字也能建、能改（审查 #3），再长到明显异常才拒绝', () => {
    const long = '研'.repeat(LIMITS.text + 1)
    const task = env.s.tasks.create({ title: 'T', description: long })
    expect(task.description).toHaveLength(LIMITS.text + 1)
    const longer = `${long}再补一段`
    expect(env.s.tasks.update({ id: task.id, description: longer }).description).toBe(longer)
    expect(env.s.tasks.find(task.id)?.description).toBe(longer)
    expectError(() => env.s.tasks.update({ id: task.id, description: 'x'.repeat(LIMITS.body + 1) }), 'daybook/invalid-params')
  })

  it('截止时间：HH:MM、必须有截止日期；只改日期保留时间，清日期一起清时间；「过期」仍按日期算', () => {
    const created = env.s.tasks.create({ title: 'T', dueDate: '2026-11-20', dueTime: '14:30' })
    expect(created).toMatchObject({ dueDate: '2026-11-20', dueTime: '14:30' })
    expect(env.s.tasks.create({ title: '只有日期', dueDate: '2026-11-20' }).dueTime).toBeNull()
    for (const bad of ['24:00', '9:30', '12:60', '1430', '12:30:00', '']) {
      expectError(() => env.s.tasks.create({ title: 'x', dueDate: '2026-11-20', dueTime: bad }), 'daybook/task/invalid-due-time')
    }
    expectError(() => env.s.tasks.create({ title: 'x', dueTime: '10:00' }), 'daybook/task/invalid-due-time')
    expectError(() => env.s.tasks.create({ title: 'x', dueDate: null, dueTime: '10:00' }), 'daybook/task/invalid-due-time')
    expectError(() => env.s.tasks.create({ title: 'x', dueDate: '2026-11-20', dueTime: 1430 as never }), 'daybook/invalid-params', 'dueTime')

    // 只改日期：时间保留
    expect(env.s.tasks.update({ id: created.id, dueDate: '2026-11-22' })).toMatchObject({ dueDate: '2026-11-22', dueTime: '14:30' })
    // 只改时间；null 清掉时间、日期保留
    expect(env.s.tasks.update({ id: created.id, dueTime: '09:05' })).toMatchObject({ dueDate: '2026-11-22', dueTime: '09:05' })
    expect(env.s.tasks.update({ id: created.id, dueTime: null })).toMatchObject({ dueDate: '2026-11-22', dueTime: null })
    // 日期清空：时间一起清；原来有时间也一样
    env.s.tasks.update({ id: created.id, dueTime: '18:00' })
    expect(env.s.tasks.update({ id: created.id, dueDate: null })).toMatchObject({ dueDate: null, dueTime: null })
    // 没有日期时设时间是错误，已有数据不变
    expectError(() => env.s.tasks.update({ id: created.id, dueTime: '10:00' }), 'daybook/task/invalid-due-time')
    expectError(() => env.s.tasks.update({ id: created.id, dueDate: null, dueTime: '10:00' }), 'daybook/task/invalid-due-time')
    expectError(() => env.s.tasks.update({ id: created.id, dueTime: '99:99' }), 'daybook/task/invalid-due-time')
    expect(env.s.tasks.find(created.id)).toMatchObject({ dueDate: null, dueTime: null })
    // 同时给日期和时间
    expect(env.s.tasks.update({ id: created.id, dueDate: '2026-11-25', dueTime: '08:00' })).toMatchObject({ dueDate: '2026-11-25', dueTime: '08:00' })
    // 值没变时不写库：更新时间不动
    env.clock.now += MINUTE
    const same = env.s.tasks.update({ id: created.id, dueDate: '2026-11-25', dueTime: '08:00' })
    expect(same.updatedAt).toBe(env.s.tasks.find(created.id)?.updatedAt)
    expect(same.updatedAt).toBeLessThan(env.clock.now)
  })

  it('截止时间不改变「今天」「已过期」：过了当天的截止时间仍是今天，到隔天才算过期', () => {
    env.s.tasks.create({ title: 'T', dueDate: '2026-11-10', dueTime: '00:01' })
    env.clock.tz = SHANGHAI
    // 2026-11-10 08:00（上海）：已过 00:01，仍是「今天」
    env.clock.now = Date.UTC(2026, 10, 10, 0, 0)
    expect(env.s.tasks.list({})[0]).toMatchObject({ overdue: false, daysUntilDue: 0 })
    // 2026-11-11 00:30（上海）：隔天了
    env.clock.now = Date.UTC(2026, 10, 10, 16, 30)
    expect(env.s.tasks.list({})[0]).toMatchObject({ overdue: true, daysUntilDue: -1 })
  })

  it('截止日期只存日期：同一时刻在上海和纽约按各自的「今天」判断过期（AT-28）', () => {
    const task = env.s.tasks.create({ title: 'T', dueDate: '2026-11-10' })
    // 2026-11-10 20:00 UTC：上海已是 11 日凌晨，纽约还是 10 日下午
    env.clock.now = Date.UTC(2026, 10, 10, 20, 0)
    env.clock.tz = SHANGHAI
    const shanghai = env.s.tasks.list({})[0]!
    expect(shanghai.overdue).toBe(true)
    expect(shanghai.daysUntilDue).toBe(-1)
    env.clock.tz = NEW_YORK
    const newYork = env.s.tasks.list({})[0]!
    expect(newYork.overdue).toBe(false)
    expect(newYork.daysUntilDue).toBe(0)
    expect(newYork.task.dueDate).toBe('2026-11-10')
    // 已完成的任务不算过期
    env.clock.tz = SHANGHAI
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    expect(env.s.tasks.list({ includeDone: true })[0]?.overdue).toBe(false)
  })

  it('列表过滤与排序：项目、无项目、已完成、已归档；进行中在前、按截止日期', () => {
    const { project } = env.s.projects.create({ name: 'P' })
    const late = env.s.tasks.create({ title: 'late', projectId: project.id, dueDate: '2026-12-01' })
    const soon = env.s.tasks.create({ title: 'soon', projectId: project.id, dueDate: '2026-11-15' })
    const doing = env.s.tasks.create({ title: 'doing', projectId: project.id })
    const loose = env.s.tasks.create({ title: 'loose' })
    const finished = env.s.tasks.create({ title: 'finished', projectId: project.id })
    const archived = env.s.tasks.create({ title: 'archived', projectId: project.id })
    env.s.tasks.setStatus({ id: doing.id, status: 'doing' })
    env.s.tasks.setStatus({ id: finished.id, status: 'done' })
    env.s.tasks.archive({ id: archived.id })
    const ids = (items: Array<{ task: { id: string } }>): string[] => items.map(i => i.task.id)
    expect(ids(env.s.tasks.list({ projectId: project.id }))).toEqual([doing.id, soon.id, late.id])
    expect(ids(env.s.tasks.list({ projectId: null }))).toEqual([loose.id])
    expect(ids(env.s.tasks.list({ projectId: project.id, includeDone: true }))).toEqual([doing.id, soon.id, late.id, finished.id])
    expect(ids(env.s.tasks.list({ projectId: project.id, includeArchived: true }))).toContain(archived.id)
    expect(ids(env.s.tasks.list({}))).toEqual([doing.id, soon.id, late.id, loose.id])
  })

  it('任务详情：两个时间块、一次会话分别可见（AT-02），累计时长由区间算', () => {
    const task = env.s.tasks.create({ title: '实现最小对照' })
    const day = '2026-11-12'
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '09:00'), endAt: at(SHANGHAI, day, '10:00'), note: '' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '14:00'), endAt: at(SHANGHAI, day, '15:30'), note: '' })
    const session = env.s.sessions.start({ taskId: task.id })
    advance(env, 40 * MINUTE)
    env.s.sessions.end({ id: session.id })
    const detail = env.s.tasks.detail({ id: task.id })
    expect(detail.blocks).toHaveLength(2)
    expect(detail.sessions).toHaveLength(1)
    expect(detail.item.plannedCount).toBe(2)
    expect(detail.item.actualCount).toBe(1)
    expect(detail.actualMs).toBe(40 * MINUTE)
    expect(detail.item.task.status).toBe('todo')
    expect(detail.canMove).toBe(false)
    expect(detail.project).toBeNull()
  })

  it('任务详情带上这个任务各时间块的变更记录，按修改时间排列；别的任务的不带（C-03，V0.1.1 任务页标「改过 N 次」）', () => {
    const task = env.s.tasks.create({ title: '实现最小对照' })
    const other = env.s.tasks.create({ title: '整理结果' })
    const day = '2026-11-12'
    const first = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '09:00'), endAt: at(SHANGHAI, day, '10:00'), note: '' })
    const second = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '14:00'), endAt: at(SHANGHAI, day, '15:00'), note: '' })
    const elsewhere = env.s.blocks.create({ kind: 'task', taskId: other.id, title: '', startAt: at(SHANGHAI, day, '16:00'), endAt: at(SHANGHAI, day, '17:00'), note: '' })
    env.clock.now += MINUTE
    env.s.blocks.update(second.id, { kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '14:30'), endAt: at(SHANGHAI, day, '15:30'), note: '' })
    env.clock.now += MINUTE
    env.s.blocks.update(first.id, { kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '08:00'), endAt: at(SHANGHAI, day, '09:00'), note: '' })
    env.clock.now += MINUTE
    env.s.blocks.update(elsewhere.id, { kind: 'task', taskId: other.id, title: '', startAt: at(SHANGHAI, day, '18:00'), endAt: at(SHANGHAI, day, '19:00'), note: '' })
    // 只改备注不算改时间，不留变更记录
    env.s.blocks.update(first.id, { kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, day, '08:00'), endAt: at(SHANGHAI, day, '09:00'), note: '先读论文' })
    const detail = env.s.tasks.detail({ id: task.id })
    expect(detail.blockChanges.map(change => [change.blockId, change.oldStart, change.newStart])).toEqual([
      [second.id, at(SHANGHAI, day, '14:00'), at(SHANGHAI, day, '14:30')],
      [first.id, at(SHANGHAI, day, '09:00'), at(SHANGHAI, day, '08:00')],
    ])
    expect(env.s.tasks.detail({ id: other.id }).blockChanges.map(change => change.blockId)).toEqual([elsewhere.id])
  })

  it('任务详情的累计时长：待核对的会话截止到最后活动时间，和界面同一口径；用户选了把空白算入才算（R-01、9.7）', () => {
    const task = env.s.tasks.create({ title: '合盖前在做的事' })
    const session = env.s.sessions.start({ taskId: task.id })
    advance(env, 20 * MINUTE)
    env.s.sessions.heartbeat(env.clock.now)
    env.clock.now += 8 * HOUR
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    expect(env.s.tasks.detail({ id: task.id }).actualMs).toBe(20 * MINUTE)
    env.s.sessions.reconcile({ id: session.id, option: 'continue' })
    expect(env.s.tasks.detail({ id: task.id }).actualMs).toBe(20 * MINUTE + 8 * HOUR)
  })

  it('跨项目移动（T-06）：没有会话和记录才能改；目标项目要存在且未归档', () => {
    const a = env.s.projects.create({ name: 'A' }).project
    const b = env.s.projects.create({ name: 'B' }).project
    const fresh = env.s.tasks.create({ title: 'fresh', projectId: a.id })
    env.s.blocks.create({ kind: 'task', taskId: fresh.id, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    expect(env.s.tasks.detail({ id: fresh.id }).canMove).toBe(true)
    expect(env.s.tasks.move({ id: fresh.id, projectId: b.id }).projectId).toBe(b.id)
    expect(env.s.tasks.move({ id: fresh.id, projectId: null }).projectId).toBeNull()

    const withSession = env.s.tasks.create({ title: 'with session', projectId: a.id })
    const session = env.s.sessions.start({ taskId: withSession.id })
    env.s.sessions.end({ id: session.id })
    expectError(() => env.s.tasks.move({ id: withSession.id, projectId: b.id }), 'daybook/task/move-has-history')

    const withEntry = env.s.tasks.create({ title: 'with entry', projectId: a.id })
    env.s.entries.create({ body: 'note', target: { kind: 'task', id: withEntry.id } })
    expectError(() => env.s.tasks.move({ id: withEntry.id, projectId: null }), 'daybook/task/move-has-history')
    expect(env.s.tasks.find(withEntry.id)?.projectId).toBe(a.id)

    env.s.projects.archive({ id: b.id })
    const other = env.s.tasks.create({ title: 'other' })
    expectError(() => env.s.tasks.move({ id: other.id, projectId: b.id }), 'daybook/project/archived')
  })

  it('任务归档不级联：时间块、会话、记录保留', () => {
    const task = env.s.tasks.create({ title: 'T' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    env.s.entries.create({ body: 'x', target: { kind: 'task', id: task.id } })
    const archived = env.s.tasks.archive({ id: task.id })
    expect(archived.archivedAt).not.toBeNull()
    expect(count(env.db, 'time_blocks')).toBe(1)
    expect(count(env.db, 'entries')).toBe(1)
    expect(env.s.tasks.list({}).length).toBe(0)
    expect(env.s.tasks.unarchive({ id: task.id }).archivedAt).toBeNull()
  })
})

describe('删除任务（V0.1.1，修改了 V0.1.0 T-05「只归档不删除」）', () => {
  const DAY = '2026-11-12'

  /** 一个有计划块（改过一次时间）、已结束且修正过的会话、会话里和任务上各一条记录的任务。 */
  function seedTask(projectName: string | null = '方案验证') {
    const project = projectName === null ? null : env.s.projects.create({ name: projectName }).project
    const task = env.s.tasks.create({ title: '实现最小对照', projectId: project?.id ?? null, description: '要删的任务' })
    const block = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, DAY, '09:00'), endAt: at(SHANGHAI, DAY, '10:00'), note: '' })
    env.s.blocks.update(block.id, { kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, DAY, '09:30'), endAt: at(SHANGHAI, DAY, '10:30'), note: '' })
    const session = env.s.sessions.start({ taskId: task.id })
    advance(env, 30 * MINUTE)
    const inSession = env.s.entries.create({ body: '会话里的一条', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })
    env.s.sessions.correct({ id: session.id, startAt: session.startedAt - 5 * MINUTE, note: '忘了点开始' })
    const onTask = env.s.entries.create({ body: '任务上的一条', target: { kind: 'task', id: task.id } })
    return { project, task, block, session, inSession, onTask }
  }

  it('计划块和变更记录、会话和区间、修正一起删；记录保留并移到项目，正文和更新时间不变；搜索里没有这个任务', () => {
    const seeded = seedTask()
    const before = env.s.entries.get({ id: seeded.onTask.id }).entry
    const beforeInSession = env.s.entries.get({ id: seeded.inSession.id }).entry
    env.emitted.length = 0
    const result = env.s.tasks.remove({ id: seeded.task.id })
    expect(result).toEqual({ movedEntries: 2, entriesTo: { kind: 'project', id: seeded.project!.id, name: '方案验证' } })
    expect(count(env.db, 'tasks', 'id = ?', seeded.task.id)).toBe(0)
    for (const table of ['time_blocks', 'time_block_changes', 'work_sessions', 'session_intervals', 'session_corrections', 'session_originals']) {
      expect(count(env.db, table), table).toBe(0)
    }
    expect(env.s.entries.get({ id: seeded.onTask.id }).entry).toEqual({ ...before, taskId: null, projectId: seeded.project!.id })
    expect(env.s.entries.get({ id: seeded.inSession.id }).entry).toEqual({
      ...beforeInSession, taskId: null, sessionId: null, projectId: seeded.project!.id,
    })
    expectError(() => env.s.tasks.detail({ id: seeded.task.id }), 'daybook/not-found', 'task')
    const query = { text: '实现最小对照', includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
    expect(env.s.search.query(query).hits).toEqual([])
    expect(env.s.search.query({ ...query, text: '任务上的一条' }).hits.map(hit => hit.id)).toEqual([seeded.onTask.id])
    expect(env.emitted).toEqual([['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals']])
  })

  it('没有项目的任务：记录进收件箱', () => {
    const seeded = seedTask(null)
    expect(env.s.tasks.removeInfo({ id: seeded.task.id }).entriesTo).toEqual({ kind: 'inbox' })
    expect(env.s.tasks.remove({ id: seeded.task.id })).toEqual({ movedEntries: 2, entriesTo: { kind: 'inbox' } })
    expect(env.s.entries.inbox().map(view => view.entry.id).sort()).toEqual([seeded.inSession.id, seeded.onTask.id].sort())
  })

  it('有未结束的会话（进行中、暂停、待核对）时不能删：报 session-open，什么都不改；结束之后可以删', () => {
    const task = env.s.tasks.create({ title: '还在做的事' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, DAY, '09:00'), endAt: at(SHANGHAI, DAY, '10:00'), note: '' })
    const session = env.s.sessions.start({ taskId: task.id })
    expect(env.s.tasks.removeInfo({ id: task.id }).openSession).toBe('running')
    expectError(() => env.s.tasks.remove({ id: task.id }), 'daybook/task/session-open')
    advance(env, 5 * MINUTE)
    env.s.sessions.pause({ id: session.id })
    expect(env.s.tasks.removeInfo({ id: task.id }).openSession).toBe('paused')
    expectError(() => env.s.tasks.remove({ id: task.id }), 'daybook/task/session-open')
    env.s.sessions.resume({ id: session.id })
    advance(env, 5 * MINUTE)
    env.clock.now += 8 * HOUR
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.tasks.removeInfo({ id: task.id }).openSession).toBe('reconcile')
    expectError(() => env.s.tasks.remove({ id: task.id }), 'daybook/task/session-open')
    expect(count(env.db, 'tasks', 'id = ?', task.id)).toBe(1)
    expect(count(env.db, 'time_blocks', 'task_id = ?', task.id)).toBe(1)
    expect(count(env.db, 'work_sessions', 'task_id = ?', task.id)).toBe(1)

    env.s.sessions.reconcile({ id: session.id, option: 'end-at-last-activity' })
    expect(env.s.tasks.removeInfo({ id: task.id }).openSession).toBeNull()
    expect(env.s.tasks.remove({ id: task.id }).movedEntries).toBe(0)
    expect(env.s.sessions.current()).toBeNull()
  })

  it('删除前的影响：时段数、会话数与专注时长、记录数与去处，以及用到它的对话、复盘、规划份数', () => {
    const seeded = seedTask()
    const now = env.clock.now
    const ref = (type: string, id: string) => ({ type, id, updatedAt: now })
    // 对话：挂在这个任务上的一段、快照里有它的会话的一段算；只用到它的记录（记录会保留）的一段和无关的一段不算
    insertConversation(env.db, { id: fakeId('cnv', 1), taskId: seeded.task.id, startedAt: now })
    insertConversation(env.db, { id: fakeId('cnv', 2), projectId: seeded.project!.id, snapshot: { items: [ref('session', seeded.session.id)] }, startedAt: now })
    insertConversation(env.db, { id: fakeId('cnv', 3), projectId: seeded.project!.id, snapshot: { items: [ref('entry', seeded.onTask.id)] }, startedAt: now })
    insertConversation(env.db, { id: fakeId('cnv', 4), startedAt: now })
    // 复盘：两个版本都提到计划块的一份按一份算；只提到记录的不算
    insertReview(env.db, {
      id: fakeId('rev', 1), scope: { kind: 'project', projectId: seeded.project!.id }, projectIds: [seeded.project!.id],
      versions: [{ id: fakeId('rvv', 1), snapshot: { items: [ref('block', seeded.block.id)] }, generatedAt: now }, { id: fakeId('rvv', 2), snapshot: { items: [ref('task', seeded.task.id)] }, generatedAt: now }],
    })
    insertReview(env.db, {
      id: fakeId('rev', 2), scope: { kind: 'project', projectId: seeded.project!.id }, projectIds: [seeded.project!.id],
      versions: [{ id: fakeId('rvv', 3), snapshot: { items: [ref('entry', seeded.inSession.id)] }, generatedAt: now }],
    })
    // 规划：快照里有这个任务的一份
    env.db.prepare('INSERT INTO plans (id, request_json, current_version_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)').run(fakeId('pln', 1), '{}', now, now)
    env.db.prepare(`INSERT INTO plan_versions (id, plan_id, version_no, request_json, snapshot_json, raw_text, parsed_json, edits_json, generated_at)
      VALUES (?, ?, 1, '{}', ?, '', '{}', '{}', ?)`).run(fakeId('plv', 1), fakeId('pln', 1), JSON.stringify({ items: [ref('task', seeded.task.id)] }), now)

    expect(env.s.tasks.removeInfo({ id: seeded.task.id })).toEqual({
      blocks: 1,
      sessions: 1,
      // 30 分钟的会话，开始又往前修正了 5 分钟
      focusMs: 35 * MINUTE,
      entries: 2,
      entriesTo: { kind: 'project', id: seeded.project!.id, name: '方案验证' },
      conversations: 2,
      // 只有 task_id 是它的那一段会搬到项目时间线；快照里带到它的会话的那一段不搬
      ownConversations: 1,
      reviews: 1,
      plans: 1,
      openSession: null,
    })

    env.s.tasks.remove({ id: seeded.task.id })
    // 对话、复盘、规划都不改写：对话的 task_id 保留原值，快照里的任务、会话、计划块显示「来源已删除」，记录仍是正常
    expect(count(env.db, 'conversations', 'task_id = ?', seeded.task.id)).toBe(1)
    expect(count(env.db, 'review_versions')).toBe(3)
    expect(count(env.db, 'plan_versions')).toBe(1)
    const statuses = sourceStatuses(env.db, [
      { type: 'task', id: seeded.task.id, updatedAt: now },
      { type: 'session', id: seeded.session.id, updatedAt: now },
      { type: 'block', id: seeded.block.id, updatedAt: now },
    ])
    expect(statuses.map(item => item.status)).toEqual(['deleted', 'deleted', 'deleted'])
    const entry = env.s.entries.get({ id: seeded.onTask.id }).entry
    expect(sourceStatuses(env.db, [{ type: 'entry', id: entry.id, updatedAt: entry.updatedAt }])[0]?.status).toBe('ok')
  })

  it('任何一步失败整体回滚：块、会话、记录的归属都不变', () => {
    const seeded = seedTask()
    env.db.exec('CREATE TRIGGER block_task_delete BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, \'refused by test\'); END')
    expect(() => env.s.tasks.remove({ id: seeded.task.id })).toThrow(/refused by test/)
    expect(count(env.db, 'tasks', 'id = ?', seeded.task.id)).toBe(1)
    expect(count(env.db, 'time_blocks', 'task_id = ?', seeded.task.id)).toBe(1)
    expect(count(env.db, 'time_block_changes')).toBe(1)
    expect(count(env.db, 'work_sessions', 'task_id = ?', seeded.task.id)).toBe(1)
    expect(env.s.entries.get({ id: seeded.inSession.id }).entry).toMatchObject({ taskId: seeded.task.id, sessionId: seeded.session.id })
    expect(env.s.entries.get({ id: seeded.onTask.id }).entry.taskId).toBe(seeded.task.id)
    expect(env.s.search.query({ text: '实现最小对照', includeInbox: true, includeArchived: true, limit: 50, offset: 0 }).hits.map(hit => hit.kind)).toEqual(['task'])
  })

  it('别的任务不受影响；不存在的任务报 not-found；参数要是任务 ID', () => {
    const seeded = seedTask()
    const other = env.s.tasks.create({ title: '整理结果', projectId: seeded.project!.id })
    env.s.blocks.create({ kind: 'task', taskId: other.id, title: '', startAt: at(SHANGHAI, DAY, '14:00'), endAt: at(SHANGHAI, DAY, '15:00'), note: '' })
    env.s.tasks.remove({ id: seeded.task.id })
    expect(env.s.tasks.detail({ id: other.id }).blocks).toHaveLength(1)
    expectError(() => env.s.tasks.remove({ id: seeded.task.id }), 'daybook/not-found', 'task')
    expectError(() => env.s.tasks.removeInfo({ id: seeded.task.id }), 'daybook/not-found', 'task')
    expectError(() => env.h['tasks.remove']({ id: seeded.project!.id }), 'daybook/invalid-params', 'id')
  })
})
