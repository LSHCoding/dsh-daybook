import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { adjustIntervals } from '../../../src/app/main/domain/sessions.ts'
import { RECONCILE_GAP_MS } from '../../../src/app/main/domain/index.ts'
import { resolveCaptureTarget } from '../../../src/shared/attribution.ts'
import { sessionDurationMs } from '../../../src/shared/time-rules.ts'
import { advance, at, count, createEnv, expectError, HOUR, MINUTE, SHANGHAI, type TestEnv } from './helpers.ts'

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
