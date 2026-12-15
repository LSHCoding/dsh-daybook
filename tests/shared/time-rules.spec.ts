import { describe, expect, it } from 'vitest'
import {
  checkBlock, CLOCK_BACK_TOLERANCE_MS, clockIsBehind, crossesLocalMidnight, daysUntil, insideAnyWindow, intervalElapsed, isOverdue,
  overlaps, sessionDurationMs, sessionElapsed, sessionRangeEnd, type BlockCheckInput,
} from '../../src/shared/time-rules.ts'
import { zonedToEpoch } from '../../src/shared/time.ts'

const TZ = 'Asia/Shanghai'
const at = (day: number, hour: number, minute = 0) => zonedToEpoch({ year: 2026, month: 11, day, hour, minute }, TZ)
const task = { exists: true, archived: false, done: false, dueDate: null }
const base = (over: Partial<BlockCheckInput> = {}): BlockCheckInput => ({
  kind: 'task', taskId: 'tsk_00000000000000000000000000000001', title: '', startAt: at(11, 9), endAt: at(11, 12), tz: TZ, task, existing: [], ...over,
})

describe('overlaps', () => {
  it('首尾相接不算重叠', () => {
    expect(overlaps(1, 2, 2, 3)).toBe(false)
    expect(overlaps(1, 3, 2, 4)).toBe(true)
    expect(overlaps(2, 3, 1, 4)).toBe(true)
  })
})

describe('crossesLocalMidnight', () => {
  it('23:00–24:00 不算跨，23:00–00:30 算跨', () => {
    expect(crossesLocalMidnight(at(11, 23), at(12, 0), TZ)).toBe(false)
    expect(crossesLocalMidnight(at(11, 23), at(12, 0, 30), TZ)).toBe(true)
  })

  it('同一时刻在另一个时区可能跨午夜（AT-28）', () => {
    // 上海 11-11 13:00–15:00 = 纽约 11-11 00:00–02:00，不跨；上海 11-11 12:00–14:00 = 纽约 11-10 23:00–11-11 01:00，跨
    expect(crossesLocalMidnight(at(11, 12), at(11, 14), 'America/New_York')).toBe(true)
    expect(crossesLocalMidnight(at(11, 13), at(11, 15), 'America/New_York')).toBe(false)
  })
})

describe('checkBlock', () => {
  it('合法的任务块没有问题', () => {
    expect(checkBlock(base())).toEqual({ errors: [], warnings: [], overlapIds: [] })
  })

  it('结束不晚于开始', () => {
    expect(checkBlock(base({ endAt: at(11, 9) })).errors.map(e => e.code)).toEqual(['invalid-range'])
  })

  it('跨午夜被拒绝', () => {
    expect(checkBlock(base({ startAt: at(11, 23), endAt: at(12, 1) })).errors.map(e => e.code)).toContain('crosses-midnight')
  })

  it('任务块要有任务，任务要存在且未归档；忙碌块要有标题', () => {
    expect(checkBlock(base({ taskId: null })).errors.map(e => e.code)).toEqual(['task-required'])
    expect(checkBlock(base({ task: { ...task, exists: false } })).errors.map(e => e.code)).toEqual(['task-missing'])
    expect(checkBlock(base({ task: { ...task, archived: true } })).errors.map(e => e.code)).toEqual(['task-archived'])
    expect(checkBlock(base({ kind: 'routine', taskId: null, task: null, title: '  ' })).errors.map(e => e.code)).toEqual(['title-required'])
    expect(checkBlock(base({ kind: 'routine', taskId: null, task: null, title: '周会' })).errors).toEqual([])
  })

  it('重叠只是警告，并列出重叠的块；修改时不和自己比较', () => {
    const existing = [
      { id: 'blk_1', startAt: at(11, 10), endAt: at(11, 11) },
      { id: 'blk_2', startAt: at(11, 12), endAt: at(11, 13) },
    ]
    const r = checkBlock(base({ existing }))
    expect(r.errors).toEqual([])
    expect(r.overlapIds).toEqual(['blk_1'])
    expect(r.warnings).toEqual([{ code: 'overlap', detail: 'blk_1' }])
    expect(checkBlock(base({ existing, ignoreBlockId: 'blk_1' })).overlapIds).toEqual([])
  })

  it('超过截止日期只提醒', () => {
    const r = checkBlock(base({ task: { ...task, dueDate: '2026-11-10' } }))
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([{ code: 'after-due-date', detail: '2026-11-10' }])
    expect(checkBlock(base({ task: { ...task, dueDate: '2026-11-11' } })).warnings).toEqual([])
  })

  it('传了 now 时过去的块被拒绝；传了窗口时窗口外被拒绝', () => {
    expect(checkBlock(base({ now: at(11, 10) })).errors.map(e => e.code)).toEqual(['in-past'])
    const windows = [{ date: '2026-11-11', start: '09:30', end: '12:00' }]
    expect(checkBlock(base({ windows })).errors.map(e => e.code)).toEqual(['outside-window'])
    expect(checkBlock(base({ startAt: at(11, 9, 30), windows })).errors).toEqual([])
  })
})

