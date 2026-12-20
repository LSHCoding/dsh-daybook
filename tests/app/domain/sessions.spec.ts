import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { adjustIntervals } from '../../../src/app/main/domain/sessions.ts'
import { RECONCILE_GAP_MS } from '../../../src/app/main/domain/index.ts'
import { resolveCaptureTarget } from '../../../src/shared/attribution.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { CLOCK_BACK_TOLERANCE_MS, sessionDurationMs, sessionElapsed } from '../../../src/shared/time-rules.ts'
import type { ReconcileInfo, ReconcileOption } from '../../../src/shared/types.ts'
import { advance, at, count, createEnv, expectError, fakeId, HOUR, MINUTE, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv
let taskId: string

beforeEach(() => {
  env = createEnv()
  const { project } = env.s.projects.create({ name: '完成一个小规模方案验证' })
  taskId = env.s.tasks.create({ title: '实现最小对照', projectId: project.id }).id
})

afterEach(() => {
  env.close()
})

const duration = (sessionId: string): number => {
  const session = env.s.sessions.detail({ id: sessionId }).session
  return sessionDurationMs(session.intervals, env.clock.now)
}

describe('forBlocks', () => {
  it('只返回关联到这些块的会话；空数组返回空；超过 500 个块被拒', async () => {
    const t0 = env.clock.now
    const a = env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: t0, endAt: t0 + HOUR, note: '' })
    const b = env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: t0 + 2 * HOUR, endAt: t0 + 3 * HOUR, note: '' })
    const linked = env.s.sessions.start({ taskId, blockId: a.id })
    env.s.sessions.end({ id: linked.id })
    env.s.sessions.start({ taskId })
    expect((await env.h['sessions.forBlocks']({ blockIds: [a.id] })).map(s => s.id)).toEqual([linked.id])
    expect(await env.h['sessions.forBlocks']({ blockIds: [b.id] })).toEqual([])
    expect(await env.h['sessions.forBlocks']({ blockIds: [] })).toEqual([])
    const many = Array.from({ length: 501 }, (_, i) => fakeId('block', i + 1))
    expectError(() => env.h['sessions.forBlocks']({ blockIds: many }), 'daybook/invalid-params')
  })
})

describe('计时（R-01）', () => {
  it('开始、暂停、继续、结束：时长是各运行区间之和，暂停次数由程序记', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    expect(session).toMatchObject({ status: 'running', taskId, startedAt: t0, endedAt: null, pauseCount: 0, tz: SHANGHAI, reconcilePending: false })
    expect(session.intervals).toEqual([{ startAt: t0, endAt: null }])
    advance(env, 25 * MINUTE)
    const paused = env.s.sessions.pause({ id: session.id })
    expect(paused).toMatchObject({ status: 'paused', pauseCount: 1, lastActivityAt: env.clock.now })
    advance(env, 15 * MINUTE)
    env.s.sessions.resume({ id: session.id })
    advance(env, 20 * MINUTE)
    const ended = env.s.sessions.end({ id: session.id })
    expect(ended.status).toBe('ended')
    expect(ended.endedAt).toBe(env.clock.now)
    expect(ended.intervals).toEqual([
      { startAt: t0, endAt: t0 + 25 * MINUTE },
      { startAt: t0 + 40 * MINUTE, endAt: t0 + 60 * MINUTE },
    ])
    expect(sessionDurationMs(ended.intervals, env.clock.now + HOUR)).toBe(45 * MINUTE)
    expect(env.emitted.at(-1)).toEqual(['sessions', 'tasks'])
  })

  it('同一时间最多一个未结束会话；结束后可以再开始', () => {
    const other = env.s.tasks.create({ title: '整理结果' })
    const first = env.s.sessions.start({ taskId })
    expectError(() => env.s.sessions.start({ taskId: other.id }), 'daybook/session/already-open', first.id)
    env.s.sessions.pause({ id: first.id })
    expectError(() => env.s.sessions.start({ taskId: other.id }), 'daybook/session/already-open', first.id)
    env.s.sessions.end({ id: first.id })
    expect(env.s.sessions.start({ taskId: other.id }).taskId).toBe(other.id)
    expect(count(env.db, 'work_sessions', "status != 'ended'")).toBe(1)
  })

  it('独立专注的计时区间可以读写，并占用同一个未结束会话名额', async () => {
    const startedAt = env.clock.now
    const session = await env.h['sessions.start']({})
    const { id } = session
    expect(session).toMatchObject({ taskId: null, blockId: null, status: 'running' })
    expect(env.s.sessions.current()).toMatchObject({ session: { id }, taskTitle: null, projectName: null })
    expectError(() => env.s.sessions.start({ taskId }), 'daybook/session/already-open', id)
    advance(env, MINUTE)
    env.s.sessions.pause({ id })
    advance(env, MINUTE)
    env.s.sessions.resume({ id })
    advance(env, MINUTE)
    expect(env.s.sessions.end({ id })).toMatchObject({ taskId: null, blockId: null, status: 'ended' })
    expect(env.s.sessions.range({ from: startedAt, to: env.clock.now })).toMatchObject([
      { sessionId: id, taskId: null, taskTitle: null, startAt: startedAt, endAt: startedAt + MINUTE },
      { sessionId: id, taskId: null, taskTitle: null, startAt: startedAt + 2 * MINUTE, endAt: env.clock.now },
    ])
    expect(env.s.tasks.detail({ id: taskId }).sessions).toEqual([])
  })

  it('结束会话不勾选任务，不要求总结（AT-04）', () => {
    const session = env.s.sessions.start({ taskId })
    advance(env, 30 * MINUTE)
    env.s.sessions.end({ id: session.id })
    const task = env.s.tasks.find(taskId)
    expect(task?.status).toBe('todo')
    expect(task?.completedAt).toBeNull()
    expectError(() => env.s.sessions.end({ id: session.id }), 'daybook/session/not-open')
    expectError(() => env.s.sessions.pause({ id: session.id }), 'daybook/session/not-open')
  })

  it('从计划块开始的会话关联该块；块必须属于这个任务；归档的任务不能开始', () => {
    const block = env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    const other = env.s.tasks.create({ title: '其他' })
    expectError(() => env.s.sessions.start({ blockId: block.id }), 'daybook/invalid-params', 'blockId')
    expectError(() => env.s.sessions.start({ taskId: other.id, blockId: block.id }), 'daybook/invalid-params', 'blockId')
    expectError(() => env.s.sessions.start({ taskId, blockId: 'blk_00000000000000000000000000000009' }), 'daybook/not-found', 'block')
    expect(env.s.sessions.start({ taskId, blockId: block.id }).blockId).toBe(block.id)
    const archived = env.s.tasks.create({ title: '归档的' })
    env.s.tasks.archive({ id: archived.id })
    env.s.sessions.end({ id: env.s.sessions.current()!.session.id })
    expectError(() => env.s.sessions.start({ taskId: archived.id }), 'daybook/task/archived')
  })

  it('会话可以跨本地午夜（时间块不行）', () => {
    env.clock.now = at(SHANGHAI, '2026-11-11', '23:50')
    const session = env.s.sessions.start({ taskId })
    advance(env, 20 * MINUTE)
    const ended = env.s.sessions.end({ id: session.id })
    expect(ended.endedAt).toBe(at(SHANGHAI, '2026-11-12', '00:10'))
    expect(duration(session.id)).toBe(20 * MINUTE)
  })

  it('current 与 detail：任务名、项目名、会话里的记录', () => {
    expect(env.s.sessions.current()).toBeNull()
    const session = env.s.sessions.start({ taskId })
    const current = env.s.sessions.current()
    expect(current).toMatchObject({ taskTitle: '实现最小对照', projectName: '完成一个小规模方案验证' })
    expect(current?.session.id).toBe(session.id)
    env.s.entries.create({ body: '会话里的记录', target: { kind: 'session', id: session.id } })
    const detail = env.s.sessions.detail({ id: session.id })
    expect(detail.entries.map(e => e.entry.body)).toEqual(['会话里的记录'])
    expect(detail.taskTitle).toBe('实现最小对照')
  })
})

