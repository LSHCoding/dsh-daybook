import { describe, expect, it } from 'vitest'
import {
  DAY_MINUTES, EARLY_HOURS_END, layoutDay, layoutWeekDay, monthCells, rangeOfDays, slotMinute, slotSelection,
  splitByDay, splitFocusByDay, weekDays, type DaySegment, type FocusSegment,
} from '../../../src/app/renderer/calendar.ts'
import { startOfLocalDay } from '../../../src/shared/time.ts'
import { at, block, calendarBlock, TZ } from './fixtures.ts'

function seg(id: string, startMin: number, endMin: number): DaySegment {
  const item = calendarBlock(block({ id }))
  return { key: id, item, day: '2026-11-11', startMin, endMin, crossDay: false, continuesBefore: false, continuesAfter: false }
}

function focusSeg(id: number, startMin: number, endMin: number): FocusSegment {
  const day = '2026-11-11'
  const midnight = startOfLocalDay(day, TZ)
  const endAt = midnight + endMin * 60_000
  return {
    key: `focus:${id}`,
    interval: {
      intervalId: id, sessionId: 'ses_1', taskId: 'tsk_1', taskTitle: '专注', projectColor: null,
      startAt: midnight + startMin * 60_000, endAt,
    },
    endAt,
    startMin,
    endMin,
  }
}

describe('周视图的重叠布局（C-01「重叠并排显示，都能点到」）', () => {
  it('不重叠的块各占整列', () => {
    const placed = layoutDay([seg('a', 540, 600), seg('b', 660, 720)])
    expect(placed.map(p => [p.key, p.col, p.cols])).toEqual([['a', 0, 1], ['b', 0, 1]])
  })

  it('首尾相接不算重叠（与 time-rules 的 overlaps 一致）', () => {
    const placed = layoutDay([seg('a', 540, 600), seg('b', 600, 660)])
    expect(placed.every(p => p.cols === 1 && p.col === 0)).toBe(true)
  })

  it('两个重叠的块并排等分宽度', () => {
    const placed = layoutDay([seg('b', 570, 660), seg('a', 540, 600)])
    expect(placed.map(p => [p.key, p.col, p.cols])).toEqual([['a', 0, 2], ['b', 1, 2]])
  })

  it('链式重叠算一组；空出来的列被后面的块复用', () => {
    // a 9:00–10:00、b 9:30–11:00、c 10:00–10:30：c 放进 a 空出来的第 0 列，组内两列。
    const placed = layoutDay([seg('a', 540, 600), seg('b', 570, 660), seg('c', 600, 630)])
    expect(placed.map(p => [p.key, p.col, p.cols])).toEqual([['a', 0, 2], ['b', 1, 2], ['c', 0, 2]])
  })

  it('三个同时开始的块分三列；组结束后的块重新从一列开始', () => {
    const placed = layoutDay([seg('a', 540, 600), seg('b', 540, 600), seg('c', 540, 590), seg('d', 700, 760)])
    expect(placed.filter(p => p.key !== 'd').map(p => p.cols)).toEqual([3, 3, 3])
    expect(new Set(placed.filter(p => p.key !== 'd').map(p => p.col))).toEqual(new Set([0, 1, 2]))
    expect(placed.find(p => p.key === 'd')).toMatchObject({ col: 0, cols: 1 })
  })
})

