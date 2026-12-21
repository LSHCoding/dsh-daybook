// 未认证事件的日志限流（审查 #168、#187）：每个类别一个窗口里只记第一条，窗口里压掉的条数在下一次记的时候带上。
import { describe, expect, it } from 'vitest'
import { createLogLimiter, LOG_LIMIT_WINDOW_MS } from '../../../src/app/main/log-limit.ts'

describe('createLogLimiter', () => {
  it('第一条记（压掉 0 条），窗口内的不记，窗口过后再记并带上被压掉的条数', () => {
    let now = 0
    const limit = createLogLimiter(() => now)
    expect(limit('a')).toBe(0)
    expect(limit('a')).toBeNull()
    expect(limit('a')).toBeNull()
    now = LOG_LIMIT_WINDOW_MS - 1
    expect(limit('a')).toBeNull()
    now = LOG_LIMIT_WINDOW_MS
    expect(limit('a')).toBe(3)
    expect(limit('a')).toBeNull()
  })

  it('不同类别各算各的', () => {
    const limit = createLogLimiter(() => 0)
    expect(limit('a')).toBe(0)
    expect(limit('b')).toBe(0)
    expect(limit('a')).toBeNull()
  })

  it('时钟往回拨时重新开始计窗口', () => {
    let now = 100_000
    const limit = createLogLimiter(() => now)
    expect(limit('a')).toBe(0)
    now = 10
    expect(limit('a')).toBe(0)
  })
})
