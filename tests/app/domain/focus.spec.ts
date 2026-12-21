import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tx } from '../../../src/app/main/store/db.ts'
import { advance, at, createEnv, expectError, MINUTE, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

describe('专注页', () => {
  it('常用事项可以增删，正在计时和已结束的会话保留开始时的名称', async () => {
    expect(await env.h['focus.listItems']({})).toEqual([])
    const item = await env.h['focus.createItem']({ title: '  阅读  ' })
    expect(item.id).toMatch(/^fci_[0-9a-f]{32}$/)
    expect(item.title).toBe('阅读')
    expect(env.emitted.at(-1)).toEqual(['focusItems'])
    expect(await env.h['focus.listItems']({})).toEqual([item])
    const session = await env.h['sessions.start']({ focusItemId: item.id })
    expect(session).toMatchObject({ taskId: null, blockId: null, focusTitle: '阅读' })
    expect(await env.h['focus.removeItem']({ id: item.id })).toEqual({})
    expect(env.emitted.at(-1)).toEqual(['focusItems'])
    expect(env.s.focus.listItems()).toEqual([])
    expect(env.s.sessions.current()?.session).toMatchObject({ id: session.id, focusTitle: '阅读' })
    expect(env.s.sessions.attributionSession()?.taskTitle).toBe('阅读')
    advance(env, 2 * MINUTE)
    env.s.sessions.end({ id: session.id })
    env.reopen()
    expect(env.s.sessions.detail({ id: session.id }).session.focusTitle).toBe('阅读')
    expect(env.s.sessions.range({ from: session.startedAt, to: env.clock.now })[0]?.focusTitle).toBe('阅读')
    expect(env.s.focus.history({}).items).toMatchObject([{ id: session.id, focusTitle: '阅读', status: 'ended' }])
    expectError(() => env.s.sessions.start({ focusItemId: item.id }), 'daybook/not-found', 'focusItem')
  })

  it('拒绝空标题、超长标题与带任务的专注事项，校验历史翻页游标', () => {
    expectError(() => env.s.focus.createItem({ title: ' \0 ' }), 'daybook/invalid-params', 'title')
    expectError(() => env.s.focus.createItem({ title: 'x'.repeat(201) }), 'daybook/invalid-params', 'title')
    const { project } = env.s.projects.create({ name: '阅读', color: 5 })
    const task = env.s.tasks.create({ title: '准备报告', projectId: project.id })
    const item = env.s.focus.createItem({ title: '写作' })
    expectError(() => env.s.sessions.start({ taskId: task.id, focusItemId: item.id }), 'daybook/invalid-params', 'focusItemId')
    expectError(() => env.s.focus.history({ before: { startedAt: env.clock.now, id: item.id } }), 'daybook/invalid-params', 'before.id')
    expect(env.s.sessions.current()).toBeNull()
  })

  it('独立专注可随时改名，名称会写入历史和周日历，清空后恢复默认名称', async () => {
    const item = env.s.focus.createItem({ title: '阅读' })
    const { id, startedAt } = env.s.sessions.start({ focusItemId: item.id })
    env.s.entries.create({ body: '读到第三章', target: { kind: 'session', id } })
    advance(env, MINUTE)
    const active = env.s.sessions.detail({ id })
    const renamed = await env.h['sessions.rename']({ id, title: '  \0读论文  ' })
    expect(renamed).toEqual({ ...active.session, focusTitle: '读论文', updatedAt: env.clock.now })
    expect(env.emitted.at(-1)).toEqual(['sessions'])
    expect(env.s.sessions.attributionSession()?.taskTitle).toBe('读论文')
    env.s.sessions.pause({ id })
    expect(env.s.sessions.rename({ id, title: '读论文第三章' }).status).toBe('paused')
    const ended = env.s.sessions.end({ id })
    advance(env, MINUTE)
    expect(env.s.sessions.rename({ id, title: '阅读笔记' })).toEqual({ ...ended, focusTitle: '阅读笔记', updatedAt: env.clock.now })
    env.reopen()
    expect(env.s.sessions.detail({ id }).entries).toEqual(active.entries)
    expect(env.s.focus.listItems()).toEqual([item])
    expect(env.s.focus.history({}).items).toMatchObject([{ id, focusTitle: '阅读笔记' }])
    expect(env.s.sessions.range({ from: startedAt, to: env.clock.now })[0]?.focusTitle).toBe('阅读笔记')
    expect(env.s.sessions.rename({ id, title: '  ' }).focusTitle).toBeUndefined()
    expect(env.s.focus.history({}).items).toMatchObject([{ id, focusTitle: null }])
  })

  it('写入标题时拒绝任务会话、计划块会话和超长标题', () => {
    const { project } = env.s.projects.create({ name: '阅读', color: 5 })
    const task = env.s.tasks.create({ title: '准备报告', projectId: project.id })
    const block = env.s.blocks.create({
      kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + MINUTE, note: '',
    })
    for (const params of [{ taskId: task.id }, { taskId: task.id, blockId: block.id }]) {
      const { id } = env.s.sessions.start(params)
      const ended = env.s.sessions.end({ id })
      expectError(() => env.s.sessions.rename({ id, title: '另一个标题' }), 'daybook/invalid-params', 'title')
      expect(env.s.sessions.detail({ id }).session).toEqual(ended)
    }
    const { id } = env.s.sessions.start({})
    expectError(() => env.s.sessions.rename({ id, title: 'x'.repeat(201) }), 'daybook/invalid-params', 'title')
  })

  it('独立专注可以归到项目、更换、清空：记录跟着走，历史、日历、项目时间线按这个项目显示', async () => {
    const a = env.s.projects.create({ name: '阅读', color: 5 }).project
    const b = env.s.projects.create({ name: '写作', color: 3 }).project
    // 计时中的也能改
    const { id, startedAt } = env.s.sessions.start({})
    const early = env.s.entries.create({ body: '读到第三章', target: { kind: 'session', id } })
    advance(env, MINUTE)
    const before = env.s.sessions.detail({ id }).session
    const range = { from: startedAt, to: env.clock.now + MINUTE }

    const moved = await env.h['sessions.setProject']({ id, projectId: a.id })
    expect(moved).toEqual({ ...before, projectId: a.id, updatedAt: env.clock.now })
    expect([...env.emitted.at(-1)!].sort()).toEqual(['entries', 'sessions'])
    expect(env.s.sessions.current()?.projectName).toBe('阅读')
    expect(env.s.entries.get({ id: early.id }).entry).toEqual({ ...early, projectId: a.id })
    expect(env.s.entries.inbox()).toEqual([])
    expect(env.s.focus.history({}).items).toMatchObject([{ id, taskId: null, projectName: '阅读', projectColor: 5 }])
    expect(env.s.sessions.range(range)).toMatchObject([{ sessionId: id, taskId: null, projectName: '阅读', projectColor: 5 }])
    // 之后写进会话的记录也归到这个项目
    const later = env.s.entries.create({ body: '读到第四章', target: { kind: 'session', id } })
    expect(later).toMatchObject({ projectId: a.id, taskId: null, sessionId: id })
    expect(env.s.entries.labelFor({ kind: 'session', id })?.projectName).toBe('阅读')
    const sessionsOf = (projectId: string) => env.s.projects.get({ id: projectId }).timeline.filter(item => item.kind === 'session')
    expect(sessionsOf(a.id)).toMatchObject([{ session: { id }, taskTitle: null }])

    env.s.sessions.setProject({ id, projectId: b.id })
    expect(sessionsOf(a.id)).toEqual([])
    expect(sessionsOf(b.id)).toHaveLength(1)
    expect(env.s.entries.listForProject(b.id)).toHaveLength(2)

    // 没变化不写、不发变更
    const emitted = env.emitted.length
    advance(env, MINUTE, { heartbeat: false })
    const same = env.s.sessions.setProject({ id, projectId: b.id })
    expect(same.updatedAt).toBeLessThan(env.clock.now)
    expect(env.emitted.slice(emitted).flat()).toEqual([])

    expect(env.s.sessions.setProject({ id, projectId: null })).not.toHaveProperty('projectId')
    expect(env.s.entries.inbox()).toHaveLength(2)
    expect(env.s.focus.history({}).items).toMatchObject([{ id, projectName: null, projectColor: null }])
    expect(env.s.sessions.range(range)[0]).not.toHaveProperty('projectName')
  })

  it('归项目时拒绝任务会话、计划块会话、不存在和已归档的项目；归到的项目归档后，会话不再作为记录的归属', () => {
    const { project } = env.s.projects.create({ name: '阅读' })
    const archived = env.s.projects.create({ name: '旧项目' }).project
    env.s.projects.archive({ id: archived.id })
    const task = env.s.tasks.create({ title: '准备报告', projectId: project.id })
    const block = env.s.blocks.create({
      kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + MINUTE, note: '',
    })
    for (const params of [{ taskId: task.id }, { taskId: task.id, blockId: block.id }]) {
      const { id } = env.s.sessions.start(params)
      env.s.sessions.end({ id })
      expectError(() => env.s.sessions.setProject({ id, projectId: project.id }), 'daybook/invalid-params', 'projectId')
    }
    const { id } = env.s.sessions.start({})
    expectError(() => env.s.sessions.setProject({ id, projectId: `prj_${'9'.repeat(32)}` }), 'daybook/not-found', 'project')
    expectError(() => env.s.sessions.setProject({ id, projectId: archived.id }), 'daybook/project/archived')
    expect(env.s.sessions.detail({ id }).session).not.toHaveProperty('projectId')

    env.s.sessions.setProject({ id, projectId: project.id })
    expect(env.s.sessions.attributionSession()).toMatchObject({ id, projectName: '阅读' })
    env.s.projects.archive({ id: project.id })
    expect(env.s.sessions.attributionSession()).toBeNull()
    expectError(() => env.s.entries.create({ body: '记录', target: { kind: 'session', id } }), 'daybook/entry/target-invalid')
  })

  it('统计只累加实际区间，一次会话只算一次，跨日时按当前时区切分', () => {
    env.clock.now = at(SHANGHAI, '2026-11-11', '23:50')
    const independent = env.s.sessions.start({})
    advance(env, 5 * MINUTE)
    env.s.sessions.pause({ id: independent.id })
    advance(env, 10 * MINUTE)
    env.s.sessions.resume({ id: independent.id })
    advance(env, 2 * MINUTE)
    env.s.sessions.end({ id: independent.id })

    const { project } = env.s.projects.create({ name: '阅读', color: 5 })
    const task = env.s.tasks.create({ title: '准备报告', projectId: project.id })
    const block = env.s.blocks.create({
      kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + 30 * MINUTE, note: '',
    })
    const planSession = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    advance(env, MINUTE)
    env.s.sessions.end({ id: planSession.id })

    expect(env.s.focus.overview()).toEqual({ today: { count: 2, durationMs: 3 * MINUTE }, total: { count: 2, durationMs: 8 * MINUTE } })
    expect(env.s.focus.history({}).items).toMatchObject([
      { id: planSession.id, taskId: task.id, taskTitle: task.title, projectName: '阅读', projectColor: 5, blockId: block.id, durationMs: MINUTE },
      { id: independent.id, taskId: null, projectName: null, projectColor: null, blockId: null, durationMs: 7 * MINUTE },
    ])
    env.clock.tz = 'UTC'
    expect(env.s.focus.overview().today).toEqual({ count: 2, durationMs: 8 * MINUTE })
  })

  it('记录里跨午夜的会话按日截取，今天的次数和时长和统计一致（审查 #83）', () => {
    env.clock.now = at(SHANGHAI, '2026-11-11', '23:50')
    const crossing = env.s.sessions.start({})
    advance(env, 5 * MINUTE)
    env.s.sessions.pause({ id: crossing.id })
    advance(env, 10 * MINUTE)
    env.s.sessions.resume({ id: crossing.id })
    advance(env, 2 * MINUTE)
    env.s.sessions.end({ id: crossing.id })
    const same = env.s.sessions.start({})
    advance(env, MINUTE)
    env.s.sessions.end({ id: same.id })

    const items = env.s.focus.history({}).items
    const byId = new Map(items.map(item => [item.id, item]))
    // 跨午夜的一段：11 日 5 分钟、12 日 2 分钟；没跨日的不带 days
    expect(byId.get(crossing.id)?.days).toEqual([
      { date: '2026-11-11', durationMs: 5 * MINUTE },
      { date: '2026-11-12', durationMs: 2 * MINUTE },
    ])
    expect(byId.get(same.id)?.days).toBeUndefined()
    // 12 日这一天：跨午夜的 2 分钟加上单独的 1 分钟，和 overview 的「今天」对得上
    const today = items.flatMap(item => (item.days ?? [{ date: '2026-11-12', durationMs: item.durationMs }]).filter(part => part.date === '2026-11-12'))
    expect(today.length).toBe(env.s.focus.overview().today.count)
    expect(today.reduce((sum, part) => sum + part.durationMs, 0)).toBe(env.s.focus.overview().today.durationMs)
  })

  it('读取活跃会话时只累计已确认的时间，长空白先截到最后活动时间', () => {
    const running = env.s.sessions.start({})
    advance(env, 4 * MINUTE)
    expect(env.s.focus.overview().today).toEqual({ count: 1, durationMs: 4 * MINUTE })
    advance(env, 25 * MINUTE, { heartbeat: false })
    expect(env.s.focus.overview().today).toEqual({ count: 1, durationMs: 4 * MINUTE })
    expect(env.s.focus.history({}).items).toMatchObject([
      { id: running.id, durationMs: 4 * MINUTE, status: 'running', reconcilePending: true, endedAt: null },
    ])
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
  })

  it('倒序翻页，同一毫秒开始的记录不重复也不遗漏', () => {
    const ids: string[] = []
    tx(env.db, () => {
      for (let i = 0; i < 31; i++) {
        const { id } = env.s.sessions.start({})
        ids.push(id)
        env.s.sessions.end({ id })
      }
    })
    const first = env.s.focus.history({})
    expect(first.items).toHaveLength(30)
    expect(first.next).toEqual({ id: first.items[29]?.id, startedAt: env.clock.now })
    const second = env.s.focus.history({ before: first.next! })
    expect(second.items).toHaveLength(1)
    expect(second.next).toBeNull()
    expect([...first.items, ...second.items].map(item => item.id)).toEqual(ids.sort().reverse())
  })

  it('外部 Agent 补记的专注：历史条目带 proposalId，用户自己计时的没有', () => {
    const own = env.s.sessions.start({})
    advance(env, MINUTE)
    env.s.sessions.end({ id: own.id })
    const added = env.s.sessions.start({})
    advance(env, MINUTE)
    env.s.sessions.end({ id: added.id })
    tx(env.db, () => {
      env.db.prepare('UPDATE work_sessions SET proposal_id = ? WHERE id = ?').run('prp_added', added.id)
    })
    const items = env.s.focus.history({}).items
    expect(items.find(item => item.id === added.id)?.proposalId).toBe('prp_added')
    expect(items.find(item => item.id === own.id)).not.toHaveProperty('proposalId')
  })
})
