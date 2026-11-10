// 复盘、规划的版本切换（需求 V-04「旧版本保留，可切换查看」、P-02 修改要求再生成的新版本）：下拉框列出各版本，新的在前；
// 选最新的一版记为 null（跟着最新的走，重新生成完成时自动换到新的一版）。
// 换版本期间页面留着正在显示的这一版（hooks.ts 的 useRetainedQuery），下拉框一直是同一个元素，键盘焦点不丢：
// Windows、Linux 上收起的下拉框按方向键就换值，每按一下都换一次版本，页面要是整个换成「正在加载…」，每按一下焦点就丢到 body 上。

import type { ReactElement } from 'react'
import type { Id } from '../../../../shared/types.ts'
import { dateTimeLabel } from '../../format.ts'
import { useT } from '../../i18n.ts'
import { useMain, useToday } from '../hooks.ts'

export interface VersionItem {
  id: Id
  versionNo: number
  generatedAt: number
}

export interface VersionSelectProps {
  versions: readonly VersionItem[]
  /** 正在显示的这一版。 */
  shown: Id
  /** 用户选的版本：null 是最新的一版。 */
  requested: Id | null
  /** 正在读（选的那一版还没显示出来时，页面先留着正在显示的这一版）。 */
  loading: boolean
  onSelect: (id: Id | null) => void
}

export function VersionSelect({ versions, shown, requested, loading, onSelect }: VersionSelectProps): ReactElement {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const latest = versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const wanted = requested ?? versions.find(item => item.versionNo === latest)?.id ?? shown
  // 在读选的那一版时下拉框显示它；读到了、或者没读到（页面另外说明原因）时显示正在显示的这一版，和下面的内容一致。
  const switching = loading && wanted !== shown
  return (
    <>
      <label className="db-field-inline db-review-version">
        <span className="db-field-label">{t('review.version')}</span>
        <select
          className="db-select db-select-inline"
          value={switching ? wanted : shown}
          onChange={(event) => {
            const next = versions.find(item => item.id === event.target.value)
            onSelect(next === undefined || next.versionNo === latest ? null : next.id)
          }}
        >
          {[...versions].sort((a, b) => b.versionNo - a.versionNo).map(item => (
            <option key={item.id} value={item.id}>
              {t('review.versionOption', { no: item.versionNo, total: latest, time: dateTimeLabel(item.generatedAt, tz, today) })}
            </option>
          ))}
        </select>
      </label>
      {/* 放在 label 外面：放在里面会算进下拉框的名字。 */}
      {switching ? <span className="db-muted" data-testid="version-loading">{t('common.loading')}</span> : null}
    </>
  )
}
