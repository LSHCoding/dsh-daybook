// 加载中的骨架块（V0.1.2 spec 4.14）：下沉底加 1.4s 横向光带；ai 是 AI 浅底的骨架（生成中的复盘、规划草案）。

import type { CSSProperties, ReactElement } from 'react'

export interface SkeletonProps {
  width?: number | string | undefined
  height?: number | string | undefined
  ai?: boolean | undefined
  style?: CSSProperties | undefined
}

export function Skeleton({ width = '100%', height = 12, ai = false, style }: SkeletonProps): ReactElement {
  return <div className={`db-skeleton${ai ? ' db-skeleton-ai' : ''}`} style={{ width, height, ...style }} aria-hidden="true" />
}

const ROW_WIDTHS = [92, 78, 86, 64, 72]

/** 列表加载占位：n 行，每行一块（行高 34）。 */
export function SkeletonRows({ rows = 4 }: { rows?: number }): ReactElement {
  return (
    <div style={{ display: 'grid', gap: 8, padding: 8 }}>
      {Array.from({ length: rows }, (_, index) => <Skeleton key={index} width={`${ROW_WIDTHS[index % ROW_WIDTHS.length]}%`} height={34} />)}
    </div>
  )
}