describe('计划与实际专注的布局', () => {
  it('与专注部分重叠的计划全程显示在左半列，专注在单独出现时可占整列', () => {
    const placed = layoutWeekDay([seg('p', 780, 840)], [focusSeg(1, 810, 870)], 0)
    expect(placed.map(p => [p.kind, p.startMin, p.endMin, p.left, p.width])).toEqual([
      ['plan', 780, 840, 0, 50],
      ['focus', 810, 840, 50, 50],
      ['focus', 840, 870, 0, 100],
    ])
    expect(placed.filter(p => p.primary).map(p => p.kind)).toEqual(['plan', 'focus'])
  })

  it('计划在专注结束后仍保持半宽，首尾相接的独立计划占整列', () => {
    const plans = [seg('before', 780, 858), seg('p', 860, 960), seg('after', 960, 1_020)]
    const placed = layoutWeekDay(plans, [focusSeg(1, 858, 902)], 0)
    expect(placed.map(p => [p.kind, p.startMin, p.endMin, p.left, p.width])).toEqual([
      ['plan', 780, 858, 0, 100],
      ['plan', 860, 960, 0, 50],
      ['plan', 960, 1_020, 0, 100],
      ['focus', 858, 860, 0, 100],
      ['focus', 860, 902, 50, 50],
    ])
  })

  it('同组的计划共用左半列，即使其中只有一个计划与专注相交', () => {
    const plans = [seg('a', 540, 600), seg('b', 570, 660)]
    const placed = layoutWeekDay(plans, [focusSeg(1, 610, 640)], 0)
    expect(placed.map(p => [p.kind, p.startMin, p.endMin, p.left, p.width])).toEqual([
      ['plan', 540, 600, 0, 25],
      ['plan', 570, 660, 25, 25],
      ['focus', 610, 640, 50, 50],
    ])
  })

  it('凌晨折叠后裁掉不可见区间，重叠计划各在计划侧排一列', () => {
    const plans = [seg('overnight', 180, 239), seg('p', 390, 480), seg('q', 420, 480)]
    const placed = layoutWeekDay(plans, [focusSeg(1, 420, 480)], EARLY_HOURS_END)
    expect(placed.map(p => [p.kind, p.startMin, p.endMin, p.left, p.width])).toEqual([
      ['plan', 420, 480, 0, 25],
      ['plan', 420, 480, 25, 25],
      ['focus', 420, 480, 50, 50],
    ])
  })

  it('专注重叠发生在折叠的凌晨时段，计划可见的后半段仍占半列', () => {
    const placed = layoutWeekDay([seg('p', 390, 480)], [focusSeg(1, 400, 410)], EARLY_HOURS_END)
    expect(placed.map(p => [p.kind, p.startMin, p.endMin, p.left, p.width])).toEqual([
      ['plan', 420, 480, 0, 50],
    ])
  })

  it('跨午夜专注按天切段，运行中的区间到当前时刻，保留暂停空档', () => {
    const days = weekDays('2026-11-11', 1)
    const first = { ...focusSeg(1, 0, 1).interval, startAt: at('2026-11-10', '23:50'), endAt: at('2026-11-11', '00:10') }
    const running = { ...focusSeg(2, 0, 1).interval, startAt: at('2026-11-11', '00:30'), endAt: null }
    const actuals = splitFocusByDay([first, running], days, TZ, at('2026-11-11', '00:37'))
    expect(actuals.get('2026-11-10')).toEqual([expect.objectContaining({ startMin: 1_430, endMin: DAY_MINUTES })])
    expect(actuals.get('2026-11-11')).toEqual([
      expect.objectContaining({ startMin: 0, endMin: 10 }),
      expect.objectContaining({ startMin: 30, endMin: 37 }),
    ])
  })

  it('用可见网格起点匹配拖选，向上或向下均按 15 分钟边界取整', () => {
    expect(slotSelection(301, 370, EARLY_HOURS_END)).toEqual({ startMin: 795, endMin: 885 })
    expect(slotSelection(370, 301, EARLY_HOURS_END)).toEqual({ startMin: 795, endMin: 885 })
    expect(slotSelection(-50, 1, EARLY_HOURS_END)).toEqual({ startMin: 420, endMin: 435 })
    expect(slotSelection(10_000, 10_000, 0)).toEqual({ startMin: DAY_MINUTES - 15, endMin: DAY_MINUTES })
  })
})