describe('补记专注', () => {
  it('任务的补记：出现在任务的会话里，时长按起止算，不改任务状态和计划块', () => {
    const block = env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: env.clock.now, endAt: env.clock.now + HOUR, note: '' })
    const t0 = env.clock.now
    advance(env, 3 * HOUR)
    const startAt = t0 + 30 * MINUTE
    const endAt = t0 + 90 * MINUTE
    const session = env.s.sessions.add({ taskId, startAt, endAt })
    expect(session).toMatchObject({
      taskId, blockId: null, status: 'ended', startedAt: startAt, endedAt: endAt, lastActivityAt: endAt, pauseCount: 0, reconcilePending: false,
      tz: SHANGHAI,
    })
    expect(session.intervals).toEqual([{ startAt, endAt }])
    expect(env.emitted.at(-1)).toEqual(['sessions', 'tasks'])
    const detail = env.s.tasks.detail({ id: taskId })
    expect(detail.sessions.map(item => item.id)).toEqual([session.id])
    expect(sessionDurationMs(detail.sessions[0]!.intervals, env.clock.now)).toBe(HOUR)
    expect(env.s.sessions.range({ from: startAt, to: endAt })).toMatchObject([{ sessionId: session.id, taskId, startAt, endAt }])
    const task = env.s.tasks.find(taskId)
    expect(task?.status).toBe('todo')
    expect(task?.completedAt).toBeNull()
    expect(env.s.blocks.get({ id: block.id })).toMatchObject({ block: { block: { startAt: t0, endAt: t0 + HOUR } } })
    expect(env.s.sessions.current()).toBeNull()
  })

  it('常用事项的补记复制事项标题；不指定目标就是没有标题的独立专注', () => {
    const item = env.s.focus.createItem({ title: '阅读' })
    const t0 = env.clock.now
    advance(env, 2 * HOUR)
    const withItem = env.s.sessions.add({ focusItemId: item.id, startAt: t0, endAt: t0 + 20 * MINUTE })
    expect(withItem).toMatchObject({ taskId: null, blockId: null, focusTitle: '阅读', status: 'ended' })
    const standalone = env.s.sessions.add({ startAt: t0 + 30 * MINUTE, endAt: t0 + 45 * MINUTE })
    expect(standalone).toMatchObject({ taskId: null, blockId: null, status: 'ended' })
    expect(standalone.focusTitle ?? null).toBeNull()
    expect(duration(standalone.id)).toBe(15 * MINUTE)
    // 常用事项之后被删，补记的会话保留复制下来的标题
    env.s.focus.removeItem({ id: item.id })
    expect(env.s.sessions.detail({ id: withItem.id }).session.focusTitle).toBe('阅读')
  })

  it('起止不合理时拒绝：开始不早于结束，或结束晚于现在', () => {
    const t0 = env.clock.now
    advance(env, 2 * HOUR)
    expectError(() => env.s.sessions.add({ taskId, startAt: t0 + HOUR, endAt: t0 + HOUR }), 'daybook/session/invalid-range')
    expectError(() => env.s.sessions.add({ taskId, startAt: t0 + HOUR, endAt: t0 + 30 * MINUTE }), 'daybook/session/invalid-range')
    expectError(() => env.s.sessions.add({ taskId, startAt: t0 + HOUR, endAt: env.clock.now + 1 }), 'daybook/session/invalid-range')
    // 结束正好是现在可以
    expect(env.s.sessions.add({ taskId, startAt: t0 + HOUR, endAt: env.clock.now }).endedAt).toBe(env.clock.now)
    expect(count(env.db, 'work_sessions')).toBe(1)
  })

  it('补记一段最长 24 小时：正好 24 小时可以，多一分钟拒绝；计时会话不受这条限制（审查 #28）', () => {
    advance(env, 50 * HOUR)
    const end = env.clock.now
    expectError(() => env.s.sessions.add({ taskId, startAt: end - 24 * HOUR - MINUTE, endAt: end }), 'daybook/session/invalid-range')
    expectError(() => env.s.sessions.add({ taskId, startAt: end - 30 * 24 * HOUR, endAt: end }), 'daybook/session/invalid-range')
    expect(count(env.db, 'work_sessions')).toBe(0)
    expect(env.s.sessions.add({ taskId, startAt: end - 24 * HOUR, endAt: end }).endedAt).toBe(end)
  })

  it('任务和常用事项不能同时给；任务归档、项目归档、对象不存在时拒绝，不写数据', () => {
    const item = env.s.focus.createItem({ title: '阅读' })
    const t0 = env.clock.now
    advance(env, 2 * HOUR)
    const range = { startAt: t0, endAt: t0 + HOUR }
    expectError(() => env.s.sessions.add({ taskId, focusItemId: item.id, ...range }), 'daybook/invalid-params', 'focusItemId')
    expectError(() => env.s.sessions.add({ focusItemId: fakeId('fci', 9), ...range }), 'daybook/not-found', 'focusItem')
    expectError(() => env.s.sessions.add({ taskId: fakeId('tsk', 9), ...range }), 'daybook/not-found', 'task')
    env.s.tasks.archive({ id: taskId })
    expectError(() => env.s.sessions.add({ taskId, ...range }), 'daybook/task/archived')
    env.s.tasks.unarchive({ id: taskId })
    env.s.projects.archive({ id: env.s.tasks.find(taskId)!.projectId! })
    expectError(() => env.s.sessions.add({ taskId, ...range }), 'daybook/project/archived')
    expect(count(env.db, 'work_sessions')).toBe(0)
    expect(count(env.db, 'session_intervals')).toBe(0)
  })

  it('计时中也能补记，正在计时的会话不受影响', () => {
    const t0 = env.clock.now
    const running = env.s.sessions.start({ taskId })
    advance(env, 2 * HOUR)
    const added = env.s.sessions.add({ startAt: t0 - 3 * HOUR, endAt: t0 - 2 * HOUR })
    expect(added.status).toBe('ended')
    const after = env.s.sessions.current()
    expect(after?.session).toEqual(env.s.sessions.detail({ id: running.id }).session)
    expect(after?.session).toMatchObject({ id: running.id, status: 'running', endedAt: null, intervals: [{ startAt: t0, endAt: null }] })
    expect(count(env.db, 'work_sessions', "status != 'ended'")).toBe(1)
    // 补记的会话可以像计时的会话一样修正和删除
    const corrected = env.s.sessions.correct({ id: added.id, endAt: t0 - 90 * MINUTE })
    expect(corrected.intervals).toEqual([{ startAt: t0 - 3 * HOUR, endAt: t0 - 90 * MINUTE }])
    env.s.sessions.remove({ id: added.id })
    expect(count(env.db, 'work_sessions')).toBe(1)
  })
})

describe('周视图的实际专注区间', () => {
  it('按半开区间查询实际计时，保留原始起止，跳过暂停和零长区间', async () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    env.s.sessions.pause({ id: session.id })
    advance(env, MINUTE)
    env.s.sessions.resume({ id: session.id })
    advance(env, 3 * MINUTE)
    env.s.sessions.pause({ id: session.id })
    advance(env, 2 * MINUTE)
    env.s.sessions.resume({ id: session.id })
    advance(env, 2 * MINUTE)
    env.s.sessions.end({ id: session.id })

    const from = t0 + 2 * MINUTE
    const to = t0 + 7 * MINUTE
    const intervals = await env.h['sessions.range']({ from, to })
    const projectColor = env.s.tasks.detail({ id: taskId }).project?.color
    const taskFields = { sessionId: session.id, taskId, taskTitle: '实现最小对照', projectColor }
    expect(intervals).toMatchObject([
      { ...taskFields, startAt: t0 + MINUTE, endAt: t0 + 4 * MINUTE },
      { ...taskFields, startAt: t0 + 6 * MINUTE, endAt: t0 + 8 * MINUTE },
    ])
    expect(new Set(intervals.map(interval => interval.intervalId)).size).toBe(2)
    expect(await env.h['sessions.range']({ from: t0 - MINUTE, to: t0 + MINUTE })).toEqual([])
    expect(await env.h['sessions.range']({ from: t0 + 4 * MINUTE, to: t0 + 6 * MINUTE })).toEqual([])
    expectError(() => env.h['sessions.range']({ from, to: from }), 'daybook/invalid-params', 'to')
  })

  it('正在计时的区间可随时钟显示，待核对的区间只显示到最后活动时刻', () => {
    const startAt = env.clock.now
    const session = env.s.sessions.start({ taskId })
    const range = { from: startAt, to: startAt + HOUR }
    expect(env.s.sessions.range(range)).toMatchObject([{ sessionId: session.id, startAt, endAt: null }])
    advance(env, 2 * MINUTE)
    const lastActivityAt = env.clock.now
    expect(env.s.sessions.range(range)).toMatchObject([{ sessionId: session.id, startAt, endAt: null }])
    expect(env.s.sessions.range({ from: lastActivityAt + MINUTE, to: range.to })).toEqual([])
    advance(env, RECONCILE_GAP_MS + MINUTE, { heartbeat: false })
    expect(env.s.sessions.range(range)).toMatchObject([{ sessionId: session.id, startAt, endAt: lastActivityAt }])
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    expect(env.s.sessions.range(range)).toMatchObject([{ sessionId: session.id, startAt, endAt: lastActivityAt }])
    expect(env.s.sessions.range({ from: lastActivityAt, to: range.to })).toEqual([])
  })
})

