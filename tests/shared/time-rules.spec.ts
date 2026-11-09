import { describe, expect, it } from 'vitest'
import { checkBlock, crossesLocalMidnight, daysUntil, insideAnyWindow, isOverdue, overlaps, sessionDurationMs, type BlockCheckInput } from '../../src/shared/time-rules.ts'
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
    expect(checkBlock(base({ kind: 'busy', taskId: null, task: null, title: '  ' })).errors.map(e => e.code)).toEqual(['title-required'])
    expect(checkBlock(base({ kind: 'busy', taskId: null, task: null, title: '周会' })).errors).toEqual([])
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

  it('剩余天数与过期', () => {
    expect(daysUntil('2026-11-13', '2026-11-09')).toBe(4)
    expect(daysUntil('2026-11-08', '2026-11-09')).toBe(-1)
    expect(isOverdue('2026-11-08', 'todo', '2026-11-09')).toBe(true)
    expect(isOverdue('2026-11-08', 'done', '2026-11-09')).toBe(false)
    expect(isOverdue('2026-11-09', 'doing', '2026-11-09')).toBe(false)
    expect(isOverdue(null, 'todo', '2026-11-09')).toBe(false)
  })
})
