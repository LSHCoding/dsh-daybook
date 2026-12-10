// 窗口的位置和大小（design-spec 9.1，需求 A-03 边界）。纯函数，主进程把屏幕信息和偏好里记住的值传进来。
// - 主窗口：记住的位置和任何屏幕可用区域的重叠不足（显示器拔掉、分辨率变了）时，回到主屏幕居中；
// - 快速记录小窗：宽 480，高度由界面按内容（3 到 10 行，选择器打开时更高）请求，主进程只挡明显不合理的值、不让它伸出屏幕；
//   位置可拖动并记住，记住的位置不在任何屏幕上时放到鼠标所在屏幕的上方居中。
// 思路参照 dsh-promptx 的 src/app/main/placement.ts（同一维护者，MIT）。

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Size {
  width: number
  height: number
}

export const MAIN_MIN_SIZE: Readonly<Size> = { width: 960, height: 600 }
export const MAIN_DEFAULT_SIZE: Readonly<Size> = { width: 1200, height: 800 }

export const CAPTURE_WIDTH = 480
/**
 * 小窗高度的范围（像素）。3 到 10 行由界面按自己的行高算（渲染进程知道字体和边距），这里只是兜底：
 * 太小放不下标题和底栏，太大说明请求写坏了。initial 是界面第一次报高度之前用的高度（约 3 行，spec 3.3 的 135）。
 */
export const CAPTURE_HEIGHT = { min: 120, max: 600, initial: 135 } as const

/** 记住的主窗口与某个屏幕可用区域的重叠面积至少占窗口面积的这么多，才算「还在屏幕上」。 */
const MAIN_VISIBLE_FRACTION = 0.3
/** 小窗小，要求更高：至少一半在屏幕上，才用记住的位置。 */
const CAPTURE_VISIBLE_FRACTION = 0.5

export function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width > 0 && height > 0 ? width * height : 0
}

function bestArea(rect: Rect, workAreas: readonly Rect[]): { area: Rect; overlap: number } | null {
  let best: { area: Rect; overlap: number } | null = null
  for (const area of workAreas) {
    const overlap = overlapArea(rect, area)
    if (best === null || overlap > best.overlap) best = { area, overlap }
  }
  return best
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** 在 area 里居中放一个 size 大小的窗口（窗口比区域大时贴住左上角）。 */
export function centerIn(size: Size, area: Rect): Rect {
  return {
    x: Math.round(area.x + Math.max(0, (area.width - size.width) / 2)),
    y: Math.round(area.y + Math.max(0, (area.height - size.height) / 2)),
    width: Math.round(size.width),
    height: Math.round(size.height),
  }
}

/** 窗口大小收进区域里，但不小于最小尺寸；屏幕本身比最小尺寸还小时只能铺满屏幕。 */
export function fitSize(size: Size, area: Rect, min: Size): Size {
  const maxWidth = Math.max(1, Math.floor(area.width))
  const maxHeight = Math.max(1, Math.floor(area.height))
  return {
    width: clamp(Math.round(size.width), Math.min(min.width, maxWidth), maxWidth),
    height: clamp(Math.round(size.height), Math.min(min.height, maxHeight), maxHeight),
  }
}

/** 主窗口显示前的位置和大小（9.1、A-03 边界）。 */
export function mainWindowBounds(saved: Rect | null, workAreas: readonly Rect[], primary: Rect): Rect {
  if (saved !== null) {
    const best = bestArea(saved, workAreas)
    if (best !== null && best.overlap >= MAIN_VISIBLE_FRACTION * saved.width * saved.height) return { ...saved }
  }
  return centerIn(fitSize(saved ?? MAIN_DEFAULT_SIZE, primary, MAIN_MIN_SIZE), primary)
}

/** 界面请求的小窗高度收进合理范围，且不超过屏幕可用高度。不是有限数时用初始高度。 */
export function clampCaptureHeight(height: number, workArea: Rect): number {
  if (!Number.isFinite(height)) return CAPTURE_HEIGHT.initial
  const max = Math.max(1, Math.min(CAPTURE_HEIGHT.max, Math.floor(workArea.height)))
  return clamp(Math.round(height), Math.min(CAPTURE_HEIGHT.min, max), max)
}

/** 把整个矩形挪进区域里（只挪位置，不改大小；比区域大时贴住左上角）。 */
function moveInside(rect: Rect, area: Rect): Rect {
  return {
    ...rect,
    x: Math.round(clamp(rect.x, area.x, Math.max(area.x, area.x + area.width - rect.width))),
    y: Math.round(clamp(rect.y, area.y, Math.max(area.y, area.y + area.height - rect.height))),
  }
}

/** 小窗从隐藏变为显示时的位置：记住的位置还在屏幕上就用（挪进那块屏幕），否则放到鼠标所在屏幕的上方四分之一处、水平居中。 */
export function captureBounds(saved: { x: number; y: number } | null, height: number, workAreas: readonly Rect[], cursorArea: Rect): Rect {
  if (saved !== null) {
    const rect: Rect = { x: saved.x, y: saved.y, width: CAPTURE_WIDTH, height }
    const best = bestArea(rect, workAreas)
    if (best !== null && best.overlap >= CAPTURE_VISIBLE_FRACTION * rect.width * rect.height) return moveInside(rect, best.area)
  }
  return moveInside({
    x: cursorArea.x + Math.round((cursorArea.width - CAPTURE_WIDTH) / 2),
    y: cursorArea.y + Math.round(cursorArea.height / 4),
    width: CAPTURE_WIDTH,
    height,
  }, cursorArea)
}

/** 按界面请求调整小窗高度：上边不动，往下伸；下边伸出屏幕时整体往上挪。 */
export function resizeCaptureBounds(current: Rect, height: number, workArea: Rect): Rect {
  const next = clampCaptureHeight(height, workArea)
  const bottom = workArea.y + workArea.height
  const y = current.y + next > bottom ? Math.max(workArea.y, bottom - next) : current.y
  return { x: current.x, y, width: current.width, height: next }
}

export function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}
