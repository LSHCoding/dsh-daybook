// AI 外观的小构件（V0.1.2 spec 4.15）：✦ 图形和「AI」标记。AI 内容和用户原文始终可区分，靠这个标记和 AI 浅底，不只靠颜色。

import type { ReactElement } from 'react'

/** ✦：AI 来源小标、AI 标记、记录元信息共用。继承文字颜色。 */
export function Sparkle({ className }: { className?: string }): ReactElement {
  return (
    <svg className={`db-icon${className === undefined ? '' : ` ${className}`}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M8 1.6l1.25 3.7a2 2 0 0 0 1.25 1.25L14.2 7.8l-3.7 1.25a2 2 0 0 0-1.25 1.25L8 14l-1.25-3.7A2 2 0 0 0 5.5 9.05L1.8 7.8l3.7-1.25A2 2 0 0 0 6.75 5.3z" fill="currentColor" />
    </svg>
  )
}

export interface AiMarkProps {
  /** 标记文字：「AI」或「AI 生成」。 */
  label?: string | undefined
  /** 带 AI 浅底的版本（高 20）；false 是纯文字加 ✦。 */
  tag?: boolean | undefined
}

export function AiMark({ label = 'AI', tag = true }: AiMarkProps): ReactElement {
  return (
    <span className={`db-ai-mark${tag ? ' db-ai-mark-tag' : ''}`}>
      <Sparkle />
      {label}
    </span>
  )
}
