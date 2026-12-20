// 按钮（V0.1.2 spec 4.1，原型 DB.ui.btn）：.db-btn 加变体类。只有图标的按钮用 label 做读屏名和悬停提示；
// 按钮文字里不写快捷键，快捷键放在悬停提示（tip、tipKeys）和 aria-keyshortcuts 里。
// 有悬停提示的按钮自己包一层 Tooltip（500ms 延迟，键盘聚焦也出现）；已经在外面包了 Tooltip 的调用处，Tooltip 会给它打上 data-tooltip 标记，这里就不再重复。

import { forwardRef, type ButtonHTMLAttributes, type ReactElement } from 'react'
import { Icon, type IconName } from './icons.tsx'
import { Tooltip } from './Tooltip.tsx'

export type ButtonVariant = 'primary' | 'quiet' | 'danger' | 'danger-solid'

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** 按钮文字；iconOnly 时是读屏名和悬停提示。 */
  label: string
  variant?: ButtonVariant
  size?: 'sm' | 'lg'
  icon?: IconName
  /** 只有图标（.db-btn-icon）。 */
  iconOnly?: boolean
  /** 文字后面的计数（.db-btn-count）。 */
  count?: number | string
  /** 悬停提示；只有图标的按钮不给时用 label。 */
  tip?: string
  /** aria-keyshortcuts，例如「Meta+N」。 */
  keys?: string
  /** 悬停提示里的快捷键键帽，已经按平台写好（「⌘N」）；和 keys 不同，这个是给人看的。 */
  tipKeys?: string | readonly string[]
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { label, variant, size, icon, iconOnly = false, count, tip, keys, tipKeys, className, type = 'button', ...rest },
  ref,
): ReactElement {
  const classes = [
    'db-btn',
    variant === undefined ? '' : `db-btn-${variant}`,
    iconOnly ? 'db-btn-icon' : '',
    size === undefined ? '' : `db-btn-${size}`,
    className ?? '',
  ].filter(Boolean).join(' ')
  const tipText = tip ?? (iconOnly ? label : undefined)
  const button = (
    <button
      ref={ref}
      type={type}
      className={classes}
      aria-label={iconOnly ? label : rest['aria-label']}
      aria-keyshortcuts={keys}
      {...rest}
    >
      {icon === undefined ? null : <Icon name={icon} {...(size === 'sm' ? { className: 'db-icon-12' } : {})} />}
      {iconOnly ? null : <span>{label}</span>}
      {count === undefined ? null : <span className="db-btn-count">{count}</span>}
    </button>
  )
  if (tipText === undefined || tipText === '' || 'data-tooltip' in rest) return button
  return <Tooltip text={tipText} keys={tipKeys}>{button}</Tooltip>
})
