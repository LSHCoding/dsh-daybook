// 截止说明里的截止时间：写在日期后面，已过期的只写天数；「今天」「已过期」只按日期算。

import { describe, expect, it } from 'vitest'
import { dueShort } from '../../../src/app/renderer/main/pages/due-short.ts'

describe('dueShort', () => {
  const today = '2026-11-11'

  it('没有截止时间时和以前一样', () => {
    expect(dueShort('zh', '2026-11-12', today)).toMatchObject({ when: '明天', text: '截止 明天', today: false, overdue: false })
    expect(dueShort('zh', today, today, null)).toMatchObject({ when: '今天', today: true })
  })

  it('截止时间写在日期后面', () => {
    expect(dueShort('zh', today, today, '14:30')).toEqual({ when: '今天 14:30', text: '截止 今天 14:30', today: true, overdue: false })
    expect(dueShort('zh', '2026-11-12', today, '09:00').when).toBe('明天 09:00')
    expect(dueShort('zh', '2026-11-14', today, '09:00').when).toBe('周六 09:00')
    expect(dueShort('zh', '2026-11-30', today, '09:00').when).toBe('11-30 09:00')
    expect(dueShort('en', '2026-11-12', today, '09:00').text).toBe('Due Tomorrow 09:00')
  })

  it('已过期的只写天数，不带时间；今天 00:01 截止的任务这一天都不算过期', () => {
    expect(dueShort('zh', '2026-11-09', today, '09:00')).toEqual({ when: '已过期 2 天', text: '已过期 2 天', today: false, overdue: true })
    expect(dueShort('zh', today, today, '00:01')).toMatchObject({ today: true, overdue: false })
  })

  it('不在今年的截止日期带上年份，和今年同一天的写法区分开', () => {
    expect(dueShort('zh', '2026-12-31', '2026-12-20').when).toBe('12-31')
    expect(dueShort('zh', '2027-12-31', '2026-12-20').when).toBe('2027-12-31')
    expect(dueShort('en', '2027-12-31', '2026-12-20', '09:00').text).toBe('Due 2027-12-31 09:00')
  })
})