describe('修正与删除（R-01、T-05）', () => {
  it('只修正已结束的会话；保留标记和原值；起点提前时首段跟着提前', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    advance(env, 30 * MINUTE)
    expectError(() => env.s.sessions.correct({ id: session.id, startAt: t0 - 10 * MINUTE }), 'daybook/session/not-ended')
    env.s.sessions.end({ id: session.id })
    env.clock.now += HOUR
    const corrected = env.s.sessions.correct({ id: session.id, startAt: t0 - 10 * MINUTE, note: '忘了点开始' })
    expect(corrected.startedAt).toBe(t0 - 10 * MINUTE)
    expect(corrected.intervals).toEqual([{ startAt: t0 - 10 * MINUTE, endAt: t0 + 30 * MINUTE }])
    expect(corrected.corrections).toEqual([
      { kind: 'start', oldValue: String(t0), newValue: String(t0 - 10 * MINUTE), correctedAt: env.clock.now, note: '忘了点开始' },
    ])
    const later = env.s.sessions.correct({ id: session.id, endAt: t0 + 45 * MINUTE })
    expect(later.endedAt).toBe(t0 + 45 * MINUTE)
    expect(later.corrections.map(c => c.kind)).toEqual(['start', 'end'])
    expect(duration(session.id)).toBe(55 * MINUTE)
  })

  it('修正后的起止不合理时拒绝', () => {
    const session = env.s.sessions.start({ taskId })
    advance(env, 30 * MINUTE)
    const ended = env.s.sessions.end({ id: session.id })
    expectError(() => env.s.sessions.correct({ id: session.id, startAt: ended.endedAt! }), 'daybook/session/invalid-correction')
    expectError(() => env.s.sessions.correct({ id: session.id, endAt: env.clock.now + HOUR }), 'daybook/session/invalid-correction')
    expect(env.s.sessions.correct({ id: session.id }).corrections).toEqual([])
  })

  it('区间调整：裁剪、延伸、结束时暂停不把暂停算进去', () => {
    const intervals = [{ startAt: 10, endAt: 20 }, { startAt: 30, endAt: 40 }]
    // 起点挪进第一段：裁剪
    expect(adjustIntervals(intervals, 10, 40, 15, 40)).toEqual([{ startAt: 15, endAt: 20 }, { startAt: 30, endAt: 40 }])
    // 起点挪进暂停的空档：第一段整段去掉
    expect(adjustIntervals(intervals, 10, 40, 25, 40)).toEqual([{ startAt: 30, endAt: 40 }])
    // 终点推后：结束时在计时，末段延长
    expect(adjustIntervals(intervals, 10, 40, 10, 50)).toEqual([{ startAt: 10, endAt: 20 }, { startAt: 30, endAt: 50 }])
    // 结束时是暂停的（末段在 40 结束，会话在 45 结束）：终点推后只改结束时间
    expect(adjustIntervals(intervals, 10, 45, 10, 60)).toEqual(intervals)
    // 新起止和原区间不相交：用整段代替
    expect(adjustIntervals(intervals, 10, 40, 100, 130)).toEqual([{ startAt: 100, endAt: 130 }])
  })

  it('区间调整：时钟回拨留下的重叠区间和早于开始时间的区间（C35）', () => {
    const overlapped = [{ startAt: 0, endAt: 30 }, { startAt: 10, endAt: 15 }]
    // 终点推后：延长走到原终点的那段，不管它排第几
    expect(adjustIntervals(overlapped, 0, 30, 0, 40)).toEqual([{ startAt: 0, endAt: 40 }, { startAt: 10, endAt: 15 }])
    const before = [{ startAt: -15, endAt: -10 }, { startAt: 0, endAt: 5 }]
    // 只改结束时间：回拨到开始之前的那段不被裁掉
    expect(adjustIntervals(before, 0, 5, 0, 4)).toEqual([{ startAt: -15, endAt: -10 }, { startAt: 0, endAt: 4 }])
    // 起点提前：覆盖原起点的那段跟着提前，另一段不动
    expect(adjustIntervals(before, 0, 5, -5, 5)).toEqual([{ startAt: -15, endAt: -10 }, { startAt: -5, endAt: 5 }])
    // 起点挪后才裁掉新起点之前的部分
    expect(adjustIntervals(before, 0, 5, 2, 5)).toEqual([{ startAt: 2, endAt: 5 }])
  })

  describe('多次修正都从第一次修正之前的区间算（审查 S3-data-2）', () => {
    let t0: number
    let sessionId: string
    const minutes = (m: number): number => t0 + m * MINUTE
    const shape = (): Array<[number, number]> => env.s.sessions.detail({ id: sessionId }).session.intervals
      .map(iv => [(iv.startAt - t0) / MINUTE, ((iv.endAt ?? 0) - t0) / MINUTE])
    const originalRows = (): unknown[] => env.db.prepare('SELECT * FROM session_originals WHERE session_id = ?').all(sessionId)

    beforeEach(() => {
      // 运行 0–9、暂停 9–18、运行 18–27
      t0 = env.clock.now
      sessionId = env.s.sessions.start({ taskId }).id
      advance(env, 9 * MINUTE)
      env.s.sessions.pause({ id: sessionId })
      advance(env, 9 * MINUTE)
      env.s.sessions.resume({ id: sessionId })
      advance(env, 9 * MINUTE)
      env.s.sessions.end({ id: sessionId })
      env.clock.now += 2 * HOUR
    })

    it('结束改短再改回：暂停还是暂停，时长回到 18 分钟', () => {
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      expect(shape()).toEqual([[0, 5]])
      const back = env.s.sessions.correct({ id: sessionId, endAt: minutes(27) })
      expect(shape()).toEqual([[0, 9], [18, 27]])
      expect(duration(sessionId)).toBe(18 * MINUTE)
      // 修正记录照常记下每一次的原值和新值
      expect(back.corrections.map(c => [c.kind, c.oldValue, c.newValue])).toEqual([
        ['end', String(minutes(27)), String(minutes(5))],
        ['end', String(minutes(5)), String(minutes(27))],
      ])
    })

    it('结束改进暂停再改回：末段不丢', () => {
      env.s.sessions.correct({ id: sessionId, endAt: minutes(12) })
      expect(shape()).toEqual([[0, 9]])
      env.s.sessions.correct({ id: sessionId, endAt: minutes(27) })
      expect(shape()).toEqual([[0, 9], [18, 27]])
    })

    it('起点越过暂停再改回：首段和暂停都还原', () => {
      env.s.sessions.correct({ id: sessionId, startAt: minutes(20) })
      expect(shape()).toEqual([[20, 27]])
      env.s.sessions.correct({ id: sessionId, startAt: minutes(0) })
      expect(shape()).toEqual([[0, 9], [18, 27]])
    })

    it('改短之后延长到原终点之外：末段延长，暂停不算进去', () => {
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      env.s.sessions.correct({ id: sessionId, endAt: minutes(40) })
      expect(shape()).toEqual([[0, 9], [18, 40]])
      expect(duration(sessionId)).toBe(31 * MINUTE)
    })

    it('原始值只在第一次修正时写入，之后不变；没有改动的修正不写', () => {
      expect(originalRows()).toEqual([])
      env.s.sessions.correct({ id: sessionId })
      expect(originalRows()).toEqual([])
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      const first = originalRows()
      expect(first).toEqual([{
        session_id: sessionId,
        started_at: t0,
        ended_at: minutes(27),
        intervals_json: JSON.stringify([{ startAt: t0, endAt: minutes(9) }, { startAt: minutes(18), endAt: minutes(27) }]),
      }])
      env.s.sessions.correct({ id: sessionId, endAt: minutes(12) })
      env.s.sessions.correct({ id: sessionId, startAt: minutes(3) })
      expect(originalRows()).toEqual(first)
    })

    it('结构版本 1 时修正过、没有原始行的会话：以当前区间作基线，之后的修正从这份基线算', () => {
      // 版本 1 的修正已经把暂停并进了整段：只有当前区间这份数据
      env.db.prepare('DELETE FROM session_intervals WHERE session_id = ?').run(sessionId)
      env.db.prepare('INSERT INTO session_intervals (session_id, start_at, end_at) VALUES (?, ?, ?)').run(sessionId, t0, minutes(27))
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      expect(originalRows()).toEqual([{
        session_id: sessionId,
        started_at: t0,
        ended_at: minutes(27),
        intervals_json: JSON.stringify([{ startAt: t0, endAt: minutes(27) }]),
      }])
      env.s.sessions.correct({ id: sessionId, endAt: minutes(27) })
      expect(shape()).toEqual([[0, 27]])
    })

    it('修正失败时不写原始值', () => {
      expectError(() => env.s.sessions.correct({ id: sessionId, endAt: env.clock.now + HOUR }), 'daybook/session/invalid-correction')
      expect(originalRows()).toEqual([])
    })

    it('原始值读不出来时报 internal，区间和起止不改（不拿错的基线去改）', () => {
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      env.db.prepare("UPDATE session_originals SET intervals_json = 'not json' WHERE session_id = ?").run(sessionId)
      expectError(() => env.s.sessions.correct({ id: sessionId, endAt: minutes(27) }), 'daybook/internal')
      expect(shape()).toEqual([[0, 5]])
      expect(env.s.sessions.detail({ id: sessionId }).session.endedAt).toBe(minutes(5))
    })

    it('删除会话时原始值一起删除', () => {
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      env.s.sessions.remove({ id: sessionId })
      expect(count(env.db, 'session_originals')).toBe(0)
    })
  })

  it('删除会话：区间和修正一起删除；会话里的记录保留并改为直接关联任务', () => {
    const session = env.s.sessions.start({ taskId })
    const entry = env.s.entries.create({ body: '会话里的记录', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })
    env.s.sessions.remove({ id: session.id })
    expect(count(env.db, 'work_sessions')).toBe(0)
    expect(count(env.db, 'session_intervals')).toBe(0)
    const after = env.s.entries.get({ id: entry.id }).entry
    expect(after).toMatchObject({ sessionId: null, taskId, body: '会话里的记录', updatedAt: entry.updatedAt })
    expect(env.s.tasks.detail({ id: taskId }).entries.map(e => e.entry.id)).toEqual([entry.id])
    expectError(() => env.s.sessions.remove({ id: session.id }), 'daybook/not-found', 'session')
  })
})

