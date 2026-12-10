// 时间块的变更记录（V0.1.2 spec 5.1，原型 DB.ui.blockChanges）：块详情浮层和完整表单（编辑已有的块）共用。
// 每条两行：「原时段 → 新时段」、「修改于 … · 来源」；新的在前。
// 浮层里：标题「变更记录 N」加最多 3 条，多的折成「还有 N 条」，点了展开；表单里（collapsible）：一行「改过 N 次 ›」，点开列出全部。

import { useState, type ReactElement } from 'react'
import type { TimeBlockChange } from '../../../../shared/types.ts'
import { dateTimeLabel, datedRange } from '../../format.ts'
import { useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { useMain, useToday } from '../hooks.ts'

const SHOWN_LIMIT = 3

export interface BlockChangesProps {
  changes: readonly TimeBlockChange[]
  /** 表单里的折叠写法：一行「改过 N 次 ›」，点开才列出。 */
  collapsible?: boolean
}

export function BlockChanges({ changes, collapsible = false }: BlockChangesProps): ReactElement | null {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [open, setOpen] = useState(false)
  if (changes.length === 0) return null
  const list = [...changes].sort((a, b) => b.changedAt - a.changedAt || b.id - a.id)
  const shown = open || collapsible ? list : list.slice(0, SHOWN_LIMIT)
  const changedText = t(list.length === 1 ? 'block.changed1' : 'block.changed', { n: list.length })
  const items = (
    <ul className="db-change-list" aria-label={t('blockDetail.changes')}>
      {shown.map(change => (
        <li key={change.id}>
          <span className="db-change-range">{`${datedRange(change.oldStart, change.oldEnd, tz, today)} → ${datedRange(change.newStart, change.newEnd, tz, today)}`}</span>
          <span className="db-change-meta">
            {t('block.changedAt', { at: dateTimeLabel(change.changedAt, tz, today) })}
            {' · '}
            {t(change.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}
          </span>
        </li>
      ))}
      {list.length > shown.length
        ? (
          <li className="db-change-more">
            <button
              type="button"
              className="db-btn db-btn-quiet db-btn-sm"
              onClick={() => {
                setOpen(true)
              }}
            >
              {t('block.changesMore', { n: list.length - shown.length })}
            </button>
          </li>
        )
        : null}
    </ul>
  )
  if (collapsible) {
    return (
      <div className="db-changes" data-collapsible="">
        <button
          type="button"
          className="db-changes-toggle"
          aria-expanded={open}
          aria-label={open ? changedText : t(list.length === 1 ? 'block.changesShow1' : 'block.changesShow', { n: list.length })}
          onClick={() => {
            setOpen(!open)
          }}
        >
          <Icon name="chevron-right" className="db-icon-12 db-chev" />
          <span>{changedText}</span>
        </button>
        {open ? items : null}
      </div>
    )
  }
  return (
    <div className="db-changes">
      <div className="db-changes-title">
        {t('blockDetail.changes')}
        <span className="db-count">{list.length}</span>
      </div>
      {items}
    </div>
  )
}