describe('insideAnyWindow', () => {
  it('完整落在某个窗口里才算', () => {
    const windows = [{ date: '2026-11-11', start: '09:30', end: '12:00' }, { date: '2026-11-11', start: '14:00', end: '18:00' }]
    expect(insideAnyWindow(at(11, 14), at(11, 15), TZ, windows)).toBe(true)
    expect(insideAnyWindow(at(11, 11), at(11, 14, 30), TZ, windows)).toBe(false)
    expect(insideAnyWindow(at(11, 14), at(11, 15), TZ, [{ date: '2026-11-11', start: '18:00', end: '14:00' }])).toBe(false)
  })
})

describe('会话时长与截止日期', () => {
  it('时长是各区间之和，未结束的区间算到 now', () => {
    expect(sessionDurationMs([{ startAt: 0, endAt: 1000 }, { startAt: 5000, endAt: null }], 7000)).toBe(3000)
  })

  it('待核对的会话：未结束的区间截止到最后活动时间，空白不算；其余情况未结束的区间算到 now（R-01、9.7）', () => {
    const intervals = [{ startAt: 0, endAt: 1000 }, { startAt: 2000, endAt: null }]
    const session = { intervals, reconcilePending: true, lastActivityAt: 3000 }
    expect(sessionElapsed(session, 100_000)).toBe(2000)
    expect(sessionElapsed({ ...session, reconcilePending: false }, 100_000)).toBe(99_000)
  })

  it('待核对、时钟回拨过：已关闭的区间不按最后活动时间截短，未结束的区间算到回拨后的最后活动时间（C35）', () => {
    // 工作 30、暂停、回拨 20 分钟、核对选保留、继续 5 分钟：最后活动时间退回到回拨之后的第 15 分钟
    const closed = { startAt: 0, endAt: 30 }
    const open = { startAt: 10, endAt: null }
    const session = { intervals: [closed, open], reconcilePending: true, lastActivityAt: 15 }
    expect(sessionElapsed(session, 15)).toBe(35)
    expect(intervalElapsed(session, closed, 15)).toBe(30)
    expect(intervalElapsed(session, open, 15)).toBe(5)
    // 隔多久再看都一样：空白不算，也不跟着 now 走
    expect(sessionElapsed(session, 100)).toBe(35)
    // 没有回拨：照常算到最后活动时间，和 now 无关
    const normal = { intervals: [{ startAt: 0, endAt: 5 }, { startAt: 10, endAt: null }], reconcilePending: true, lastActivityAt: 30 }
    expect(sessionElapsed(normal, 15)).toBe(25)
    expect(sessionElapsed(normal, 100)).toBe(25)
  })

  it('刚恢复的区间比页面的 now 晚开始：这一段算 0，不从行内合计里扣（C28）', () => {
    // 10:00–11:00 一段，11:05 恢复，页面的 now 每 30 秒才更新、还停在 11:00：直接相减是 -5 分钟，合计会变成 55 分钟
    const minute = 60_000
    const t = at(11, 10)
    const closed = { startAt: t, endAt: t + 60 * minute }
    const running = { startAt: t + 65 * minute, endAt: null }
    const session = { intervals: [closed, running], reconcilePending: false, lastActivityAt: t + 65 * minute }
    expect(sessionElapsed(session, t + 60 * minute)).toBe(60 * minute)
    expect(intervalElapsed(session, running, t + 60 * minute)).toBe(0)
  })

  it('会话时间段的终点：结束了取结束时间，运行中到 now，待核对到最后活动时间', () => {
    const base = { startedAt: 0, intervals: [{ startAt: 0, endAt: null }], reconcilePending: false, lastActivityAt: 40 }
    expect(sessionRangeEnd({ ...base, endedAt: 50, intervals: [{ startAt: 0, endAt: 50 }] }, 100)).toBe(50)
    expect(sessionRangeEnd({ ...base, endedAt: null }, 100)).toBe(100)
    expect(sessionRangeEnd({ ...base, endedAt: null, reconcilePending: true }, 100)).toBe(40)
  })

  it('系统时钟回拨过：时间段的终点盖住已关闭的区间，也不早于开始时间（C35）', () => {
    // 10:00 开始，10:30 把系统时间调回 09:00：已关闭的一段到 10:30，最后活动时间和 now 都退回去了
    const closed = { startAt: 600, endAt: 630 }
    const rolled = {
      startedAt: 600, endedAt: null, reconcilePending: true, lastActivityAt: 545, intervals: [closed, { startAt: 540, endAt: null }],
    }
    expect(sessionRangeEnd(rolled, 545)).toBe(630)
    expect(sessionRangeEnd({ ...rolled, reconcilePending: false }, 545)).toBe(630)
    // 调回 10:10：终点还是已记录的 10:30，不是退回去的 10:10
    expect(sessionRangeEnd({ ...rolled, lastActivityAt: 610, intervals: [closed, { startAt: 610, endAt: null }] }, 610)).toBe(630)
    // 只有一段、时钟还没被心跳处理：不写成结束早于开始
    const single = { ...rolled, reconcilePending: false, lastActivityAt: 600, intervals: [{ startAt: 600, endAt: null }] }
    expect(sessionRangeEnd(single, 540)).toBe(600)
  })

  it('时钟是否比最后活动时间早：晚超过 60 秒才算，恰好 60 秒按校时处理（C35）', () => {
    expect(CLOCK_BACK_TOLERANCE_MS).toBe(60_000)
    expect(clockIsBehind(1_000_000, 1_000_000)).toBe(false)
    expect(clockIsBehind(1_000_000 + CLOCK_BACK_TOLERANCE_MS, 1_000_000)).toBe(false)
    expect(clockIsBehind(1_000_000 + CLOCK_BACK_TOLERANCE_MS + 1, 1_000_000)).toBe(true)
    // 现在比最后活动时间晚是普通的空白
    expect(clockIsBehind(1_000_000, 2_000_000)).toBe(false)
  })

  it('待核对、回拨过：时间段的终点盖住回拨前的区间（C35）', () => {
    // 运行 30、暂停、回拨到 10：最后活动时间和已关闭的区间都在现在之后
    const session = { startedAt: 0, endedAt: null, reconcilePending: true, lastActivityAt: 30, intervals: [{ startAt: 0, endAt: 30 }] }
    expect(sessionRangeEnd(session, 10)).toBe(30)
    // 选保留、继续、走到 15 之后再待核对：最后活动时间退回到 15，终点还是盖住回拨前的区间
    const kept = { ...session, lastActivityAt: 15, intervals: [{ startAt: 0, endAt: 30 }, { startAt: 10, endAt: null }] }
    expect(sessionRangeEnd(kept, 15)).toBe(30)
  })

  it('剩余天数与过期', () => {
    expect(daysUntil('2026-11-13', '2026-11-09')).toBe(4)
    expect(daysUntil('2026-11-08', '2026-11-09')).toBe(-1)
    expect(isOverdue('2026-11-08', 'todo', '2026-11-09')).toBe(true)
    expect(isOverdue('2026-11-08', 'done', '2026-11-09')).toBe(false)
    expect(isOverdue('2026-11-09', 'doing', '2026-11-09')).toBe(false)
    expect(isOverdue(null, 'todo', '2026-11-09')).toBe(false)
  })
})
