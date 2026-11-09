import { describe, expect, it } from 'vitest'
import {
  addDays, addMonths, dayRange, diffDays, formatLocalDateTime, isLocalDate, localDateOf, localParts, monthGrid,
  parseLocalDate, parseLocalDateTime, startOfLocalDay, startOfWeek, toLocalDateTime, tzOffsetMs, weekdayOf, zonedToEpoch,
} from '../../src/shared/time.ts'

const H = 3_600_000

describe('localParts / tzOffsetMs', () => {
  it('上海是 +8，没有夏令时', () => {
    const ms = Date.UTC(2026, 10, 9, 1, 30)
    expect(localParts(ms, 'Asia/Shanghai')).toMatchObject({ year: 2026, month: 11, day: 9, hour: 9, minute: 30, weekday: 1 })
    expect(tzOffsetMs(ms, 'Asia/Shanghai')).toBe(8 * H)
  })

  it('纽约冬令时 -5、夏令时 -4', () => {
    expect(tzOffsetMs(Date.UTC(2026, 0, 15, 12), 'America/New_York')).toBe(-5 * H)
    expect(tzOffsetMs(Date.UTC(2026, 6, 15, 12), 'America/New_York')).toBe(-4 * H)
  })

  it('奥克兰在南半球，1 月是夏令时 +13', () => {
    expect(tzOffsetMs(Date.UTC(2026, 0, 15, 0), 'Pacific/Auckland')).toBe(13 * H)
  })
})

describe('zonedToEpoch', () => {
  it('普通时刻往返一致', () => {
    for (const tz of ['Asia/Shanghai', 'America/New_York', 'Europe/London', 'Pacific/Auckland', 'UTC']) {
      const ms = zonedToEpoch({ year: 2026, month: 11, day: 9, hour: 9, minute: 30 }, tz)
      expect(localParts(ms, tz)).toMatchObject({ year: 2026, month: 11, day: 9, hour: 9, minute: 30 })
    }
  })

  it('纽约夏令时开始那天 02:30 不存在，落在切换之后', () => {
    // 2026-03-08 02:00 EST 跳到 03:00 EDT
    const ms = zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, 'America/New_York')
    const p = localParts(ms, 'America/New_York')
    expect(p.hour).toBe(3)
    expect(p.minute).toBe(30)
  })

  it('纽约夏令时结束那天 01:30 出现两次，取较早的一个', () => {
    // 2026-11-01 02:00 EDT 回到 01:00 EST
    const ms = zonedToEpoch({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, 'America/New_York')
    expect(ms).toBe(Date.UTC(2026, 10, 1, 5, 30)) // 01:30 EDT = 05:30 UTC
  })

  it('切换日的本地 0:00 和次日 0:00 相差 23 或 25 小时', () => {
    const springStart = startOfLocalDay('2026-03-08', 'America/New_York')
    const springNext = startOfLocalDay('2026-03-09', 'America/New_York')
    expect(springNext - springStart).toBe(23 * H)
    const fallStart = startOfLocalDay('2026-11-01', 'America/New_York')
    const fallNext = startOfLocalDay('2026-11-02', 'America/New_York')
    expect(fallNext - fallStart).toBe(25 * H)
  })
})

describe('日历日', () => {
  it('解析与校验', () => {
    expect(parseLocalDate('2026-02-28')).toEqual({ year: 2026, month: 2, day: 28 })
    expect(parseLocalDate('2026-02-30')).toBeNull()
    expect(parseLocalDate('2026-2-3')).toBeNull()
    expect(isLocalDate('2028-02-29')).toBe(true)
    expect(isLocalDate('2027-02-29')).toBe(false)
  })

  it('加天、加月、相差天数、星期', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(diffDays('2026-11-09', '2026-11-13')).toBe(4)
    expect(diffDays('2026-11-13', '2026-11-09')).toBe(-4)
    expect(weekdayOf('2026-11-09')).toBe(1)
  })

  it('周起始：周一或周日', () => {
    expect(startOfWeek('2026-11-11', 1)).toBe('2026-11-09')
    expect(startOfWeek('2026-11-15', 1)).toBe('2026-11-09')
    expect(startOfWeek('2026-11-15', 0)).toBe('2026-11-15')
    expect(startOfWeek('2026-11-14', 0)).toBe('2026-11-08')
  })

  it('月视图网格 42 天，从包含 1 日的那一周开始', () => {
    const grid = monthGrid('2026-11-20', 1)
    expect(grid).toHaveLength(42)
    expect(grid[0]).toBe('2026-10-26')
    expect(grid).toContain('2026-11-01')
    expect(grid).toContain('2026-11-30')
  })
})

describe('时间点与本地日期', () => {
  it('同一时刻在不同时区可能是不同的日期', () => {
    const ms = Date.UTC(2026, 10, 9, 20, 0) // 上海 11-10 04:00，纽约 11-09 15:00
    expect(localDateOf(ms, 'Asia/Shanghai')).toBe('2026-11-10')
    expect(localDateOf(ms, 'America/New_York')).toBe('2026-11-09')
  })

  it('日期范围含首尾两天', () => {
    const r = dayRange('2026-11-09', '2026-11-15', 'Asia/Shanghai')
    expect(r.start).toBe(Date.UTC(2026, 10, 8, 16))
    expect(r.end).toBe(Date.UTC(2026, 10, 15, 16))
  })

  it('本地时间的格式化与解析往返', () => {
    const ms = Date.UTC(2026, 10, 11, 2, 42)
    expect(formatLocalDateTime(ms, 'Asia/Shanghai')).toBe('2026-11-11 10:42')
    expect(toLocalDateTime(ms, 'Asia/Shanghai')).toBe('2026-11-11T10:42')
    expect(parseLocalDateTime('2026-11-11T10:42', 'Asia/Shanghai')).toBe(ms)
    expect(parseLocalDateTime('2026-11-11 10:42', 'Asia/Shanghai')).toBeNull()
    expect(parseLocalDateTime('2026-11-31T10:42', 'Asia/Shanghai')).toBeNull()
    expect(parseLocalDateTime('2026-11-11T24:00', 'Asia/Shanghai')).toBeNull()
  })
})