describe('心跳与待核对（9.7、AT-11）', () => {
  it('心跳先比对间隔再刷新：10 分钟内刷新最后活动时间；超过则置为待核对且不刷新', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    env.clock.now = t0 + 30_000
    expect(env.s.sessions.heartbeat(env.clock.now)).toBeNull()
    expect(env.s.sessions.current()?.session.lastActivityAt).toBe(t0 + 30_000)
    // 休眠 11 分钟后醒来的第一次心跳
    env.clock.now = t0 + 30_000 + 11 * MINUTE
    const info = env.s.sessions.heartbeat(env.clock.now)
    expect(info).toMatchObject({ reason: 'long-gap', lastActivityAt: t0 + 30_000, gapMs: 11 * MINUTE, taskTitle: '实现最小对照' })
    expect(info?.session.reconcilePending).toBe(true)
    expect(env.s.sessions.current()?.session.lastActivityAt).toBe(t0 + 30_000)
    // 心跳的返回值就是通知，不再走 reconcileNeeded
    expect(env.reconcileEvents).toEqual([])
    // 待核对期间心跳不再刷新、也不重复报告
    env.clock.now += 30_000
    expect(env.s.sessions.heartbeat(env.clock.now)).toBeNull()
    expect(env.s.sessions.current()?.session.lastActivityAt).toBe(t0 + 30_000)
    expect(env.s.sessions.pendingReconcile()).toMatchObject({ reason: 'long-gap', lastActivityAt: t0 + 30_000 })
    expect(env.s.sessions.pendingReconcile()?.session.id).toBe(session.id)
  })

  it('恰好 10 分钟不算长空白', () => {
    env.s.sessions.start({ taskId })
    env.clock.now += RECONCILE_GAP_MS
    expect(env.s.sessions.heartbeat()).toBeNull()
    expect(env.s.sessions.pendingReconcile()).toBeNull()
  })

  it('gateOpenSession（读材料之前也走它）：间隔没超过阈值时什么都不改；超过才转为待核对，只通知一次', () => {
    expect(env.s.sessions.gateOpenSession()).toBe(false)
    const session = env.s.sessions.start({ taskId })
    const emitted = env.emitted.length
    env.clock.now += RECONCILE_GAP_MS
    expect(env.s.sessions.gateOpenSession()).toBe(false)
    expect(env.emitted).toHaveLength(emitted)
    expect(env.s.sessions.current()?.session).toMatchObject({ reconcilePending: false, updatedAt: session.updatedAt })
    env.clock.now += 1
    expect(env.s.sessions.gateOpenSession()).toBe(true)
    expect(env.s.sessions.current()?.session).toMatchObject({ reconcilePending: true, lastActivityAt: session.lastActivityAt })
    expect(env.reconcileEvents.map(info => info.reason)).toEqual(['long-gap'])
    expect(env.s.sessions.gateOpenSession()).toBe(true)
    expect(env.reconcileEvents).toHaveLength(1)
  })

  it('唤醒后先保存一条记录：记录照常保存，空白不算进会话（不刷新最后活动时间）', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    advance(env, 5 * MINUTE)
    env.clock.now += 40 * MINUTE
    const entry = env.s.entries.create({ body: '醒来记一条', target: { kind: 'inbox' } })
    expect(entry.recordedAt).toBe(env.clock.now)
    const pending = env.s.sessions.pendingReconcile()
    expect(pending?.lastActivityAt).toBe(t0 + 5 * MINUTE)
    expect(env.reconcileEvents.map(e => [e.session.id, e.reason])).toEqual([[session.id, 'long-gap']])
    expect(env.emitted.at(-1)).toEqual(['entries', 'sessions'])
    // 以最后活动时间结束：时长只到睡着之前
    env.s.sessions.reconcile({ id: session.id, option: 'end-at-last-activity' })
    expect(duration(session.id)).toBe(5 * MINUTE)
  })

  it('一直有心跳时保存记录也刷新最后活动时间', () => {
    const session = env.s.sessions.start({ taskId })
    advance(env, 4 * MINUTE, { heartbeat: false })
    env.s.entries.create({ body: '记一条', target: { kind: 'session', id: session.id } })
    expect(env.s.sessions.current()?.session.lastActivityAt).toBe(env.clock.now)
  })

  it('长空白后的状态变化报 reconcile-pending：待核对标记已提交，会话不改；待核对期间再操作同样被拒，并通知打开核对对话框', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    env.clock.now = t0 + 30 * MINUTE
    const emittedBefore = env.emitted.length
    // 不能原样返回会话当作成功：界面会以为已经暂停或结束了
    expectError(() => env.s.sessions.pause({ id: session.id }), 'daybook/session/reconcile-pending')
    // 抛错之前，这次新置的待核对标记已经提交（没有挂着的事务，库里读得到），只通知会话有变
    expect(env.db.isTransaction).toBe(false)
    expect(count(env.db, 'work_sessions', 'id = ? AND reconcile_pending = 1', session.id)).toBe(1)
    expect(env.emitted.slice(emittedBefore)).toEqual([['sessions']])
    const unchanged = (): void => {
      const current = env.s.sessions.detail({ id: session.id }).session
      expect(current).toMatchObject({ status: 'running', reconcilePending: true, pauseCount: 0, lastActivityAt: t0, endedAt: null })
      expect(current.intervals).toEqual([{ startAt: t0, endAt: null }])
    }
    unchanged()
    expect(env.reconcileEvents).toHaveLength(1)
    expectError(() => env.s.sessions.end({ id: session.id }), 'daybook/session/reconcile-pending')
    expectError(() => env.h['sessions.resume']({ id: session.id }), 'daybook/session/reconcile-pending')
    unchanged()
    // 已经待核对时什么都没改，不发 data.changed；每次被拒都请外壳再打开核对对话框
    expect(env.emitted.slice(emittedBefore)).toEqual([['sessions']])
    expect(env.reconcileEvents).toHaveLength(3)
    expect(env.reconcileEvents.every(e => e.session.id === session.id && e.lastActivityAt === t0)).toBe(true)
    // 核对之后照常操作
    env.s.sessions.reconcile({ id: session.id, option: 'discard-gap' })
    expect(env.s.sessions.pause({ id: session.id })).toMatchObject({ status: 'paused', pauseCount: 1 })
  })

  it('待核对期间快速记录不自动归属到它（按暂停处理）', () => {
    const session = env.s.sessions.start({ taskId })
    const running = env.s.sessions.attributionSession()
    expect(running).toEqual({ id: session.id, status: 'running', taskTitle: '实现最小对照', projectName: '完成一个小规模方案验证' })
    expect(resolveCaptureTarget({ explicit: null, session: running, pageContext: null }).target).toEqual({ kind: 'session', id: session.id })
    env.clock.now += 20 * MINUTE
    env.s.sessions.heartbeat()
    const pending = env.s.sessions.attributionSession()
    expect(pending?.status).toBe('paused')
    expect(resolveCaptureTarget({ explicit: null, session: pending, pageContext: null }).target).toEqual({ kind: 'inbox' })
  })

  it('唤醒后第一次心跳之前就呼出小窗：按时间戳判为待核对，第一条记录不挂到睡前的任务（N-09、R-02）', () => {
    const session = env.s.sessions.start({ taskId })
    advance(env, 5 * MINUTE)
    // 合上盖子 2 小时，醒来后心跳还没跑
    env.clock.now += 2 * HOUR
    const woke = env.s.sessions.attributionSession()
    expect(woke?.status).toBe('paused')
    // 只读：标记由下一次心跳或保存记录时的比对来置
    expect(env.s.sessions.pendingReconcile()).toBeNull()
    const label = resolveCaptureTarget({ explicit: null, session: woke, pageContext: null })
    expect(label.rule).toBe('inbox')
    const entry = env.s.entries.create({ body: '醒来记一条', target: label.target })
    expect(entry).toMatchObject({ sessionId: null, taskId: null })
    expect(env.s.sessions.pendingReconcile()?.session.id).toBe(session.id)
    // 恰好 10 分钟不算长空白，照常自动归属
    env.s.sessions.reconcile({ id: session.id, option: 'continue' })
    env.clock.now += RECONCILE_GAP_MS
    expect(env.s.sessions.attributionSession()?.status).toBe('running')
  })

  it('会话的任务或项目已归档时不作为自动归属（保存时那个目标会失效）', () => {
    const session = env.s.sessions.start({ taskId })
    env.s.tasks.archive({ id: taskId })
    expect(env.s.sessions.attributionSession()).toBeNull()
    env.s.tasks.unarchive({ id: taskId })
    expect(env.s.sessions.attributionSession()?.id).toBe(session.id)
    env.s.projects.archive({ id: env.s.tasks.find(taskId)!.projectId! })
    expect(env.s.sessions.attributionSession()).toBeNull()
  })

  it('启动时未结束的会话一律待核对（崩溃、强制退出、保持会话），含暂停中的', () => {
    const session = env.s.sessions.start({ taskId })
    advance(env, 10 * MINUTE)
    env.s.sessions.pause({ id: session.id })
    const lastActivity = env.clock.now
    // 模拟强制退出后重启
    env.reopen()
    env.clock.now += 3 * HOUR
    const info = env.s.sessions.markOpenSessionsPendingOnStartup()
    expect(info).toMatchObject({ reason: 'startup', lastActivityAt: lastActivity, gapMs: 3 * HOUR })
    expect(info?.session).toMatchObject({ id: session.id, status: 'paused', reconcilePending: true })
    expect(env.s.sessions.pendingReconcile()?.reason).toBe('startup')
    // 没有未结束的会话时什么都不做
    env.s.sessions.reconcile({ id: session.id, option: 'end-at-last-activity' })
    expect(env.s.sessions.markOpenSessionsPendingOnStartup()).toBeNull()
  })

  it('退出时选「保持会话」：退出时刻记为最后活动时间并置为待核对；长空白之后退出不把空白算进来', () => {
    const t0 = env.clock.now
    const session = env.s.sessions.start({ taskId })
    advance(env, 6 * MINUTE)
    expect(env.s.sessions.markPendingOnQuit()).toBe(true)
    expect(env.s.sessions.pendingReconcile()?.lastActivityAt).toBe(t0 + 6 * MINUTE)
    env.s.sessions.reconcile({ id: session.id, option: 'continue' })
    env.clock.now += HOUR
    expect(env.s.sessions.markPendingOnQuit()).toBe(true)
    expect(env.s.sessions.pendingReconcile()?.lastActivityAt).toBe(t0 + 6 * MINUTE)
  })
})

