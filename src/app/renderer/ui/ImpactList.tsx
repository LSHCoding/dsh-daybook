// 删除、移除确认框的影响表（spec 4.13）：左列只用「一起删除 / 一起移除 / 保留 / 标记 / 不受影响」，前两个红字。
// 颜色和键的文字按 kind 给，不比对字符串；键不在这五个词里时传自己的 label。

import type { ReactElement, ReactNode } from 'react'
import { useT } from '../i18n.ts'

export interface ImpactRow {
  kind: 'delete' | 'remove' | 'keep' | 'mark' | 'none'
  value: ReactNode
  label?: string
}

export function ImpactList({ rows }: { rows: ImpactRow[] }): ReactElement | null {
  const t = useT()
  if (rows.length === 0) return null
  return (
    <div className="db-impact">
      {rows.map((row, index) => (
        <div key={index} className="db-impact-row">
          <span className="db-impact-key" data-kind={row.kind}>{row.label ?? t(`confirm.impact.${row.kind}`)}</span>
          <span className="db-impact-val">{row.value}</span>
        </div>
      ))}
    </div>
  )
}
