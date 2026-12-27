// 「保存到」按钮（V0.1.2 inbox 组 C8、C9）：项目色点 / 收件箱图标 / 空心环（没有任务的会话）+ 名称 + 后缀 + ⌄。
// 后缀：进行中的会话是绿色计时图标，结束了的会话写时段，待核对写橙字。readOnly 时画成 role=img 的纯展示（没有 ⌄）。
// 外形是 .db-capture-target（screens.css），记一条对话框用它。快速记录小窗的归属是输入框上的标签（V0.1.9）。

import { forwardRef, type ReactElement } from 'react'
import { colorClass } from '../format.ts'
import { useT } from '../i18n.ts'
import { Icon } from './icons.tsx'
import { Tooltip } from './Tooltip.tsx'

export type TargetMark = 'dot' | 'inbox' | 'ring'

export type TargetSuffix = { kind: 'timer' } | { kind: 'text'; text: string; tone?: 'orange' }

export interface TargetButtonProps {
  mark: TargetMark
  name: string
  /** 项目色；null 是中性色。 */
  color: number | null
  suffix?: TargetSuffix | undefined
  /** 读屏名里「将保存到：」后面的整段，不给时用 name。 */
  ariaTarget?: string | undefined
  /** 悬停提示。 */
  tip?: string | undefined
  /** aria-keyshortcuts，例如 Meta+K。 */
  keys?: string | undefined
  /** 不能改：纯展示。 */
  readOnly?: boolean
  expanded?: boolean
  /** 保存位置失效：描红。 */
  invalid?: boolean
  onClick?: () => void
}

export const TargetButton = forwardRef<HTMLButtonElement, TargetButtonProps>(function TargetButton(
  { mark, name, color, suffix, ariaTarget, tip, keys, readOnly = false, expanded = false, invalid = false, onClick },
  ref,
): ReactElement {
  const t = useT()
  const aria = t('composer.saveToAria', { target: ariaTarget ?? name })
  const inner = (
    <>
      {mark === 'inbox' ? <Icon name="inbox" className="db-icon-12" /> : mark === 'ring' ? <Icon name="ring" className="db-icon-12" /> : <span className="db-dot" />}
      <span className="db-capture-target-name">{name}</span>
      {suffix === undefined
        ? null
        : suffix.kind === 'timer'
          ? <span className="db-capture-rule" aria-hidden="true"><Icon name="timer" /></span>
          : <span className="db-inbox-target-sub" data-tone={suffix.tone}>{suffix.text}</span>}
    </>
  )
  const className = `db-capture-target db-inbox-target ${colorClass(color)}`
  if (readOnly) {
    return <span className={className} data-locked="" role="img" aria-label={aria} title={ariaTarget ?? name}>{inner}</span>
  }
  const button = (
    <button
      ref={ref}
      type="button"
      className={className}
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={expanded}
      aria-keyshortcuts={keys}
      aria-label={aria}
      data-invalid={invalid ? '' : undefined}
      onClick={onClick}
    >
      {inner}
      <Icon name="chevron-down" className="db-icon-12 db-chev" />
    </button>
  )
  return tip === undefined || tip === '' ? button : <Tooltip text={tip}>{button}</Tooltip>
})
