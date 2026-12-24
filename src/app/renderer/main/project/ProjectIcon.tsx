// 项目页、列表页用的几个小图标（原型 ICONS 里 ui/icons.tsx 还没有的）：记一条、对话、复盘、日常、时间线、向右箭头。
// 16 视框、1.5 线宽、圆头，和 ui/icons.tsx 的 Icon 同一个外形（class db-icon）。

import type { ReactElement } from 'react'

const S1 = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

const PATHS = {
  note: <><path d="M8.2 2.6H4.1a1.6 1.6 0 0 0-1.6 1.6v7.7a1.6 1.6 0 0 0 1.6 1.6h7.7a1.6 1.6 0 0 0 1.6-1.6V7.8" {...S1} /><path d="M11.7 2.1l2.2 2.2-5.4 5.4-2.8.6.6-2.8z" {...S1} /></>,
  chat: <path d="M4.5 2.75h7a2 2 0 0 1 2 2v4.1a2 2 0 0 1-2 2H7.3l-2.8 2.4v-2.4a2 2 0 0 1-2-2v-4.1a2 2 0 0 1 2-2z" {...S1} />,
  review: <><path d="M2.9 8a5.1 5.1 0 1 0 1.5-3.6" {...S1} /><path d="M2.6 2.6v2.4H5M8 5.4V8l1.8 1.1" {...S1} /></>,
  routine: <path d="M3 5.9h7.6v4a3.1 3.1 0 0 1-3.1 3.1H6.1A3.1 3.1 0 0 1 3 9.9zM10.6 7.2h1.1a1.75 1.75 0 0 1 0 3.5h-1.1M5.4 2.4v1.3M8.2 2.4v1.3" {...S1} />,
  timeline: <><path d="M4.6 2.5v11" {...S1} /><circle cx="4.6" cy="4.6" r="1.4" {...S1} fill="var(--db-bg)" /><circle cx="4.6" cy="11.2" r="1.4" {...S1} fill="var(--db-bg)" /><path d="M8.4 4.6h5M8.4 11.2h5M8.4 7.9h3.2" {...S1} /></>,
  'arrow-right': <path d="M3 8h10M9.2 4.2 13 8l-3.8 3.8" {...S1} />,
} as const

export type ProjectIconName = keyof typeof PATHS

export function ProjectIcon({ name, className }: { name: ProjectIconName; className?: string }): ReactElement {
  return (
    <svg className={`db-icon${className === undefined ? '' : ` ${className}`}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  )
}
