// AI 来源小标（V0.1.2 spec 4.15）：✦ + 来源文字（来自对话：项目「…」），来源是可点的下划线文字；来源删了写「来源已删除」，不可点。
// 出现在任务行元信息最前（compact：只放 ✦，悬停和读屏写全文）、任务详情标题下、计划行备注列、日历块浮层、记录元信息。
// 链接默认是 button；整行本身是按钮的地方（搜索结果）用 as="span"，按钮里不能再嵌按钮。

import type { ReactElement } from 'react'
import { Sparkle } from './AiMark.tsx'

export interface AiSourceProps {
  /** 来源文字（可点的那段）：「来自对话：项目「Q4 用户调研报告」」。 */
  label: string
  /** 来源文字前面的不可点前缀。 */
  prefix?: string | undefined
  /** 来源已经删了：显示 deletedLabel，不可点。 */
  deleted?: boolean | undefined
  /** 来源已删除的文字（task.deleted 之外的现有说法由调用方给）。 */
  deletedLabel?: string | undefined
  /** 点了打开来源；没有时只是文字。 */
  onOpen?: () => void | undefined
  /** 链接的读屏名；默认就是 label。 */
  ariaLabel?: string | undefined
  /** 只放 ✦：任务行元信息里用，label 是悬停和读屏名。 */
  compact?: boolean | undefined
  /** 链接画成 span（role=link），整行是按钮时用。 */
  as?: 'button' | 'span' | undefined
  /** 链接是否在 Tab 顺序里。收件箱的行本身是停点时给 false。 */
  tabbable?: boolean | undefined
}

export function AiSource({ label, prefix, deleted = false, deletedLabel, onOpen, ariaLabel, compact = false, as = 'button', tabbable = true }: AiSourceProps): ReactElement {
  if (compact) {
    return (
      <span className="db-ai-src" role="img" title={label} aria-label={ariaLabel ?? label}>
        <Sparkle />
      </span>
    )
  }
  if (deleted) {
    return (
      <span className="db-ai-src" data-deleted="">
        <Sparkle />
        <span>{prefix}{deletedLabel ?? label}</span>
      </span>
    )
  }
  const common = { className: 'db-ai-src-link', title: label, 'aria-label': ariaLabel }
  return (
    <span className="db-ai-src">
      <Sparkle />
      {prefix === undefined ? null : <span>{prefix}</span>}
      {as === 'span'
        ? (
          <span
            {...common}
            role="link"
            tabIndex={tabbable ? 0 : -1}
            onClick={onOpen}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onOpen?.()
            }}
          >
            {label}
          </span>
        )
        : <button {...common} type="button" tabIndex={tabbable ? undefined : -1} onClick={onOpen}>{label}</button>}
    </span>
  )
}
