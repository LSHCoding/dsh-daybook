// 过滤胶囊（V0.1.2 spec/search.md）：维度名 + 值 + ⌄ 的按钮，点开一个浮层（调用方用 Popover 包住它）。
// 没设值时只写维度名；设了值换「选中」底（data-set）；不可用时画成 aria-disabled，仍然可聚焦，悬停写原因。
// 读屏名「项目：全部」/「项目：读论文」。

import type { ReactElement, ReactNode } from 'react'
import { useT } from '../i18n.ts'
import { Icon } from './icons.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface FilterChipProps {
  /** 维度名：项目、任务、日期、来源、范围。 */
  label: string
  /** 设了的值（可带 ✦ 之类的小图形）；没设时不给。 */
  value?: ReactNode | undefined
  /** 值的纯文字，进读屏名。 */
  valueText?: string | undefined
  /** 没设值时读屏名里的「全部」。 */
  anyText: string
  /** 项目色类：值前面带一个 8px 项目色点。 */
  pc?: string | undefined
  haspopup?: 'menu' | 'dialog' | 'listbox' | undefined
  expanded?: boolean | undefined
  disabled?: boolean | undefined
  /** 不可用时的悬停说明。 */
  disabledTip?: string | undefined
  onClick?: () => void | undefined
}

export function FilterChip({ label, value, valueText, anyText, pc, haspopup = 'dialog', expanded = false, disabled = false, disabledTip, onClick }: FilterChipProps): ReactElement {
  const t = useT()
  const set = value !== undefined
  const chip = (
    <button
      type="button"
      className="db-chip db-search-chip"
      aria-haspopup={haspopup}
      aria-expanded={expanded}
      aria-disabled={disabled ? true : undefined}
      aria-label={t('common.labelValue', { label, value: set ? (valueText ?? '') : anyText })}
      data-set={set ? '' : undefined}
      onClick={() => {
        if (!disabled) onClick?.()
      }}
    >
      <span className="db-search-chip-k">{label}</span>
      {set
        ? (
          <>
            {pc === undefined ? null : <span className={`${pc} db-search-dot`}><span className="db-dot" /></span>}
            <span className="db-search-chip-v">{value}</span>
          </>
        )
        : null}
      <Icon name="chevron-down" className="db-icon-12 db-chev" />
    </button>
  )
  return disabled && disabledTip !== undefined ? <Tooltip text={disabledTip}>{chip}</Tooltip> : chip
}
