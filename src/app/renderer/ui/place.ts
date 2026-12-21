// 浮层和菜单的竖直定位（Popover、ContextMenu 共用）：按锚点上下两侧的可用空间选一侧，
// 哪一侧都放不下时取空间大的一侧并限制高度，由浮层自己滚动。只夹坐标不限高度的话，长列表（几十个项目的筛选菜单）
// 会被夹到窗口顶端、盖住触发按钮，底下的几项在窗口外，鼠标够不到。

/** 浮层离锚点的间距由调用方给（右键菜单贴着光标，间距为 0）；离窗口边缘至少留这么多。 */
export const EDGE = 8

export interface VerticalPlacement {
  top: number
  /** 放不下时的最大高度（浮层要同时设 overflow-y: auto）；放得下时为 null。 */
  maxHeight: number | null
}

/**
 * anchorTop、anchorBottom 是锚点在视口里的上下边，height 是浮层内容的自然高度，viewport 是视口高度。
 * prefer 是首选的一侧（默认在锚点下方，侧栏底部的连接状态在上方）。
 */
export function placeVertically(
  anchorTop: number,
  anchorBottom: number,
  height: number,
  viewport: number,
  gap: number,
  prefer: 'below' | 'above' = 'below',
): VerticalPlacement {
  const below = viewport - EDGE - (anchorBottom + gap)
  const above = anchorTop - gap - EDGE
  const atBelow = (limited: boolean, h: number): VerticalPlacement => ({ top: anchorBottom + gap, maxHeight: limited ? h : null })
  const atAbove = (limited: boolean, h: number): VerticalPlacement => ({ top: anchorTop - gap - h, maxHeight: limited ? h : null })
  const order = prefer === 'below' ? ['below', 'above'] as const : ['above', 'below'] as const
  for (const side of order) {
    if (height <= (side === 'below' ? below : above)) return side === 'below' ? atBelow(false, height) : atAbove(false, height)
  }
  // 两侧都放不下：取空间大的一侧，高度限制在这一侧的空间里。
  const useBelow = below >= above
  const room = Math.max(0, useBelow ? below : above)
  return useBelow ? atBelow(true, room) : atAbove(true, room)
}

/** 不翻转的定位（向右浮出的侧栏菜单）：top 夹进视口，浮层比视口还高时限制高度。 */
export function placeWithin(top: number, height: number, viewport: number): VerticalPlacement {
  const room = viewport - 2 * EDGE
  if (height > room) return { top: EDGE, maxHeight: room }
  return { top: Math.max(EDGE, Math.min(top, viewport - height - EDGE)), maxHeight: null }
}
