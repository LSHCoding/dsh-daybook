// 专注页月视图的查询 focus.month（V0.1.7）：按当前时区切天，专注的口径和 focus.overview、focus.history 一致。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tx } from '../../../src/app/main/store/db.ts'
import { addDays, localDateOf } from '../../../src/shared/time.ts'
import type { FocusHistoryItem } from '../../../src/shared/types.ts'
import { generateData } from './generate.ts'
import { advance, at, createEnv, expectError, fakeId, HOUR, MINUTE, NEW_YORK, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

const month = (value = '2026-11') => env.s.focus.month({ month: value })
const dayOf = (date: string) => month(date.slice(0, 7)).find(day => day.date === date)

/** 从某个时刻起计时 ms 毫秒再结束。 */
function focus(date: string, time: string, ms: number, params: { taskId?: string } = {}): string {
  env.clock.now = at(env.clock.tz, date, time)
  const { id } = env.s.sessions.start(params)
  advance(env, ms)
  env.s.sessions.end({ id })
  return id
}

/** 全部历史按天汇总（和界面右栏的分组同一个算法）。 */
function historyByDay(): Map<string, { count: number; durationMs: number }> {
  const items: FocusHistoryItem[] = []
  for (let page = env.s.focus.history({}); ; page = env.s.focus.history({ before: page.next })) {
    items.push(...page.items)
    if (page.next === null) break
  }
  const days = new Map<string, { count: number; durationMs: number }>()
  for (const item of items) {
    for (const part of item.days ?? [{ date: localDateOf(item.startedAt, env.clock.tz), durationMs: item.durationMs }]) {
      if (part.durationMs === 0) continue
      const day = days.get(part.date) ?? { count: 0, durationMs: 0 }
      days.set(part.date, { count: day.count + 1, durationMs: day.durationMs + part.durationMs })
    }
  }
  return days
}

describe('focus.month', () => {
  it('只返回有内容的日子：专注、完成的任务、写下的想法，各按时刻从早到晚', async () => {
    expect(month()).toEqual([])
    const { project } = env.s.projects.create({ name: '阅读' })
    const task = env.s.tasks.create({ title: '准备报告', projectId: project.id })
    const first = focus('2026-11-03', '09:00', 50 * MINUTE, { taskId: task.id })
    const second = focus('2026-11-03', '10:00', 20 * MINUTE)
    env.s.sessions.rename({ id: second, title: '读论文' })
    env.clock.now = at(SHANGHAI, '2026-11-03', '11:00')
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    env.clock.now = at(SHANGHAI, '2026-11-05', '08:00')
    const own = env.s.entries.create({ body: '  第一行\n\n第二行 ', target: { kind: 'inbox' } })
    env.clock.now += MINUTE
    const ai = env.s.entries.create({ body: '字'.repeat(500), target: { kind: 'inbox' } }, { sourceKind: 'ai_conversation', sourceRef: fakeId('cnv', 1) })

    expect(await env.h['focus.month']({ month: '2026-11' })).toEqual([
      {
        date: '2026-11-03',
        focusMs: 70 * MINUTE,
        sessions: [
          { id: first, taskId: task.id, taskTitle: '准备报告', focusTitle: null, startAt: at(SHANGHAI, '2026-11-03', '09:00'), durationMs: 50 * MINUTE },
          { id: second, taskId: null, taskTitle: null, focusTitle: '读论文', startAt: at(SHANGHAI, '2026-11-03', '10:00'), durationMs: 20 * MINUTE },
        ],
        tasks: [{ id: task.id, title: '准备报告', completedAt: at(SHANGHAI, '2026-11-03', '11:00'), source: 'user' }],
        entries: [],
      },
      {
        date: '2026-11-05',
        focusMs: 0,
        sessions: [],
        tasks: [],
        entries: [
          { id: own.id, text: '第一行 第二行', recordedAt: own.recordedAt, sourceKind: 'user' },
          // 正文只取开头一段
          { id: ai.id, text: '字'.repeat(200), recordedAt: ai.recordedAt, sourceKind: 'ai_conversation' },
        ],
      },
    ])
  })

  it('校验月份参数', () => {
    for (const value of ['2026-13', '2026-1', '2026-11-01', '', '9999-12', 202611]) {
      expectError(() => env.s.focus.month({ month: value as string }), 'daybook/invalid-params', 'month')
    }
  })

  it('改回待办的任务不算，再次完成按新的时刻算；归档的任务照样算，AI 建的带来源', () => {
    const task = env.s.tasks.create({ title: '准备报告' })
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    expect(dayOf('2026-11-11')?.tasks).toHaveLength(1)
    env.s.tasks.setStatus({ id: task.id, status: 'todo' })
    expect(month()).toEqual([])
    env.clock.now = at(SHANGHAI, '2026-11-12', '09:00')
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    env.s.tasks.archive({ id: task.id })
    env.db.prepare("UPDATE tasks SET source = 'ai' WHERE id = ?").run(task.id)
    expect(month().map(day => day.date)).toEqual(['2026-11-12'])
    expect(dayOf('2026-11-12')?.tasks).toMatchObject([{ id: task.id, source: 'ai' }])
  })

  it('跨午夜按天拆开，暂停的时间不算；每条的时刻是那天里开始计时的时刻', () => {
    env.clock.now = at(SHANGHAI, '2026-11-11', '23:50')
    const { id } = env.s.sessions.start({})
    advance(env, 5 * MINUTE)
    env.s.sessions.pause({ id })
    advance(env, 10 * MINUTE)
    env.s.sessions.resume({ id })
    advance(env, 2 * MINUTE)
    env.s.sessions.pause({ id })
    advance(env, 10 * MINUTE)
    env.s.sessions.resume({ id })
    advance(env, 3 * MINUTE)
    env.s.sessions.end({ id })
    const through = focus('2026-11-13', '23:30', HOUR)
    // 每天只有一条：第二天里又暂停过一次，两段合在一起
    const rows = month().map(day => [day.date, day.focusMs, day.sessions.map(item => [item.id, item.startAt, item.durationMs])])
    expect(rows).toEqual([
      ['2026-11-11', 5 * MINUTE, [[id, at(SHANGHAI, '2026-11-11', '23:50'), 5 * MINUTE]]],
      ['2026-11-12', 5 * MINUTE, [[id, at(SHANGHAI, '2026-11-12', '00:05'), 5 * MINUTE]]],
      ['2026-11-13', 30 * MINUTE, [[through, at(SHANGHAI, '2026-11-13', '23:30'), 30 * MINUTE]]],
      ['2026-11-14', 30 * MINUTE, [[through, at(SHANGHAI, '2026-11-14', '00:00'), 30 * MINUTE]]],
    ])
  })

  it('月初月末：0:00 整算新的一天，跨月的一段在两个月里各算各的', () => {
    const crossing = focus('2026-10-31', '23:00', 2 * HOUR)
    env.clock.now = at(SHANGHAI, '2026-12-01', '00:00')
    const task = env.s.tasks.create({ title: '月报' })
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    env.clock.now -= 1
    const entry = env.s.entries.create({ body: '最后一刻', target: { kind: 'inbox' } })

    expect(month('2026-10')).toMatchObject([{ date: '2026-10-31', focusMs: HOUR, sessions: [{ id: crossing }] }])
    expect(month('2026-11')).toMatchObject([
      { date: '2026-11-01', focusMs: HOUR, sessions: [{ id: crossing, startAt: at(SHANGHAI, '2026-11-01') }], tasks: [], entries: [] },
      { date: '2026-11-30', focusMs: 0, sessions: [], tasks: [], entries: [{ id: entry.id }] },
    ])
    expect(month('2026-12')).toMatchObject([{ date: '2026-12-01', sessions: [], tasks: [{ id: task.id }], entries: [] }])
  })

  it('按当前时区切天，换时区后同一批数据落到别的日子', () => {
    focus('2026-11-01', '08:00', HOUR)
    env.s.entries.create({ body: '早上的想法', target: { kind: 'inbox' } })
    expect(month('2026-11').map(day => day.date)).toEqual(['2026-11-01'])
    env.clock.tz = NEW_YORK
    // 上海 11-01 08:00 是纽约 10-31 20:00
    expect(month('2026-11')).toEqual([])
    expect(month('2026-10')).toMatchObject([{ date: '2026-10-31', focusMs: HOUR, entries: [{ text: '早上的想法' }] }])
    // 11-01 夏令时结束，这一天有 25 小时
    env.clock.now = at(NEW_YORK, '2026-11-01')
    const { id } = env.s.sessions.start({})
    advance(env, 25 * HOUR)
    env.s.sessions.end({ id })
    expect(month('2026-11')).toMatchObject([{ date: '2026-11-01', focusMs: 25 * HOUR }])
  })

  it('正在计时的算到现在，待核对的截到最后活动时间，暂停中的不再增加', () => {
    const { id } = env.s.sessions.start({})
    advance(env, 4 * MINUTE)
    expect(dayOf('2026-11-11')).toMatchObject({ focusMs: 4 * MINUTE, sessions: [{ id, durationMs: 4 * MINUTE }] })
    // 心跳还没来得及置待核对标记，也按时间戳截住（和 overview 一致）
    advance(env, 25 * MINUTE, { heartbeat: false })
    expect(dayOf('2026-11-11')?.focusMs).toBe(4 * MINUTE)
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    expect(dayOf('2026-11-11')?.focusMs).toBe(4 * MINUTE)
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    advance(env, 3 * MINUTE)
    expect(dayOf('2026-11-11')?.focusMs).toBe(7 * MINUTE)
    env.s.sessions.pause({ id })
    advance(env, 5 * MINUTE)
    expect(dayOf('2026-11-11')?.focusMs).toBe(7 * MINUTE)
  })

  it('0:00 前开始就停下、第二天才接着计时：三处都只算在第二天，不算进次数为 0 的那天', () => {
    env.clock.now = at(SHANGHAI, '2026-11-10', '23:50')
    const { id } = env.s.sessions.start({})
    env.clock.now = at(SHANGHAI, '2026-11-11', '08:00')
    env.s.sessions.heartbeat(env.clock.now)
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    advance(env, 10 * MINUTE)
    expect(month()).toMatchObject([{ date: '2026-11-11', focusMs: 10 * MINUTE, sessions: [{ id, startAt: at(SHANGHAI, '2026-11-11', '08:00') }] }])
    expect(env.s.focus.overview().today).toEqual({ count: 1, durationMs: 10 * MINUTE })
    expect(env.s.focus.history({}).items[0]?.days).toEqual([{ date: '2026-11-11', durationMs: 10 * MINUTE }])
  })

  it('时钟回拨过的会话，区间早于开始时间也照样算进那天', () => {
    env.clock.now = at(SHANGHAI, '2026-12-01', '00:10')
    const { id } = env.s.sessions.start({})
    advance(env, MINUTE)
    // 回拨到上个月，选「保留已记录的时长，从现在接着算」
    env.clock.now = at(SHANGHAI, '2026-11-30', '23:00')
    env.s.sessions.heartbeat(env.clock.now)
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    // 回拨后还没追上原来的时钟：心跳间隔要短，不然又变成待核对
    for (let i = 0; i < 5; i++) advance(env, MINUTE)
    env.s.sessions.end({ id })
    expect(month('2026-11')).toMatchObject([{ date: '2026-11-30', focusMs: 5 * MINUTE }])
    expect(month('2026-12')).toMatchObject([{ date: '2026-12-01', focusMs: MINUTE }])
  })

  it('外部 Agent 补记的专注带 proposalId', () => {
    const id = focus('2026-11-11', '09:00', MINUTE)
    env.db.prepare('UPDATE work_sessions SET proposal_id = ? WHERE id = ?').run('prp_added', id)
    expect(dayOf('2026-11-11')?.sessions).toMatchObject([{ id, proposalId: 'prp_added' }])
  })

  it('一批数据里每一天都和历史、「今天」对得上', () => {
    env.clock.now = at(SHANGHAI, '2026-11-11', '09:00')
    generateData({ db: env.db, services: env.s, clock: env.clock }, { entries: 200, tasks: 40, blocks: 10, sessions: 400, spanDays: 60 })
    // 再补几段跨午夜的
    tx(env.db, () => {
      for (let i = 1; i <= 5; i++) {
        const start = at(SHANGHAI, addDays('2026-11-11', -i * 7), '23:10')
        env.s.sessions.add({ startAt: start, endAt: start + 3 * HOUR })
      }
    })
    env.s.sessions.start({})
    advance(env, 12 * MINUTE)

    const days = ['2026-09', '2026-10', '2026-11'].flatMap(value => month(value))
    const byDay = new Map(days.filter(day => day.focusMs > 0)
      .map(day => [day.date, { count: day.sessions.length, durationMs: day.focusMs }]))
    expect(new Map([...byDay].sort())).toEqual(new Map([...historyByDay()].sort()))
    expect(byDay.get('2026-11-11')).toEqual(env.s.focus.overview().today)
    expect(days.reduce((sum, day) => sum + day.focusMs, 0)).toBe(env.s.focus.overview().total.durationMs)
    expect(days.reduce((sum, day) => sum + day.entries.length, 0)).toBe(200)
  })
})