describe('按天切段（design-spec 7.4 换时区后的跨日块）', () => {
  const days = weekDays('2026-11-11', 1)

  it('周起始按设置：周一或周日', () => {
    expect(weekDays('2026-11-11', 1)[0]).toBe('2026-11-09')
    expect(weekDays('2026-11-11', 0)[0]).toBe('2026-11-08')
  })

  it('上海 12:30–13:30 的块在纽约跨过午夜：分成两段并标「跨日」', () => {
    const item = calendarBlock(block({ startAt: at('2026-11-11', '12:30'), endAt: at('2026-11-11', '13:30') }))
    const segments = splitByDay([item], days, 'America/New_York')
    const first = segments.get('2026-11-10') ?? []
    const second = segments.get('2026-11-11') ?? []
    expect(first).toHaveLength(1)
    expect(second).toHaveLength(1)
    expect(first[0]).toMatchObject({
      startMin: 23 * 60 + 30, endMin: DAY_MINUTES, crossDay: true, continuesAfter: true, continuesBefore: false,
    })
    expect(second[0]).toMatchObject({ startMin: 0, endMin: 30, crossDay: true, continuesBefore: true, continuesAfter: false })
  })

  it('同一个块在上海不跨日，只有一段', () => {
    const item = calendarBlock(block({ startAt: at('2026-11-11', '12:30'), endAt: at('2026-11-11', '13:30') }))
    const segments = splitByDay([item], days, TZ)
    expect(segments.get('2026-11-11')).toHaveLength(1)
    expect(segments.get('2026-11-11')?.[0]).toMatchObject({ startMin: 750, endMin: 810, crossDay: false })
  })

  it('终点恰好是次日 0:00 不算跨日（D32），画到 24:00', () => {
    const item = calendarBlock(block({ startAt: at('2026-11-11', '23:00'), endAt: at('2026-11-12', '00:00') }))
    const segments = splitByDay([item], days, TZ)
    expect(segments.get('2026-11-11')?.[0]).toMatchObject({ startMin: 23 * 60, endMin: DAY_MINUTES, crossDay: false })
    expect(segments.get('2026-11-12')).toEqual([])
  })

  it('查询区间是首日 0:00 到末日次日 0:00', () => {
    expect(rangeOfDays(days, TZ)).toEqual({ from: startOfLocalDay('2026-11-09', TZ), to: startOfLocalDay('2026-11-16', TZ) })
  })

  it('点空白时段按 30 分钟向下取整', () => {
    expect(slotMinute(9.5 * 48 + 10)).toBe(9 * 60 + 30)
    expect(slotMinute(0)).toBe(0)
    expect(slotMinute(10_000)).toBe(DAY_MINUTES - 30)
  })
})

describe('月视图（C-02）', () => {
  const items = [
    calendarBlock(block({ id: 'blk_4', startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00') })),
    calendarBlock(block({ id: 'blk_1', startAt: at('2026-11-12', '08:00'), endAt: at('2026-11-12', '09:00') })),
    calendarBlock(block({ id: 'blk_3', startAt: at('2026-11-12', '11:00'), endAt: at('2026-11-12', '12:00') })),
    calendarBlock(block({ id: 'blk_2', startAt: at('2026-11-12', '09:30'), endAt: at('2026-11-12', '10:00') })),
  ]

  it('6 × 7 网格；每天按开始时间最多 3 条，其余折叠成「还有 N 项」', () => {
    const cells = monthCells('2026-11-11', 1, items, [], TZ)
    expect(cells).toHaveLength(42)
    const cell = cells.find(c => c.day === '2026-11-12')
    expect(cell?.visible.map(s => s.item.block.id)).toEqual(['blk_1', 'blk_2', 'blk_3'])
    expect(cell?.hidden).toBe(1)
    expect(cell?.all).toHaveLength(4)
    expect(cells[0]?.day).toBe('2026-10-26')
    expect(cells.find(c => c.day === '2026-10-31')?.inMonth).toBe(false)
  })

  it('同一天周视图和月视图的内容一致（都经 splitByDay）', () => {
    const week = splitByDay(items, weekDays('2026-11-12', 1), TZ).get('2026-11-12') ?? []
    const month = monthCells('2026-11-12', 1, items, [], TZ).find(c => c.day === '2026-11-12')?.all ?? []
    expect(month.map(s => s.key)).toEqual(week.map(s => s.key))
  })

  it('截止日期按日期标在当天，和块分开', () => {
    const cells = monthCells('2026-11-11', 1, [], [{ taskId: 'tsk_x', title: '整理结果', dueDate: '2026-11-13', status: 'todo', projectColor: null, overdue: false }], TZ)
    expect(cells.find(c => c.day === '2026-11-13')?.dues.map(d => d.title)).toEqual(['整理结果'])
    expect(cells.find(c => c.day === '2026-11-13')?.visible).toEqual([])
  })
})
