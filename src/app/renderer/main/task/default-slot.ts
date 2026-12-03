// 任务详情里「添加时段」的预填时段（V0.1.1 设计 task-detail.md「计划时段」）：
// 接在这个任务今天最后一段计划之后，不早于下一个整点；开始晚于 22:00 时排到明天 9:00。长度取预计投入，没有预计时 1 小时，
// 最多到当天结束。点击时才取当前时间：主窗口关闭只是隐藏，任务页可以开很久，用打开时的时间会预填一个已经过去的时段（C28）。

import { addDays, formatLocalTime, localDateOf, startOfLocalDay } from '../../../../shared/time.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { endWithinDay, nextWholeHour } from '../block-form-model.ts'

/** 今天的开始时刻晚于它就改排到明天（分钟数）。 */
export const LATE_START_MIN = 22 * 60
/** 改排到明天时的开始时刻（分钟数）。 */
export const NEXT_DAY_START_MIN = 9 * 60
const DEFAULT_LENGTH_MIN = 60
const STEP_MIN = 15

export interface DefaultSlot {
  date: LocalDate
  startMin: number
  endMin: number
}

function minutesOf(ms: number, tz: string): number {
  const [h, m] = formatLocalTime(ms, tz).split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

export function defaultSlot(
  now: number,
  tz: string,
  blocks: ReadonlyArray<{ startAt: number; endAt: number }>,
  estimateMinutes: number | null,
): DefaultSlot {
  const today = localDateOf(now, tz)
  const next = nextWholeHour(now, tz)
  let startMin = next.startMin
  let late = next.date !== today
  if (!late) {
    const lastEnd = blocks.filter(item => localDateOf(item.startAt, tz) === today).reduce((max, item) => Math.max(max, item.endAt), 0)
    if (lastEnd > 0) {
      // 最后一段一直排到午夜（终点是明天 0:00 或更晚）：今天已经没有可接的位置。
      if (lastEnd >= startOfLocalDay(addDays(today, 1), tz)) late = true
      else startMin = Math.max(startMin, Math.ceil(minutesOf(lastEnd, tz) / STEP_MIN) * STEP_MIN)
    }
  }
  const date = late || startMin > LATE_START_MIN ? addDays(today, 1) : today
  if (date !== today) startMin = NEXT_DAY_START_MIN
  const endMin = endWithinDay(date, startMin, estimateMinutes ?? DEFAULT_LENGTH_MIN, tz)
  return { date, startMin, endMin }
}
