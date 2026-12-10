// 活动时间线（V0.1.2 spec 5.13「经过」；GitHub、Linear 的活动时间线）：一轮一轮按时间往下，三列——左边时刻、中间这一轮的小图形
// （轮与轮之间一条竖线）、右边内容（说话人 + 这一轮是什么，下面是正文）。目前只有对话记录页用，复盘页以后可以用。
// who 的 kind 写进 data-who：coach 的小图形是 AI 色；说话人由调用方给（「你」「✦ 教练」「dsh 会话」），这里只排版。

import type { ReactElement, ReactNode } from 'react'

export interface ActivityRound {
  key: string
  /** 说话人：kind 决定小图形的颜色（coach 是 AI 色），label 是 12 的说话人标签；没有说话人的一轮不给。 */
  who?: { kind: 'you' | 'coach' | 'dsh'; label: ReactNode } | undefined
  /** 左列时刻（同一天只写 HH:mm，别的天带日期）；没有时刻的一轮给空串。 */
  time: string
  /** 中列小图形。 */
  mark: ReactNode
  /** 说话人后面这一轮是什么（可以是标题）。 */
  what: ReactNode
  /** 同一行右端的操作。 */
  right?: ReactNode
  body?: ReactNode
}

export function ActivityRounds({ rounds, label }: { rounds: readonly ActivityRound[]; label?: string | undefined }): ReactElement {
  return (
    <ol className="db-coach-rounds" aria-label={label}>
      {rounds.map(round => (
        <li key={round.key} className="db-coach-round" data-who={round.who?.kind ?? 'none'}>
          <span className="db-coach-round-time">{round.time}</span>
          <span className="db-coach-round-mark">{round.mark}</span>
          <div className="db-coach-round-main">
            <div className="db-coach-round-who">
              {round.who?.label}
              <span className="db-coach-round-what">{round.what}</span>
              {round.right === undefined ? null : <span className="db-coach-round-right">{round.right}</span>}
            </div>
            {round.body}
          </div>
        </li>
      ))}
    </ol>
  )
}
