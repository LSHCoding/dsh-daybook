// 引用编号（V0.1.2 spec 4.15「引用」）：复盘和教练结果里的 [1]。四种状态不只靠颜色：
// 原文改过（橙色 + 编号后一个小笔形）、来源已删除（透明底加描边加删除线）、来源无效（红色，编号换成「!」）。
// 读屏名「打开来源：记录 12-07 11:17（原文已改过）」。点开后的预览浮层（.db-cite-preview）由调用方画。

import type { ReactElement } from 'react'
import { useT } from '../i18n.ts'
import { Icon } from './icons.tsx'

export type CiteState = 'modified' | 'deleted' | 'invalid'

export interface CiteProps {
  n: number
  state?: CiteState | undefined
  /** 来源的名字：「记录 12-07 11:17」。 */
  label: string
  /** 预览浮层开着。 */
  expanded?: boolean | undefined
  onClick?: () => void | undefined
}

export function Cite({ n, state, label, expanded = false, onClick }: CiteProps): ReactElement {
  const t = useT()
  const stateText = state === undefined ? '' : t(`ui.cite.${state}`)
  return (
    <button
      type="button"
      className="db-cite"
      data-state={state}
      aria-expanded={expanded}
      aria-label={`${t('ui.cite.open', { label })}${stateText}`}
      onClick={onClick}
    >
      {state === 'invalid' ? '!' : n}
      {state === 'modified' ? <Icon name="pencil" /> : null}
    </button>
  )
}
