// 设置页的组和行（V0.1.2 spec 5.15）：组 = 组头（13 / 600 加下划线）+ 可选的一行说明 + 若干行；
// 行 = 左边名称加说明 / 状态，右边控件。开关行整行是 <label>，点哪里都切换。

import type { ReactElement, ReactNode } from 'react'
import { Icon } from './icons.tsx'

export function SettingsGroup({ id, title, intro, children }: {
  id: string
  title: string
  intro?: string
  children: ReactNode
}): ReactElement {
  return (
    <section className="db-settings-group" data-group={id} aria-labelledby={`db-settings-g-${id}`}>
      <div className="db-settings-head">
        <h2 className="db-settings-title" id={`db-settings-g-${id}`}>{title}</h2>
      </div>
      {intro === undefined ? null : <p className="db-settings-intro">{intro}</p>}
      {children}
    </section>
  )
}

export interface SettingsRowProps {
  title: string
  /** 名称下面的说明 / 状态（SettingsDesc）。 */
  desc?: ReactNode
  /** 右边的控件。 */
  children?: ReactNode
  /** 开关行：整行是 label。 */
  asLabel?: boolean
  danger?: boolean
  labelId?: string
  rowId?: string
}

export function SettingsRow({ title, desc, children, asLabel = false, danger = false, labelId, rowId }: SettingsRowProps): ReactElement {
  const Tag = asLabel ? 'label' : 'div'
  return (
    <Tag className={`db-settings-row${danger ? ' db-settings-row-danger' : ''}`} data-row={rowId}>
      <span className="db-settings-text">
        <span className="db-settings-label" id={labelId}>{title}</span>
        {desc}
      </span>
      {children === undefined ? null : <span className="db-settings-ctl">{children}</span>}
    </Tag>
  )
}

/** 行里的说明：ok 前面是勾，warn 橙字三角，error 红字三角。 */
export function SettingsDesc({ children, tone, role, id, path = false }: {
  children: ReactNode
  tone?: 'ok' | 'warn' | 'error'
  role?: 'status' | 'alert'
  id?: string
  path?: boolean
}): ReactElement {
  const icon = tone === 'ok' ? 'check' : tone === undefined ? null : 'warning'
  return (
    <span className={`db-settings-desc${path ? ' db-settings-path' : ''}`} data-tone={tone} role={role} id={id}>
      {icon === null ? null : <Icon name={icon} className="db-icon-12" />}
      <span>{children}</span>
    </span>
  )
}
