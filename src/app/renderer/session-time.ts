// 会话累计时长的显示（需求 R-01，design-spec 9.7）：各运行区间之和，不含暂停。
// 待核对的会话在用户选择之前不改数据，界面上的累计时长按「截止到最后活动时间」显示，不把空白算进去。
// 顶栏、任务详情、项目时间线、改归属对话框、核对对话框都用这一处，免得有的地方把空白算进去、有的地方不算。

import { sessionDurationMs } from '../../shared/time-rules.ts'
import type { SessionInterval, WorkSession } from '../../shared/types.ts'

/** 各区间截止到 limit 的时长之和；区间还没结束时也只算到 limit。 */
export function elapsedUntil(intervals: readonly SessionInterval[], limit: number): number {
  let total = 0
  for (const interval of intervals) {
    const end = Math.min(interval.endAt ?? limit, limit)
    if (end > interval.startAt) total += end - interval.startAt
  }
  return total
}

/** 会话此刻应显示的累计时长：待核对时截止到最后活动时间，否则未结束的区间算到 now。 */
export function sessionElapsed(session: Pick<WorkSession, 'intervals' | 'reconcilePending' | 'lastActivityAt'>, now: number): number {
  return session.reconcilePending ? elapsedUntil(session.intervals, session.lastActivityAt) : sessionDurationMs(session.intervals, now)
}
