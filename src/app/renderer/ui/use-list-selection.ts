// 列表多选（V0.1.2 inbox 组 N2）：单击只选这一条并设锚点，⌘ 点击和勾选框累加或取消，⇧ 点击从锚点连选；
// 键盘：空格累加 / 取消、⇧↑↓ 扩选、⌘A 全选、Esc 清掉。选区只在界面里，不入库。
// 收件箱的行用它；待确认的卡片以后可以换过来（现在用自己的 Set）。
// ids 是当前列表的顺序，选中项里已经不在列表里的（处理掉了）自动丢掉。

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'

export interface ListSelection<K extends string> {
  /** 按列表顺序排好的选中项。 */
  selected: K[]
  isSelected: (id: K) => boolean
  clear: () => void
  /** 单击：只选这一条，设锚点。 */
  only: (id: K) => void
  /** ⌘ 点击、勾选框、空格：这一条选中就取消，没选中就加进去；设锚点。 */
  toggle: (id: K) => void
  /** ⇧ 点击：锚点到这一条连选；add 为 true（⇧ 点击勾选框）时加进现有选区。 */
  range: (id: K, add: boolean) => void
  /** 全选 / 全不选。 */
  setAll: (checked: boolean) => void
  /** 直接摆回一个选区（双击进编辑后还原）。 */
  restore: (ids: K[], anchor?: K | null) => void
  /**
   * 行上的按键：空格、⇧↑↓、⌘A、Esc。处理了返回 true（已 preventDefault）。
   * focusRow：⇧↑↓ 扩选后把焦点交给相邻的行。
   */
  onKeyDown: (event: KeyboardEvent, id: K, focusRow: (id: K) => void) => boolean
}

export function useListSelection<K extends string>(order: readonly K[], platform: string): ListSelection<K> {
  const [chosen, setChosen] = useState<ReadonlySet<K>>(() => new Set())
  const anchor = useRef<K | null>(null)
  const selected = useMemo(() => order.filter(id => chosen.has(id)), [order, chosen])
  const orderRef = useRef(order)
  useLayoutEffect(() => {
    orderRef.current = order
  })

  const only = useCallback((id: K) => {
    anchor.current = id
    setChosen(new Set([id]))
  }, [])
  const toggle = useCallback((id: K) => {
    anchor.current = id
    setChosen((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const range = useCallback((id: K, add: boolean) => {
    const ids = orderRef.current
    const from = anchor.current === null ? -1 : ids.indexOf(anchor.current)
    const to = ids.indexOf(id)
    if (from === -1 || to === -1) {
      if (add) toggle(id)
      else only(id)
      return
    }
    const part = ids.slice(Math.min(from, to), Math.max(from, to) + 1)
    setChosen(prev => new Set(add ? [...prev, ...part] : part))
  }, [only, toggle])
  const clear = useCallback(() => {
    setChosen(new Set())
  }, [])
  const setAll = useCallback((checked: boolean) => {
    setChosen(new Set(checked ? orderRef.current : []))
  }, [])
  const restore = useCallback((ids: K[], at: K | null = anchor.current) => {
    anchor.current = at
    setChosen(new Set(ids))
  }, [])

  const onKeyDown = (event: KeyboardEvent, id: K, focusRow: (id: K) => void): boolean => {
    const mod = platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (event.key === ' ' && !event.shiftKey && !event.altKey && !mod) {
      event.preventDefault()
      toggle(id)
      return true
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.shiftKey && !event.altKey && !mod) {
      const index = order.indexOf(id)
      const next = order[event.key === 'ArrowDown' ? index + 1 : index - 1]
      event.preventDefault()
      if (next === undefined) return true
      // 没有锚点时从当前行开始扩。
      if (anchor.current === null) anchor.current = id
      range(next, false)
      focusRow(next)
      return true
    }
    if (event.key.toLowerCase() === 'a' && mod && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      setAll(true)
      return true
    }
    if (event.key === 'Escape' && chosen.size > 0) {
      event.preventDefault()
      event.stopPropagation()
      clear()
      return true
    }
    return false
  }

  return { selected, isSelected: id => chosen.has(id), clear, only, toggle, range, setAll, restore, onKeyDown }
}
