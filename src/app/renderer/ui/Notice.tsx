// 提示条（V0.1.2 spec 4.19「提示条」）：一句话的写法 <Notice action={…}>文字</Notice>（右端一个按钮），
// 给了 title / sub / actions 是主区提示条（图标 + 标题 + 说明 + 右端几个小按钮）。tone：warn 橙浅底、error 红浅底（role=alert）。
// 多条主区提示条放进 <Notices>，左右边缘和这一页的正文对齐。

import type { ReactElement, ReactNode } from 'react'
import { Icon } from './icons.tsx'
import { InfoGlyph } from './InfoTip.tsx'

export interface NoticeProps {
  tone?: 'warn' | 'error' | undefined
  /** 主区提示条的标题；给了就是 rich 形态。 */
  title?: string | undefined
  /** title 用 h2（页面的第一条提示）。 */
  heading?: boolean | undefined
  /** 主区提示条的说明（12，次要色）。 */
  sub?: string | undefined
  /** 主区提示条右端的按钮们。 */
  actions?: ReactNode | undefined
  /** 一句话提示条右端的按钮。 */
  action?: ReactNode | undefined
  /** 换掉默认图标（信息是 ⓘ，warn / error 是三角）。 */
  icon?: ReactNode | undefined
  role?: 'alert' | 'status' | 'note' | undefined
  className?: string | undefined
  /** 正文。 */
  children?: ReactNode | undefined
}

export function Notice({ tone, title, heading = false, sub, actions, action, icon, role, className, children }: NoticeProps): ReactElement {
  const rich = title !== undefined || sub !== undefined || actions !== undefined
  const classes = ['db-notice', tone === 'warn' ? 'db-notice-warn' : '', tone === 'error' ? 'db-notice-error' : '', rich ? 'db-notice-rich' : '', className ?? ''].filter(Boolean).join(' ')
  const glyph = icon ?? (tone === undefined ? <InfoGlyph /> : <Icon name="warning" />)
  return (
    <div className={classes} role={role ?? (tone === 'error' ? 'alert' : undefined)}>
      {glyph}
      {rich
        ? (
          <>
            <div className="db-notice-body">
              {title === undefined ? null : (heading ? <h2 className="db-notice-title">{title}</h2> : <p className="db-notice-title">{title}</p>)}
              {children === undefined ? null : <p className="db-notice-text">{children}</p>}
              {sub === undefined ? null : <p className="db-notice-sub">{sub}</p>}
            </div>
            {actions === undefined ? null : <div className="db-notice-actions">{actions}</div>}
          </>
        )
        : (
          <>
            <span>{children}</span>
            {action}
          </>
        )}
    </div>
  )
}

/** 主区提示条的外框：左右边缘跟这一页的正文对齐（列页面、阅读页跟着栏走）。 */
export function Notices({ label, children }: { label?: string; children: ReactNode }): ReactElement {
  return <div className="db-notices" role="region" aria-label={label}>{children}</div>
}
