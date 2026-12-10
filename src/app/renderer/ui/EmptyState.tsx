// 空状态（V0.1.2 spec 4.14）：居中，圆形图标底、标题、一句说明、可选的主按钮。
// 标题说现在是什么情况，不用感叹号；说明写东西会从哪里来或下一步能做什么；有明确下一步才放按钮。

import type { ReactElement, ReactNode } from 'react'
import { InfoGlyph } from './InfoTip.tsx'

export interface EmptyStateProps {
  title: string
  text?: string | undefined
  /** 图标；默认 ⓘ。给 20px 的图标（class db-icon-20）。 */
  icon?: ReactNode | undefined
  /** 下方的按钮。 */
  action?: ReactNode | undefined
  className?: string | undefined
}

export function EmptyState({ title, text, icon, action, className }: EmptyStateProps): ReactElement {
  return (
    <div className={`db-empty${className === undefined ? '' : ` ${className}`}`}>
      <div className="db-empty-icon">{icon ?? <InfoGlyph className="db-icon-20" />}</div>
      <div className="db-empty-title">{title}</div>
      {text === undefined ? null : <div className="db-empty-text">{text}</div>}
      {action}
    </div>
  )
}
