// 计划 · 实际 · 记录的小图形（V0.1.2 spec 4.16）。计划是项目色浅底加左边一条，实际是项目色竖条，记录是空心小圆；
// 独立专注、计时中、待核对、AI 来源的记录用 data 属性切换颜色。项目色由外层的 .db-pc-N 类给（--pc、--pc-tint）。

import type { CSSProperties, ReactElement } from 'react'

export interface GlyphProps {
  kind: 'plan' | 'actual' | 'note'
  /** 项目色类（colorClass(color)）；放在外层已经有项目色类时不用给。 */
  pc?: string | undefined
  /** 实际：独立专注（低对比实心，不属于任何项目）。 */
  standalone?: boolean | undefined
  /** 实际：计时中（绿）。 */
  running?: boolean | undefined
  /** 实际：待核对（橙）。 */
  reconcile?: boolean | undefined
  /** 记录：AI 来源（实心 AI 色）。 */
  ai?: boolean | undefined
  /** 计划：没挂项目的日常块（绿色斜纹）。 */
  routine?: boolean | undefined
  style?: CSSProperties | undefined
}

function flag(on: boolean | undefined): '' | undefined {
  return on === true ? '' : undefined
}

export function Glyph({ kind, pc, standalone, running, reconcile, ai, routine, style }: GlyphProps): ReactElement {
  return (
    <span
      className={`db-glyph-${kind}${pc === undefined ? '' : ` ${pc}`}`}
      data-standalone={flag(standalone)}
      data-running={flag(running)}
      data-reconcile={flag(reconcile)}
      data-ai={flag(ai)}
      data-routine={flag(routine)}
      style={style}
      aria-hidden="true"
    />
  )
}
