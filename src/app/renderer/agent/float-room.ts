// 浮出来的那一段（⌘J）放在哪：左边导航的右沿到右边一栏的左沿之间居中，放不下就收窄。
// 导航能收起、右栏能开关能浮在内容上、窗口能变宽变窄，写死的宽度总有对不上的时候，所以直接量。
// 量出来的左右边距写在 html 上（--db-ag-room-left / right）；开着对话框时不写，照旧在窗口正中。
// 它盖住页面底部多高也写在 html 上（--db-tk-over）：日历和列表在最下面垫出同样高度，滚到底也看得全（styles/pages/talk-grid.css）。

import { useEffect, useSyncExternalStore } from 'react'
import { agentStore, useAgent } from './client.ts'

const RIGHT = '.db-todo'
/** 比这还窄就不让右栏了，盖在它上面。 */
const LEAST = 340
/** 浮窗挡住的高度变了：时间格重算哪些虚线块看不见。 */
export const ROOM_EVENT = 'daybook:float-room'

/** 浮窗挡住窗口底部多高；没浮着是 0。 */
let over = 0
function setOver(next: number): void {
  if (next === over) return
  over = next
  const root = document.documentElement
  if (next === 0) {
    delete root.dataset.tkOver
    root.style.removeProperty('--db-tk-over')
  } else {
    root.dataset.tkOver = ''
    root.style.setProperty('--db-tk-over', `${next}px`)
  }
  window.dispatchEvent(new Event(ROOM_EVENT))
  if (next === 0) return
  // 月视图平时不滚，被挡住时才能滚：把这一段落在的那一周露出来，没有就露出今天
  requestAnimationFrame(() => {
    const mine = document.querySelector(`.db-month [data-ghost^="talk:${agentStore.getState().openId ?? '-'}:"]`)?.closest('.db-month-row')
    const row = mine ?? document.querySelector('.db-month-cell.db-today')
    row?.scrollIntoView({ block: 'nearest' })
  })
}

function measure(): void {
  const root = document.documentElement
  const float = document.querySelector('.db-tk-float')
  setOver(float === null ? 0 : Math.max(0, Math.round(root.clientHeight - float.getBoundingClientRect().top) + 8))
  const page = document.querySelector('.db-main')?.getBoundingClientRect()
  if (page === undefined || page.width === 0 || document.querySelector('[aria-modal="true"]') !== null) {
    delete root.dataset.agRoom
    return
  }
  let { right } = page
  for (const pane of document.querySelectorAll<HTMLElement>(RIGHT)) {
    const box = pane.getBoundingClientRect()
    if (box.width > 0 && box.left < right && box.right >= page.right - 2) right = box.left
  }
  if (right - page.left < LEAST) right = page.right
  root.style.setProperty('--db-ag-room-left', `${Math.round(page.left)}px`)
  root.style.setProperty('--db-ag-room-right', `${Math.round(root.clientWidth - right)}px`)
  root.dataset.agRoom = ''
}

/** 窗口矮：浮窗里的预览每条压成一行，日期并进时段前面，高度让给日历。没有 matchMedia 的环境（测试）当高窗口。 */
const SHORT = '(max-height: 759px)'
const shortQuery = (): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia(SHORT) : null)
function onShort(notify: () => void): () => void {
  const query = shortQuery()
  query?.addEventListener('change', notify)
  return () => {
    query?.removeEventListener('change', notify)
  }
}
export const useShortWindow = (): boolean => useSyncExternalStore(onShort, () => shortQuery()?.matches === true)

/** 只在浮着的时候量。 */
export function useFloatRoom(): void {
  const shown = useAgent(state => state.floatOpen)
  useEffect(() => {
    if (!shown) return undefined
    let frame = 0
    const soon = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    measure()
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon)
    for (const element of [document.querySelector('.db-main'), document.querySelector('.db-tk-float'), document.documentElement]) {
      if (element !== null) sizes?.observe(element)
    }
    // 右栏开关、换页、开对话框都是换节点。量完只改 html 上的变量，不会再触发自己
    const nodes = new MutationObserver(soon)
    nodes.observe(document.body, { childList: true, subtree: true })
    // 右栏是滑进来的，滑完再量一次
    document.addEventListener('animationend', soon)
    return () => {
      cancelAnimationFrame(frame)
      sizes?.disconnect()
      nodes.disconnect()
      document.removeEventListener('animationend', soon)
      setOver(0)
    }
  }, [shown])
}
