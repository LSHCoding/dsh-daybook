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
    const task = env.s.tasks.create({ title: '准备报告' })
    const item = env.s.focus.createItem({ title: '写作' })
    expectError(() => env.s.sessions.start({ taskId: task.id, focusItemId: item.id }), 'daybook/invalid-params', 'focusItemId')
    expectError(() => env.s.focus.history({ before: { startedAt: env.clock.now, id: item.id } }), 'daybook/invalid-params', 'before.id')
    expect(env.s.sessions.current()).toBeNull()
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

    const task = env.s.tasks.create({ title: '准备报告' })
    const block = env.s.blocks.create({
      kind: 'task', taskId: task.id, title: '', startAt: env.clock.now, endAt: env.clock.now + 30 * MINUTE, note: '',
    })
    const planSession = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    advance(env, MINUTE)
    env.s.sessions.end({ id: planSession.id })

    expect(env.s.focus.overview()).toEqual({ today: { count: 2, durationMs: 3 * MINUTE }, total: { count: 2, durationMs: 8 * MINUTE } })
    expect(env.s.focus.history({}).items).toMatchObject([
      { id: planSession.id, taskId: task.id, taskTitle: task.title, blockId: block.id, durationMs: MINUTE },
      { id: independent.id, taskId: null, blockId: null, durationMs: 7 * MINUTE },
    ])
    env.clock.tz = 'UTC'
    expect(env.s.focus.overview().today).toEqual({ count: 2, durationMs: 8 * MINUTE })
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
})