describe('核对的四个选项（9.7）', () => {
  let sessionId: string
  let t0: number
  let lastActivity: number

  beforeEach(() => {
    t0 = env.clock.now
    sessionId = env.s.sessions.start({ taskId }).id
    advance(env, 20 * MINUTE)
    lastActivity = env.clock.now
    // 合上盖子 2 小时，醒来后心跳检测到长空白；对话框挂了 5 分钟才选
    env.clock.now += 2 * HOUR
    env.s.sessions.heartbeat()
    env.clock.now += 5 * MINUTE
  })

  it('以最后活动时间结束：选项以原来的最后活动时间为准，不受对话框挂起的影响', () => {
    const result = env.s.sessions.reconcile({ id: sessionId, option: 'end-at-last-activity' })
    expect(result).toMatchObject({ status: 'ended', endedAt: lastActivity, reconcilePending: false })
    expect(duration(sessionId)).toBe(20 * MINUTE)
    expect(result.corrections).toEqual([
      { kind: 'reconcile', oldValue: String(lastActivity), newValue: 'end-at-last-activity', correctedAt: env.clock.now, note: '' },
    ])
    expect(env.s.sessions.pendingReconcile()).toBeNull()
  })

  it('继续计时：空白算入，从现在起恢复刷新', () => {
    const result = env.s.sessions.reconcile({ id: sessionId, option: 'continue' })
    expect(result).toMatchObject({ status: 'running', reconcilePending: false, lastActivityAt: env.clock.now })
    expect(duration(sessionId)).toBe(env.clock.now - t0)
    expect(env.s.sessions.heartbeat(env.clock.now + 30_000)).toBeNull()
    expect(env.s.sessions.current()?.session.lastActivityAt).toBe(env.clock.now + 30_000)
  })

  it('手动填写结束时间：介于最后一个区间的开始和现在之间', () => {
    expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at' }), 'daybook/session/invalid-correction')
    expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: t0 - MINUTE }), 'daybook/session/invalid-correction')
    expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: env.clock.now + MINUTE }),
      'daybook/session/invalid-correction')
    const endAt = lastActivity + 30 * MINUTE
    const result = env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt })
    expect(result).toMatchObject({ status: 'ended', endedAt: endAt })
    expect(duration(sessionId)).toBe(50 * MINUTE)
    expect(result.corrections.at(-1)?.newValue).toBe(`end-at:${endAt}`)
  })

  it('丢弃空白区间后继续：当前区间在最后活动时间截止，从现在开新区间', () => {
    const result = env.s.sessions.reconcile({ id: sessionId, option: 'discard-gap' })
    expect(result).toMatchObject({ status: 'running', reconcilePending: false })
    expect(result.intervals).toEqual([{ startAt: t0, endAt: lastActivity }, { startAt: env.clock.now, endAt: null }])
    advance(env, 10 * MINUTE)
    expect(duration(sessionId)).toBe(30 * MINUTE)
  })

  it('核对过的会话再核对不改动；已结束的会话报 not-open', () => {
    const first = env.s.sessions.reconcile({ id: sessionId, option: 'continue' })
    const again = env.s.sessions.reconcile({ id: sessionId, option: 'end-at-last-activity' })
    expect(again).toEqual(first)
    env.s.sessions.end({ id: sessionId })
    expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'continue' }), 'daybook/session/not-open')
  })

  it('暂停中的会话：继续保持暂停，丢弃空白也不新开区间', () => {
    env.s.sessions.reconcile({ id: sessionId, option: 'continue' })
    env.s.sessions.pause({ id: sessionId })
    env.clock.now += HOUR
    env.s.sessions.heartbeat()
    const result = env.s.sessions.reconcile({ id: sessionId, option: 'discard-gap' })
    expect(result).toMatchObject({ status: 'paused', reconcilePending: false })
    expect(result.intervals.every(iv => iv.endAt !== null)).toBe(true)
  })
})

