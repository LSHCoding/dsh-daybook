import { describe, expect, it } from 'vitest'
import { defaultSlot } from '../../../src/app/renderer/main/task/default-slot.ts'
import { at, TZ } from './fixtures.ts'

const NEW_YORK = 'America/New_York'

function slot(date: string, start: string, end: string, tz = TZ): { startAt: number; endAt: number } {
  return { startAt: at(date, start, tz), endAt: at(date, end, tz) }
}

describe('「添加时段」的预填时段（V0.1.1 任务详情）', () => {
  it('今天还没有计划：从下一个整点开始，长度取预计投入，没有预计时 1 小时', () => {
    expect(defaultSlot(at('2026-11-11', '10:00'), TZ, [], null)).toEqual({ date: '2026-11-11', startMin: 11 * 60, endMin: 12 * 60 })
    expect(defaultSlot(at('2026-11-11', '10:20'), TZ, [], 90)).toEqual({ date: '2026-11-11', startMin: 11 * 60, endMin: 12 * 60 + 30 })
  })

  it('接在今天最后一段之后，按 15 分钟取整；已经过去的、别的日子的计划不影响', () => {
    const blocks = [slot('2026-11-11', '09:00', '12:10'), slot('2026-11-11', '08:00', '08:30'), slot('2026-11-12', '13:00', '18:00')]
    expect(defaultSlot(at('2026-11-11', '10:00'), TZ, blocks, 60)).toEqual({ date: '2026-11-11', startMin: 12 * 60 + 15, endMin: 13 * 60 + 15 })
    expect(defaultSlot(at('2026-11-11', '15:30'), TZ, blocks, 60)).toEqual({ date: '2026-11-11', startMin: 16 * 60, endMin: 17 * 60 })
  })

  it('开始最晚到 22:00；再晚就排到明天 9:00', () => {
    expect(defaultSlot(at('2026-11-11', '21:30'), TZ, [], 60)).toEqual({ date: '2026-11-11', startMin: 22 * 60, endMin: 23 * 60 })
    expect(defaultSlot(at('2026-11-11', '22:10'), TZ, [], 60)).toEqual({ date: '2026-11-12', startMin: 9 * 60, endMin: 10 * 60 })
    expect(defaultSlot(at('2026-11-11', '23:30'), TZ, [], 60)).toEqual({ date: '2026-11-12', startMin: 9 * 60, endMin: 10 * 60 })
    expect(defaultSlot(at('2026-11-11', '10:00'), TZ, [slot('2026-11-11', '20:00', '22:20')], 60)).toEqual({ date: '2026-11-12', startMin: 9 * 60, endMin: 10 * 60 })
  })

  it('今天最后一段排到午夜：排到明天；长度超过当天剩下的时间时到当天结束为止', () => {
    const toMidnight = { startAt: at('2026-11-11', '20:00'), endAt: at('2026-11-12', '00:00') }
    expect(defaultSlot(at('2026-11-11', '10:00'), TZ, [toMidnight], 60)).toEqual({ date: '2026-11-12', startMin: 9 * 60, endMin: 10 * 60 })
    expect(defaultSlot(at('2026-11-11', '10:00'), TZ, [], 1440)).toEqual({ date: '2026-11-11', startMin: 11 * 60, endMin: 24 * 60 })
  })

  it('夏令时开始那天的凌晨（纽约 02:00 不存在）：预填的开始是切换后实际的整点', () => {
    expect(defaultSlot(at('2026-03-08', '01:30', NEW_YORK), NEW_YORK, [], 60)).toEqual({ date: '2026-03-08', startMin: 3 * 60, endMin: 4 * 60 })
  })
})
