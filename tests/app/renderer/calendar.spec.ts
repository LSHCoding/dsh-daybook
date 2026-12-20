import { describe, expect, it } from 'vitest'
import {
  DAY_MINUTES, EARLY_HOURS_END, isoWeek, layoutDay, layoutWeekDay, maxBlockColumns, monthCells, rangeOfDays, slotMinute, slotSelection,
  splitByDay, splitFocusByDay, weekDays, weekScrollTop, type DaySegment, type FocusSegment,
} from '../../../src/app/renderer/calendar.ts'
import { startOfLocalDay, zonedToEpoch } from '../../../src/shared/time.ts'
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

describe('周视图一天的布局：计划并排，实际专注在右侧轨道', () => {
  it('计划不再给专注让出半列：有专注重叠时计划照样占满，专注单独排进轨道', () => {
    const layout = layoutWeekDay([seg('p', 780, 840)], [focusSeg(1, 810, 870)], 0)
    expect(layout.plans.map(p => [p.key, p.startMin, p.endMin, p.col, p.cols])).toEqual([['p', 780, 840, 0, 1]])
    expect(layout.actuals.map(a => [a.startMin, a.endMin, a.lane, a.lanes])).toEqual([[810, 870, 0, 1]])
    expect(layout.more).toEqual([])
  })

  it('同类计划重叠时并排，首尾相接的不并排', () => {
    const layout = layoutWeekDay([seg('a', 540, 600), seg('b', 570, 660), seg('c', 660, 720)], [], 0)
    expect(layout.plans.map(p => [p.key, p.col, p.cols])).toEqual([['a', 0, 2], ['b', 1, 2], ['c', 0, 1]])
  })

  it('重叠的专注在轨道里等分', () => {
    const layout = layoutWeekDay([], [focusSeg(1, 600, 660), focusSeg(2, 630, 690)], 0)
    expect(layout.actuals.map(a => [a.segment.interval.intervalId, a.lane, a.lanes])).toEqual([[1, 0, 2], [2, 1, 2]])
  })

  it('并排放不下的收成最右一列的「+N」，覆盖这些块的起止范围', () => {
    const plans = [seg('a', 540, 600), seg('b', 540, 600), seg('c', 540, 660), seg('d', 555, 600)]
    const three = layoutWeekDay(plans, [], 0, 3)
    // 开始相同时长的排前面：c 占第 0 列，a、b、d 依次往后；第 2 列起（b、d）收进「+N」。
    expect(three.plans.map(p => [p.key, p.col, p.cols])).toEqual([['c', 0, 3], ['a', 1, 3]])
    expect(three.more).toHaveLength(1)
    expect(three.more[0]).toMatchObject({ col: 2, cols: 3, startMin: 540, endMin: 600 })
    expect(three.more[0]?.hidden.map(segment => segment.key)).toEqual(['b', 'd'])
    const two = layoutWeekDay([seg('a', 540, 600), seg('b', 540, 600), seg('c', 540, 600)], [], 0, 2)
    expect(two.plans.map(p => [p.key, p.cols])).toEqual([['a', 2]])
    expect(two.more[0]).toMatchObject({ col: 1, cols: 2 })
    expect(two.more[0]?.hidden).toHaveLength(2)
  })

  it('只在时间重叠的簇里并排：不和专注重叠的计划、不和计划重叠的专注占满整列', () => {
    const layout = layoutWeekDay(
      [seg('only', 540, 600), seg('both', 780, 840), seg('both2', 800, 860)],
      [focusSeg(1, 810, 870), focusSeg(2, 900, 960), focusSeg(3, 920, 980)],
      0,
    )
    expect(layout.plans.map(p => [p.key, p.full])).toEqual([['only', true], ['both', false], ['both2', false]])
    expect(layout.actuals.map(a => [a.segment.interval.intervalId, a.full, a.lanes])).toEqual([[1, false, 1], [2, true, 2], [3, true, 2]])
  })

  it('首尾相接不算重叠，占满整列；一簇里只要有一段和对面重叠，整簇都不占满', () => {
    const touching = layoutWeekDay([seg('p', 540, 600)], [focusSeg(1, 600, 660)], 0)
    expect(touching.plans[0]?.full).toBe(true)
    expect(touching.actuals[0]?.full).toBe(true)
    // a、b 重叠成一簇，专注只压到 b：a 也留在 60% 里
    const cluster = layoutWeekDay([seg('a', 540, 600), seg('b', 570, 660)], [focusSeg(1, 630, 690)], 0)
    expect(cluster.plans.map(p => [p.key, p.full])).toEqual([['a', false], ['b', false]])
    expect(cluster.actuals[0]?.full).toBe(false)
  })

  it('一天里两簇都放不下时各有一个「+N」，只覆盖本簇收起的块，中间的块不被盖住', () => {
    const plans = [
      seg('a1', 540, 600), seg('a2', 540, 600), seg('a3', 540, 600),
      seg('m', 720, 780),
      seg('b1', 900, 960), seg('b2', 900, 960), seg('b3', 900, 960),
    ]
    const layout = layoutWeekDay(plans, [focusSeg(1, 910, 930)], 0, 2)
    expect(layout.more.map(slice => [slice.startMin, slice.endMin, slice.hidden.map(segment => segment.key)])).toEqual([
      [540, 600, ['a2', 'a3']],
      [900, 960, ['b2', 'b3']],
    ])
    expect(new Set(layout.more.map(slice => slice.key)).size).toBe(2)
    // 各簇的 full 按本簇算：第二簇和专注重叠，第一簇不
    expect(layout.more.map(slice => slice.full)).toEqual([true, false])
    expect(layout.plans.map(p => p.key)).toEqual(['a1', 'm', 'b1'])
  })

  it('没有专注（未来的日子）时计划全部占满；「+N」只在被收起的计划都占满时才占满', () => {
    const plans = [seg('a', 540, 600), seg('b', 540, 600), seg('c', 540, 600)]
    expect(layoutWeekDay(plans, [], 0, 2).more[0]?.full).toBe(true)
    expect(layoutWeekDay(plans, [focusSeg(1, 560, 580)], 0, 2).more[0]?.full).toBe(false)
    expect(layoutWeekDay(plans, [], 0, 2).plans.every(p => p.full)).toBe(true)
  })

  it('块高不到 16px 标为 tiny（20 分钟刚好 16px，不算）', () => {
    const layout = layoutWeekDay([seg('short', 540, 555), seg('edge', 600, 620)], [], 0)
    expect(layout.plans.map(p => [p.key, p.tiny])).toEqual([['short', true], ['edge', false]])
  })

  it('凌晨折叠后裁掉不可见区间；整段都在折叠区里的不画', () => {
    const plans = [seg('overnight', 180, 239), seg('p', 390, 480), seg('q', 420, 480)]
    const layout = layoutWeekDay(plans, [focusSeg(1, 420, 480), focusSeg(2, 60, 90)], EARLY_HOURS_END)
    expect(layout.plans.map(p => [p.key, p.startMin, p.endMin, p.col, p.cols])).toEqual([['p', 420, 480, 0, 2], ['q', 420, 480, 1, 2]])
    expect(layout.actuals.map(a => [a.startMin, a.endMin])).toEqual([[420, 480]])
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

describe('并排列数按日列的实际宽度（V0.1.2 spec 5.1）', () => {
  it('每块宽「可用宽 / n − 2」不小于 36：未来的日子可用宽是列宽 − 4，今天和过去让出 8px 轨道再留 9px', () => {
    expect(maxBlockColumns(125, true)).toBe(3)
    expect(maxBlockColumns(125, false)).toBe(2)
    expect(maxBlockColumns(87, true)).toBe(2)
    expect(maxBlockColumns(94, true)).toBe(2)
    expect(maxBlockColumns(40, true)).toBe(2)
  })
})

describe('打开周视图时的滚动位置（V0.1.2 spec 5.1）', () => {
  const view = { visibleStart: EARLY_HOURS_END, viewHeight: 600, maxTop: 300 }

  it('当前周：「现在」落在可见区上三分之一处，夹在 0 和最大值之间', () => {
    // 12:00 的 y 是 (720 − 420) / 60 × 48 = 240，减去 600 / 3 = 200 → 40。
    expect(weekScrollTop({ ...view, nowMinute: 12 * 60, earliestMinute: null })).toBe(40)
    expect(weekScrollTop({ ...view, nowMinute: 8 * 60, earliestMinute: null })).toBe(0)
    expect(weekScrollTop({ ...view, nowMinute: 23 * 60, earliestMinute: null })).toBe(300)
  })

  it('别的周：最早的块或轨道往上留 10px；都没有时停在 08:00', () => {
    expect(weekScrollTop({ ...view, maxTop: 800, nowMinute: null, earliestMinute: 16 * 60 })).toBe((16 * 60 - 420) / 60 * 48 - 10)
    expect(weekScrollTop({ ...view, nowMinute: null, earliestMinute: 16 * 60 })).toBe(300)
    expect(weekScrollTop({ ...view, nowMinute: null, earliestMinute: null })).toBe(38)
    expect(weekScrollTop({ ...view, nowMinute: null, earliestMinute: 7 * 60 })).toBe(0)
  })
})

describe('ISO 周', () => {
  it('周一开始，含当年第一个周四的那周是第 1 周', () => {
    expect(isoWeek('2026-12-07')).toEqual({ year: 2026, week: 50 })
    expect(isoWeek('2026-12-13')).toEqual({ year: 2026, week: 50 })
    expect(isoWeek('2026-01-01')).toEqual({ year: 2026, week: 1 })
    expect(isoWeek('2027-01-01')).toEqual({ year: 2026, week: 53 })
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

describe('并排上限按簇取（占满整列的簇用整列宽的上限）', () => {
  it('今天、过去的列里没有专注的三块重叠是 full，按整列宽排成 3 列，不收成「+2」', () => {
    const plans = [seg('c1', 540, 600), seg('c2', 540, 600), seg('c3', 540, 600)]
    const maxColsOf = (full: boolean): number => maxBlockColumns(125, full)
    const layout = layoutWeekDay(plans, [], 0, maxColsOf)
    expect(layout.plans).toHaveLength(3)
    expect(layout.more).toEqual([])
    expect(layout.plans.every(slice => slice.full && slice.cols === 3)).toBe(true)
  })

  it('和专注重叠的簇仍按 60% 宽的上限，收成「+2」', () => {
    const plans = [seg('c1', 540, 600), seg('c2', 540, 600), seg('c3', 540, 600)]
    const layout = layoutWeekDay(plans, [focusSeg(1, 560, 580)], 0, full => maxBlockColumns(125, full))
    expect(layout.plans).toHaveLength(1)
    expect(layout.more[0]?.hidden).toHaveLength(2)
  })
})

describe('午夜切夏令时的日子（当天从 01:00 开始）', () => {
  it.each([['America/Havana', '2026-03-08', 3], ['America/Santiago', '2026-09-06', 9]] as const)('%s：01:00–02:00 的块画在 60–120 分钟', (tz, day, month) => {
    const startAt = zonedToEpoch({ year: 2026, month, day: Number(day.slice(8)), hour: 1, minute: 0 }, tz)
    const endAt = zonedToEpoch({ year: 2026, month, day: Number(day.slice(8)), hour: 2, minute: 0 }, tz)
    expect(startAt).toBe(startOfLocalDay(day, tz))
    const item = calendarBlock(block({ id: 'blk_dst', kind: 'routine', title: 'x', startAt, endAt, tz }))
    const [segment] = splitByDay([item], [day], tz).get(day) ?? []
    expect([segment?.startMin, segment?.endMin]).toEqual([60, 120])
  })
})