describe('系统时钟回拨（C35）：回拨就进入核对，已记录的时长只有用户选择时才可能变短', () => {
  let t0: number
  let sessionId: string

  /** 开始一个会话，走 m 分钟（一直有心跳）。 */
  const startAndRun = (m: number): void => {
    t0 = env.clock.now
    sessionId = env.s.sessions.start({ taskId }).id
    advance(env, m * MINUTE)
  }
  /** 时钟往回拨 m 分钟（心跳还没看到）。 */
  const rollBack = (m: number): void => {
    env.clock.now -= m * MINUTE
  }
  /** 时钟跳 m 分钟（负数是回拨），并让一次心跳看到。 */
  const jump = (m: number): void => {
    env.clock.now += m * MINUTE
    env.s.sessions.heartbeat(env.clock.now)
  }
  /** 按真实节奏走 m 分钟：每 30 秒一次心跳。 */
  const walk = (m: number): void => {
    for (let i = 0; i < m * 2; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
  }
  const session = () => env.s.sessions.detail({ id: sessionId }).session
  const choose = (option: Exclude<ReconcileOption, 'end-at'>): void => {
    env.s.sessions.reconcile({ id: sessionId, option })
  }
  const end = (): void => {
    env.s.sessions.end({ id: sessionId })
  }
  const pendingReason = (): ReconcileInfo['reason'] | undefined => env.s.sessions.pendingReconcile()?.reason
  /** 相对会话开始的分钟。 */
  const minutes = (m: number): number => t0 + m * MINUTE
  /** 区间，单位是相对会话开始的分钟。 */
  const shape = (): Array<[number, number | null]> => session().intervals
    .map(iv => [(iv.startAt - t0) / MINUTE, iv.endAt === null ? null : (iv.endAt - t0) / MINUTE])
  const expectEnded = (intervals: Array<[number, number]>, total: number, endedAt: number): void => {
    expect(shape()).toEqual(intervals)
    expect(duration(sessionId)).toBe(total * MINUTE)
    expect(session()).toMatchObject({ status: 'ended', endedAt: minutes(endedAt), reconcilePending: false })
    expect(env.s.tasks.detail({ id: taskId }).actualMs).toBe(total * MINUTE)
  }
  /** 运行 m 分钟、暂停、回拨 back 分钟、选保留、继续：回拨前的区间留着，新区间从现在开始。 */
  const keepAndResume = (m: number, back: number): void => {
    startAndRun(m)
    env.s.sessions.pause({ id: sessionId })
    jump(-back)
    choose('discard-gap')
    env.s.sessions.resume({ id: sessionId })
  }

  describe('A 运行 30、暂停、回拨 20', () => {
    beforeEach(() => {
      startAndRun(30)
      env.s.sessions.pause({ id: sessionId })
      rollBack(20)
    })

    it('resume、end 都报待核对，区间还是 [0,30]，累计 30', () => {
      expectError(() => env.s.sessions.resume({ id: sessionId }), 'daybook/session/reconcile-pending')
      expectError(() => env.s.sessions.end({ id: sessionId }), 'daybook/session/reconcile-pending')
      expect(pendingReason()).toBe('clock-back')
      expect(shape()).toEqual([[0, 30]])
      expect(session()).toMatchObject({ status: 'paused', lastActivityAt: minutes(30), endedAt: null })
      expect(sessionElapsed(session(), env.clock.now)).toBe(30 * MINUTE)
    })

    it('A1 选保留、继续、走 5、结束：[0,30][10,15] 记 35，结束时间是 30', () => {
      env.s.sessions.heartbeat(env.clock.now)
      choose('discard-gap')
      // 暂停中不动区间，最后活动时间落到现在的时钟上
      expect(session()).toMatchObject({ status: 'paused', reconcilePending: false, lastActivityAt: env.clock.now })
      expect(shape()).toEqual([[0, 30]])
      env.s.sessions.resume({ id: sessionId })
      walk(5)
      end()
      expectEnded([[0, 30], [10, 15]], 35, 30)
      // 核对照旧留一条记录：原值是当时的最后活动时间，新值是选项
      expect(session().corrections.map(c => [c.kind, c.oldValue, c.newValue])).toEqual([['reconcile', String(minutes(30)), 'discard-gap']])
    })

    it('A2 选以最后活动时间结束：[0,30] 记 30', () => {
      env.s.sessions.heartbeat(env.clock.now)
      choose('end-at-last-activity')
      expectEnded([[0, 30]], 30, 30)
    })
  })

  describe('B 运行中回拨 20', () => {
    beforeEach(() => {
      startAndRun(30)
      rollBack(20)
      expect(env.s.sessions.heartbeat(env.clock.now)).toMatchObject({ reason: 'clock-back', lastActivityAt: minutes(30), gapMs: 0 })
    })

    it('心跳后待核对：不改区间、不改最后活动时间，累计显示 30', () => {
      expect(shape()).toEqual([[0, null]])
      expect(session()).toMatchObject({ status: 'running', reconcilePending: true, lastActivityAt: minutes(30) })
      expect(sessionElapsed(session(), env.clock.now)).toBe(30 * MINUTE)
      // 通知只发这一次：之后的心跳不再重复报告
      expect(env.s.sessions.heartbeat(env.clock.now + 30_000)).toBeNull()
    })

    it('B1 保留、走 5、结束：[0,30][10,15] 记 35', () => {
      choose('discard-gap')
      expect(shape()).toEqual([[0, 30], [10, null]])
      walk(5)
      end()
      expectEnded([[0, 30], [10, 15]], 35, 30)
    })

    it('B2 以最后活动时间结束：[0,30] 记 30', () => {
      choose('end-at-last-activity')
      expectEnded([[0, 30]], 30, 30)
    })

    it('B3 按现在的时间继续、走 5、结束：[0,15] 记 15', () => {
      choose('continue')
      expect(session()).toMatchObject({ status: 'running', reconcilePending: false, lastActivityAt: env.clock.now })
      walk(5)
      end()
      expectEnded([[0, 15]], 15, 15)
    })
  })

  it('C 回拨 8、走 5、调回 8、走 1 都不回答，这时选继续（已不 behind，空白算入）、走 1、结束：[0,37] 记 37', () => {
    startAndRun(30)
    jump(-8)
    walk(5)
    jump(8)
    walk(1)
    expect(session()).toMatchObject({ reconcilePending: true, lastActivityAt: minutes(30) })
    choose('continue')
    walk(1)
    end()
    expectEnded([[0, 37]], 37, 37)
  })

  it('D 回拨 8、选保留、走 5、调回 8（待核对）、选丢弃空白、走 1、结束：[0,30][22,27][35,36] 记 36', () => {
    startAndRun(30)
    jump(-8)
    choose('discard-gap')
    walk(5)
    jump(8)
    expect(env.s.sessions.pendingReconcile()).toMatchObject({ reason: 'long-gap', lastActivityAt: minutes(27) })
    choose('discard-gap')
    walk(1)
    end()
    expectEnded([[0, 30], [22, 27], [35, 36]], 36, 36)
  })

  it('E 快 8、走 5、调回 8（待核对）、选按现在的时间继续、走 1、结束：[0,36] 记 36', () => {
    startAndRun(30)
    jump(8)
    expect(env.s.sessions.pendingReconcile()).toBeNull()
    walk(5)
    jump(-8)
    expect(pendingReason()).toBe('clock-back')
    choose('continue')
    walk(1)
    end()
    expectEnded([[0, 36]], 36, 36)
  })

  it('F 快 8、走 2、暂停、调回 8（待核对）、选按现在的时间继续、继续、走 1、结束：[0,32][32,33] 记 33', () => {
    startAndRun(30)
    jump(8)
    walk(2)
    env.s.sessions.pause({ id: sessionId })
    jump(-8)
    expect(pendingReason()).toBe('clock-back')
    choose('continue')
    // 用户确认现在的时钟是对的：晚于现在的那段被截到现在，暂停中不开新区间
    expect(shape()).toEqual([[0, 32]])
    expect(session()).toMatchObject({ status: 'paused', lastActivityAt: minutes(32) })
    env.s.sessions.resume({ id: sessionId })
    walk(1)
    end()
    expectEnded([[0, 32], [32, 33]], 33, 33)
  })

  it('G 快一天（待核对）、选继续（算入）、走 1、调回一天（待核对）、选按现在的时间继续、走 1、结束：[0,32] 记 32', () => {
    startAndRun(30)
    jump(24 * 60)
    expect(pendingReason()).toBe('long-gap')
    choose('continue')
    walk(1)
    jump(-24 * 60)
    expect(pendingReason()).toBe('clock-back')
    choose('continue')
    walk(1)
    end()
    expectEnded([[0, 32]], 32, 32)
  })

  describe('H 回拨不超过 60 秒按校时处理', () => {
    it('运行 30、回拨 30 秒、走 1、结束：不弹框，误差不超过 1 分钟', () => {
      startAndRun(30)
      env.clock.now -= 30_000
      env.s.sessions.heartbeat(env.clock.now)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
      walk(1)
      end()
      expect(env.reconcileEvents).toEqual([])
      expectEnded([[0, 30.5]], 30.5, 30.5)
    })

    it('运行 30、暂停、回拨 30 秒、继续、走 1、结束：已关闭的 [0,30] 不变', () => {
      startAndRun(30)
      env.s.sessions.pause({ id: sessionId })
      env.clock.now -= 30_000
      env.s.sessions.resume({ id: sessionId })
      walk(1)
      end()
      expect(env.reconcileEvents).toEqual([])
      expectEnded([[0, 30], [29.5, 30.5]], 31, 30.5)
    })

    it('边界：恰好 60 秒不算回拨，多 1 毫秒才待核对', () => {
      startAndRun(30)
      env.clock.now -= CLOCK_BACK_TOLERANCE_MS
      expect(env.s.sessions.heartbeat(env.clock.now)).toBeNull()
      expect(env.s.sessions.pendingReconcile()).toBeNull()
      env.clock.now -= 1
      expect(env.s.sessions.heartbeat(env.clock.now)).toMatchObject({ reason: 'clock-back' })
    })
  })

  describe('I 回拨 20、保持会话退出、重启：选项按 behind 的含义生效，结果同 B', () => {
    beforeEach(() => {
      startAndRun(30)
      rollBack(20)
      expect(env.s.sessions.markPendingOnQuit()).toBe(true)
      env.reopen()
      expect(env.s.sessions.markOpenSessionsPendingOnStartup()).toMatchObject({ reason: 'startup', lastActivityAt: minutes(30) })
      expect(shape()).toEqual([[0, null]])
    })

    it('保留、走 5、结束：[0,30][10,15] 记 35', () => {
      choose('discard-gap')
      walk(5)
      end()
      expectEnded([[0, 30], [10, 15]], 35, 30)
    })

    it('以最后活动时间结束：[0,30] 记 30', () => {
      choose('end-at-last-activity')
      expectEnded([[0, 30]], 30, 30)
    })

    it('按现在的时间继续、走 5、结束：[0,15] 记 15', () => {
      choose('continue')
      walk(5)
      end()
      expectEnded([[0, 15]], 15, 15)
    })
  })

  describe('K 回拨到开始之前：运行 5、暂停、回拨 20', () => {
    beforeEach(() => {
      startAndRun(5)
      env.s.sessions.pause({ id: sessionId })
      jump(-20)
      expect(pendingReason()).toBe('clock-back')
    })

    it('选保留、继续、走 5、结束：[0,5][-15,-10] 记 10，结束时间是 5', () => {
      choose('discard-gap')
      env.s.sessions.resume({ id: sessionId })
      walk(5)
      end()
      expectEnded([[-15, -10], [0, 5]], 10, 5)
      expect(session().startedAt).toBe(t0)
    })

    it('选按现在的时间继续、继续、走 5、结束：[-15,-10] 记 5，开始时间是 -15', () => {
      choose('continue')
      expect(session()).toMatchObject({ startedAt: minutes(-15), lastActivityAt: minutes(-15) })
      expect(shape()).toEqual([])
      env.s.sessions.resume({ id: sessionId })
      walk(5)
      end()
      expectEnded([[-15, -10]], 5, -10)
      expect(session().startedAt).toBe(minutes(-15))
    })

    it.each([
      ['保留后直接结束', () => {
        choose('discard-gap')
        end()
      }],
      ['按现在的时间继续后直接结束', () => {
        choose('continue')
        end()
      }],
      ['以最后活动时间结束', () => {
        choose('end-at-last-activity')
      }],
    ])('%s：结束时间不早于开始时间', (_label, finishIt) => {
      finishIt()
      expect(session().endedAt).toBeGreaterThanOrEqual(session().startedAt)
    })
  })

  it('运行中回拨到开始之前、选按现在的时间继续：运行中的那段被删掉，从现在开一段', () => {
    startAndRun(5)
    jump(-20)
    choose('continue')
    expect(session()).toMatchObject({ status: 'running', startedAt: minutes(-15), lastActivityAt: minutes(-15) })
    expect(shape()).toEqual([[-15, null]])
    walk(5)
    end()
    expectEnded([[-15, -10]], 5, -10)
  })

  it('开始后第一次心跳之前就回拨、选保留：结束时间不早于开始时间', () => {
    startAndRun(0)
    jump(-5)
    choose('discard-gap')
    walk(2)
    end()
    expectEnded([[-5, -3], [0, 0]], 2, 0)
    expect(session().startedAt).toBe(t0)
  })

  describe('L 没有回拨的路径和修复前结果相同（复现脚本的 S0、S9、S10、S11）', () => {
    it('S0 运行 30、暂停、继续、走 5、结束：[0,30][30,35] 记 35', () => {
      startAndRun(0)
      walk(30)
      env.s.sessions.pause({ id: sessionId })
      env.s.sessions.resume({ id: sessionId })
      walk(5)
      end()
      expectEnded([[0, 30], [30, 35]], 35, 35)
    })

    it('S9 暂停中长空白、手填结束 20：[0,20] 记 20', () => {
      startAndRun(0)
      walk(30)
      env.s.sessions.pause({ id: sessionId })
      jump(60)
      env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(20) })
      expectEnded([[0, 20]], 20, 20)
    })

    it('S10 暂停 10 分钟后结束：暂停不计入，结束时间是现在', () => {
      startAndRun(0)
      walk(30)
      env.s.sessions.pause({ id: sessionId })
      walk(10)
      end()
      expectEnded([[0, 30]], 30, 40)
    })

    it('S11 长空白后以最后活动时间结束：[0,20] 记 20', () => {
      startAndRun(0)
      walk(20)
      jump(120)
      choose('end-at-last-activity')
      expectEnded([[0, 20]], 20, 20)
    })

    it('没有回拨时丢弃空白：当前区间在最后活动时间截止，新区间从现在开始', () => {
      startAndRun(20)
      jump(120)
      choose('discard-gap')
      expect(shape()).toEqual([[0, 20], [140, null]])
    })

    it('时钟前跳不超过 10 分钟：照常计入，不弹框', () => {
      startAndRun(30)
      jump(8)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
      walk(1)
      end()
      expectEnded([[0, 39]], 39, 39)
    })
  })

  describe('回拨的判定：所有入口走同一个条件', () => {
    beforeEach(() => {
      startAndRun(30)
      rollBack(20)
    })

    const expectUntouched = (): void => {
      expect(shape()).toEqual([[0, null]])
      expect(session()).toMatchObject({ status: 'running', endedAt: null, lastActivityAt: minutes(30), reconcilePending: true })
    }

    it('保存记录：记录照常保存，会话转为待核对，不刷新最后活动时间', () => {
      const entry = env.s.entries.create({ body: '回拨后记一条', target: { kind: 'inbox' } })
      expect(entry.recordedAt).toBe(env.clock.now)
      expect(env.reconcileEvents.map(info => info.reason)).toEqual(['clock-back'])
      expectUntouched()
    })

    it('读材料之前（gateOpenSession）：转为待核对，只通知一次', () => {
      expect(env.s.sessions.gateOpenSession()).toBe(true)
      expect(env.s.sessions.gateOpenSession()).toBe(true)
      expect(env.reconcileEvents.map(info => info.reason)).toEqual(['clock-back'])
      expectUntouched()
    })

    it('暂停：报待核对，会话不变', () => {
      expectError(() => env.s.sessions.pause({ id: sessionId }), 'daybook/session/reconcile-pending')
      expectUntouched()
    })

    it('完成任务时结束会话：整体拒绝，任务不变', () => {
      expectError(() => env.s.tasks.setStatus({ id: taskId, status: 'done', openSession: 'end' }), 'daybook/session/reconcile-pending')
      expect(env.s.tasks.find(taskId)?.status).toBe('todo')
      expectUntouched()
    })

    it('快速记录的自动归属：心跳之前就按暂停处理，这里只读不置标记', () => {
      expect(env.s.sessions.attributionSession()?.status).toBe('paused')
      expect(env.s.sessions.pendingReconcile()).toBeNull()
    })
  })

  describe('选了「保留已记录的时长」之后的前跳', () => {
    it('运行中超过 60 秒的前跳待核对（可能是时钟被调了回来）；不超过 60 秒的照常计入', () => {
      startAndRun(30)
      jump(-8)
      choose('discard-gap')
      env.clock.now += CLOCK_BACK_TOLERANCE_MS
      env.s.sessions.heartbeat(env.clock.now)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
      env.clock.now += CLOCK_BACK_TOLERANCE_MS + 1
      expect(env.s.sessions.attributionSession()?.status).toBe('paused')
      expect(env.s.sessions.heartbeat(env.clock.now)).toMatchObject({ reason: 'long-gap' })
    })

    it('暂停中的前跳不待核对：暂停本来就不计时长', () => {
      startAndRun(30)
      jump(-8)
      choose('discard-gap')
      env.s.sessions.pause({ id: sessionId })
      jump(8)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
      env.s.sessions.resume({ id: sessionId })
      walk(1)
      end()
      expectEnded([[0, 30], [22, 22], [30, 31]], 31, 31)
    })

    it('选「按现在的时间继续」不打这个标记：之后的前跳按原来的规则', () => {
      startAndRun(30)
      jump(-8)
      choose('continue')
      jump(8)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
    })

    it('标记只放内存：重启后未结束的会话本来就待核对，核对之后前跳按原来的规则', () => {
      startAndRun(30)
      jump(-8)
      choose('discard-gap')
      env.s.sessions.markPendingOnQuit()
      env.reopen()
      expect(env.s.sessions.markOpenSessionsPendingOnStartup()).toMatchObject({ reason: 'startup' })
      choose('continue')
      jump(8)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
    })

    it('结束后新开的会话不受影响', () => {
      startAndRun(30)
      jump(-8)
      choose('discard-gap')
      end()
      env.s.sessions.start({ taskId })
      jump(8)
      expect(env.s.sessions.pendingReconcile()).toBeNull()
    })
  })

  describe('回拨时手动填写结束时间', () => {
    it('校验介于最后一段的开始和现在之间；用户选了才截短最后一段', () => {
      startAndRun(30)
      jump(-20)
      expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(11) }), 'daybook/session/invalid-correction')
      expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(-1) }), 'daybook/session/invalid-correction')
      expect(shape()).toEqual([[0, null]])
      env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(8) })
      expectEnded([[0, 8]], 8, 8)
      expect(session().corrections.at(-1)?.newValue).toBe(`end-at:${minutes(8)}`)
    })

    it('落在重叠的区间内：只截断最后一段，回拨前记下的时长不动', () => {
      keepAndResume(30, 20)
      walk(5)
      env.s.sessions.markPendingOnQuit()
      env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(12) })
      expectEnded([[0, 30], [10, 12]], 32, 30)
    })

    it('下限是正在走的那段，回拨到开始之前也一样', () => {
      keepAndResume(5, 20)
      walk(5)
      env.s.sessions.markPendingOnQuit()
      expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(-16) }),
        'daybook/session/invalid-correction')
      env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: minutes(-12) })
      expectEnded([[-15, -12], [0, 5]], 8, 5)
    })

    it('最后一段的开始晚于现在：没有合法的结束时间，报 invalid-correction，不改数据', () => {
      startAndRun(30)
      env.s.sessions.pause({ id: sessionId })
      env.s.sessions.resume({ id: sessionId })
      walk(1)
      jump(-20)
      expectError(() => env.s.sessions.reconcile({ id: sessionId, option: 'end-at', endAt: env.clock.now }), 'daybook/session/invalid-correction')
      expect(shape()).toEqual([[0, 30], [30, null]])
      expect(session().reconcilePending).toBe(true)
    })
  })

  describe('按保留结束的会话照常修正', () => {
    it('改短再改回，两段都还原', () => {
      keepAndResume(30, 20)
      walk(5)
      end()
      env.clock.now = minutes(40)
      env.s.sessions.correct({ id: sessionId, endAt: minutes(20) })
      expect(shape()).toEqual([[0, 20], [10, 15]])
      env.s.sessions.correct({ id: sessionId, endAt: minutes(30) })
      expectEnded([[0, 30], [10, 15]], 35, 30)
    })

    it('回拨到开始之前的会话修正结束时间：另一段不被裁掉，改回原值能还原', () => {
      keepAndResume(5, 20)
      walk(5)
      end()
      env.clock.now = minutes(40)
      env.s.sessions.correct({ id: sessionId, endAt: minutes(4) })
      expect(shape()).toEqual([[-15, -10], [0, 4]])
      expect(duration(sessionId)).toBe(9 * MINUTE)
      env.s.sessions.correct({ id: sessionId, endAt: minutes(5) })
      expectEnded([[-15, -10], [0, 5]], 10, 5)
    })

    it('把结束时间推后：走到结束的那段跟着延长', () => {
      keepAndResume(30, 20)
      walk(5)
      end()
      env.clock.now = minutes(50)
      env.s.sessions.correct({ id: sessionId, endAt: minutes(40) })
      expectEnded([[0, 40], [10, 15]], 45, 40)
    })

    it('结束时间还晚于现在时可以只改开始时间，改结束时间仍不能超过现在', () => {
      keepAndResume(30, 20)
      walk(5)
      end()
      expect(session().endedAt).toBeGreaterThan(env.clock.now)
      env.s.sessions.correct({ id: sessionId, startAt: minutes(1) })
      expect(shape()).toEqual([[1, 30], [10, 15]])
      expectError(() => env.s.sessions.correct({ id: sessionId, endAt: env.clock.now + MINUTE }), 'daybook/session/invalid-correction')
    })
  })

  it('不变量：不经过核对选项，已关闭区间的起止不变', () => {
    // 固定种子的小随机数：失败时能按同一个序列重现
    let seed = 35
    const pick = (n: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      return (seed >>> 8) % n
    }
    const closed = (): string[] => env.db.prepare('SELECT id, start_at, end_at FROM session_intervals WHERE session_id = ? AND end_at IS NOT NULL ORDER BY id')
      .all(sessionId).map(row => `${String(row['id'])}:${String(row['start_at'])}:${String(row['end_at'])}`)
    // 待核对时状态变化被拒绝是预期的，这里只看被拒绝之后数据有没有变
    const attempt = (action: () => unknown): void => {
      try {
        action()
      } catch (error) {
        if (!(error instanceof DaybookError) || error.code !== 'daybook/session/reconcile-pending') throw error
      }
    }
    const steps: Array<() => void> = [
      () => {
        walk(0.5)
      },
      () => {
        jump(1 + pick(15))
      },
      () => {
        jump(-(1 + pick(15)))
      },
      () => {
        env.clock.now += pick(121_000) - 60_000
        env.s.sessions.heartbeat(env.clock.now)
      },
      () => {
        attempt(() => env.s.sessions.pause({ id: sessionId }))
      },
      () => {
        attempt(() => env.s.sessions.resume({ id: sessionId }))
      },
      () => {
        env.s.entries.create({ body: '记一条', target: { kind: 'inbox' } })
      },
      () => {
        env.s.sessions.gateOpenSession()
      },
    ]
    startAndRun(30)
    let pendingSeen = 0
    for (let i = 0; i < 400; i++) {
      const before = closed()
      steps[pick(steps.length)]!()
      expect(closed().slice(0, before.length)).toEqual(before)
      if (session().reconcilePending) {
        pendingSeen++
        // 留一部分不回答，看待核对期间数据不变；核对这一步不在不变量里（用户的选择可以改区间）
        if (pick(2) === 0) choose(pick(2) === 0 ? 'continue' : 'discard-gap')
      }
    }
    expect(pendingSeen).toBeGreaterThan(0)
    const before = closed()
    if (session().reconcilePending) choose('end-at-last-activity')
    else end()
    expect(closed().slice(0, before.length)).toEqual(before)
    expect(session().endedAt).toBeGreaterThanOrEqual(session().startedAt)
  })
})

describe('完成任务与待核对的会话（T-02、9.7）', () => {
  it('会话待核对时选「结束会话后完成」报 reconcile-pending（报 task/session-open 会让选择框反复弹出）；保持会话可以完成', () => {
    const session = env.s.sessions.start({ taskId })
    env.clock.now += 30 * MINUTE
    // 这一次检测到长空白：待核对状态单独提交，完成被拒绝
    expectError(() => env.h['tasks.setStatus']({ id: taskId, status: 'done', openSession: 'end' }), 'daybook/session/reconcile-pending')
    expect(env.s.sessions.pendingReconcile()?.session.id).toBe(session.id)
    expect(env.reconcileEvents).toHaveLength(1)
    expect(env.s.tasks.find(taskId)?.status).toBe('todo')
    expectError(() => env.s.tasks.setStatus({ id: taskId, status: 'done', openSession: 'end' }), 'daybook/session/reconcile-pending')
    expect(env.s.sessions.current()?.session).toMatchObject({ status: 'running', endedAt: null })
    const kept = env.s.tasks.setStatus({ id: taskId, status: 'done', openSession: 'keep' })
    expect(kept.status).toBe('done')
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
  })
})
