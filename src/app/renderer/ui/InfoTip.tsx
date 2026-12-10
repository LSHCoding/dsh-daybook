// 说明按钮 ⓘ（V0.1.2 spec 4.21）：24×24、12 图标、三级色；说明同时是悬停提示和读屏名，点了什么都不做。
// 材料预览的估算说明、复盘页生成中、复盘的生成任务说明共用。

import type { ReactElement } from 'react'
import { Tooltip } from './Tooltip.tsx'

/** ⓘ 图形；Notice、EmptyState 默认图标也用它。 */
export function InfoGlyph({ className }: { className?: string }): ReactElement {
  return (
    <svg className={`db-icon${className === undefined ? '' : ` ${className}`}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 7.3v3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="5.2" r="0.85" fill="currentColor" />
    </svg>
  )
}

export interface InfoTipProps {
  /** 说明文字：悬停提示和读屏名。 */
  text: string
  className?: string | undefined
}

export function InfoTip({ text, className }: InfoTipProps): ReactElement {
  return (
    <Tooltip text={text}>
      <button type="button" className={`db-btn db-btn-icon db-btn-sm db-info-tip${className === undefined ? '' : ` ${className}`}`} aria-label={text}>
        <InfoGlyph className="db-icon-12" />
      </button>
    </Tooltip>
  )
}
