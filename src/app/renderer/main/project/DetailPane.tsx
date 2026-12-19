// 项目页的详情栏（V0.1.5，滴答清单式）：宽窗口下点任务或笔记，在项目内容和时间线之间多出一栏（侧栏 | 项目内容 | 详情 | 时间线）。
// 再点别的就换过去；栏左边缘可拖动调宽（360–640，默认 440，记在本机）；焦点在栏里、没有弹层时 Esc 关闭。
// 任务的内容和 Sheet 是同一份（pages/TaskPage.tsx 的 TaskPane），笔记见 NoteDetail.tsx。

import { useRef, type CSSProperties, type ReactElement } from 'react'
import { isComposingKey } from '../../appearance.ts'
import { useT } from '../../i18n.ts'
import { useResizableWidth } from '../../ui/use-resizable-width.ts'
import type { ProjectPane } from '../controller.ts'
import { TaskPane } from '../pages/TaskPage.tsx'
import { NotePane } from './NoteDetail.tsx'

const PANE_MIN = 360
const PANE_MAX = 640
const PANE_DEFAULT = 440

export function DetailPane({ pane, corner, onClose }: {
  pane: ProjectPane
  /** 时间线收着时这一栏贴着窗口右上角：Windows / Linux 的窗口按钮让位加在栏头上。 */
  corner: boolean
  onClose: () => void
}): ReactElement {
  const t = useT()
  const aside = useRef<HTMLElement>(null)
  const resize = useResizableWidth({ storageKey: 'daybook.detailWidth', defaultWidth: PANE_DEFAULT, min: PANE_MIN, max: PANE_MAX, direction: -1, measureRef: aside })
  return (
    <aside
      ref={aside}
      className="db-detail-pane"
      data-corner={corner ? '' : undefined}
      style={resize.width === null ? undefined : { '--db-detail-width': `${resize.width}px` } as CSSProperties}
      aria-label={pane.kind === 'task' ? t('task.details') : t('note.details')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
        // 弹层（日期、项目、预计用时、⋯ 菜单）开着时 Esc 先关弹层，这一下不关栏。
        if (document.querySelector('.db-popover:not(.db-finder), [role="menu"]') !== null) return
        event.preventDefault()
        onClose()
      }}
    >
      {/* 和时间线的把手同一个样式：压在栏头（db-drag）上，CSS 里设了 no-drag，否则拖动带会吃掉指针事件 */}
      <div
        className="db-timeline-split"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('pane.resize')}
        aria-valuenow={resize.value}
        aria-valuemin={PANE_MIN}
        aria-valuemax={PANE_MAX}
        {...resize.handleProps}
      />
      {pane.kind === 'task'
        ? <TaskPane key={pane.id} id={pane.id} onClose={onClose} />
        : <NotePane key={pane.id} pane={pane} onClose={onClose} />}
    </aside>
  )
}
