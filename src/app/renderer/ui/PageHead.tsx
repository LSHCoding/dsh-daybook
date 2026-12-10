// 页头行（V0.1.2 spec 4.11）：高 52、拖动区，和侧栏顶行的红绿灯对齐。工具页（日历、专注、待确认、收件箱、规划、设置）左边是页名加补充；
// 文档页（项目、今天、7 天、无项目、复盘）左边是面包屑或「‹ 返回」，页名在正文里用大标题。右侧动作 .db-pagehead-actions。
// column：列页面（true）或阅读页（'doc'）：页头和正文共用一根居中的栏，页面根元素的正文容器用同一个类。
// touchesCorner：页头贴着窗口右上角时（Windows / Linux 的 titleBarOverlay）右边让出系统按钮的宽度，默认 true；页头右边还有别的东西（抽屉）挡着时给 false。
// back：从一处跳到别的页面后，新页面页头最左出现「‹ 返回」，悬停写回到哪里；返回栈由 controller 管，这里只画按钮。

import type { ReactElement, ReactNode, Ref } from 'react'
import { useT } from '../i18n.ts'
import { Icon } from './icons.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface PageHeadBack {
  /** 回到哪里：「整理 12 位用户的访谈纪要」「日历」。 */
  to: string
  onBack: () => void
  /** 快捷键键帽，已经按平台写好（⌘⌥← / Ctrl+Alt+←）。 */
  keys?: string | undefined
}

export interface PageHeadProps {
  /** 工具页的页名（h1，20 / 600）。 */
  title?: string | undefined
  /** 页名后面 13 的补充，次要色。 */
  sub?: string | undefined
  /** 文档页左边的面包屑；给了就不画 title 和 sub。有 back 时 back 取代面包屑。 */
  crumb?: ReactNode | undefined
  back?: PageHeadBack | undefined
  /** 页名后面的其他内容（计数、小标）。 */
  after?: ReactNode | undefined
  /** 右侧动作；分组之间放 <HeadSeparator />。 */
  actions?: ReactNode | undefined
  column?: boolean | 'doc' | undefined
  touchesCorner?: boolean | undefined
  /** 给了页名 h1 就带 tabindex=-1，程序在列表清空、页面出错重试后把焦点交给它（不画焦点环）。 */
  titleRef?: Ref<HTMLHeadingElement> | undefined
  className?: string | undefined
  /** 给了就把页名和补充包进一个这个类的容器（周、月视图的 `db-week-title`，页名和补充按基线对齐）。 */
  titleGroup?: string | undefined
}

/** 右侧动作分组之间的竖线。 */
export function HeadSeparator(): ReactElement {
  return <span className="db-pagehead-sep" aria-hidden="true" />
}

function BackButton({ back }: { back: PageHeadBack }): ReactElement {
  const t = useT()
  return (
    <Tooltip text={t('ui.backTo', { to: back.to })} keys={back.keys}>
      <button type="button" className="db-btn db-btn-quiet db-back" onClick={back.onBack}>
        <Icon name="left" className="db-icon-12" />
        {t('ui.back')}
      </button>
    </Tooltip>
  )
}

export function PageHead({
  title, sub, crumb, back, after, actions, column = false, touchesCorner = true, titleRef, className, titleGroup,
}: PageHeadProps): ReactElement {
  const classes = [
    'db-pagehead', 'db-drag',
    column === false ? '' : 'db-col',
    column === 'doc' ? 'db-col-doc' : '',
    touchesCorner ? 'db-overlay-inset' : '',
    className ?? '',
  ].filter(Boolean).join(' ')
  const heading = (
    <>
      {title === undefined ? null : <h1 className="db-pagehead-title" ref={titleRef} tabIndex={titleRef === undefined ? undefined : -1}>{title}</h1>}
      {sub === undefined ? null : <span className="db-pagehead-sub">{sub}</span>}
    </>
  )
  return (
    <header className={classes}>
      {crumb === undefined
        ? (
          <>
            {back === undefined ? null : <BackButton back={back} />}
            {titleGroup === undefined ? heading : <div className={titleGroup}>{heading}</div>}
            {after}
          </>
        )
        : <span className="db-pagehead-crumb">{back === undefined ? crumb : <BackButton back={back} />}</span>}
      {actions === undefined ? null : <div className="db-pagehead-actions">{actions}</div>}
    </header>
  )
}
