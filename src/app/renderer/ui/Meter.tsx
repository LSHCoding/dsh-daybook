// 用量条（V0.1.2 spec 4.19）：48×4，材料估算占预算的比例，超了换橙色。教练的预算条、复盘的用量条都用这一个。

import type { ReactElement } from 'react'

export interface MeterProps {
  value: number
  limit: number
  /** 超了；不给时按 value > limit 算。 */
  over?: boolean | undefined
}

export function Meter({ value, limit, over }: MeterProps): ReactElement {
  const percent = limit > 0 ? Math.max(0, Math.min(100, Math.round((value / limit) * 100))) : 0
  return (
    <span className="db-meter" data-over={(over ?? value > limit) ? '' : undefined} aria-hidden="true">
      <i style={{ width: `${percent}%` }} />
    </span>
  )
}
