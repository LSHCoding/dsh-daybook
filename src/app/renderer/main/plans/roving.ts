// 规划页里「一组一个 Tab 停点」的做法（V0.1.2 spec 4.17）：日期头、可用时间、任务复选、草案行各是一组，
// 组内用 ←→↑↓ Home End 移动。元素带 data-roving="组名"，tabIndex 在 React 里恒为 -1，停点用 DOM 属性记：
// 重渲染不会把它覆盖回去，行被删了以后退回第一个。只响应焦点就在元素本身上的按键，里面的输入框、按钮照常处理自己的。

import { useEffect, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'

const SELECTOR = '[data-roving]'

function groupOf(root: HTMLElement, name: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(SELECTOR)].filter(element => element.dataset.roving === name && !element.hasAttribute('disabled'))
}

export function useRoving(root: RefObject<HTMLElement | null>): {
  onFocus: (event: FocusEvent<HTMLElement>) => void
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
} {
  // 每次渲染后检查：每组至少有一个停点。
  useEffect(() => {
    const container = root.current
    if (container === null) return
    const names = new Set([...container.querySelectorAll<HTMLElement>(SELECTOR)].map(element => element.dataset.roving ?? ''))
    for (const name of names) {
      const items = groupOf(container, name)
      const [first] = items
      if (first !== undefined && !items.some(item => item.tabIndex === 0)) first.tabIndex = 0
    }
  })
  return {
    onFocus: (event) => {
      const target = event.target
      const container = root.current
      if (!(target instanceof HTMLElement) || container === null || !target.matches(SELECTOR)) return
      for (const item of groupOf(container, target.dataset.roving ?? '')) item.tabIndex = -1
      target.tabIndex = 0
    },
    onKeyDown: (event) => {
      const target = event.target
      const container = root.current
      if (!(target instanceof HTMLElement) || container === null || !target.matches(SELECTOR) || event.defaultPrevented) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const items = groupOf(container, target.dataset.roving ?? '')
      const at = items.indexOf(target)
      if (at === -1) return
      let next: number
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = Math.min(items.length - 1, at + 1)
      else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = Math.max(0, at - 1)
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = items.length - 1
      else return
      event.preventDefault()
      items[next]?.focus()
    },
  }
}
