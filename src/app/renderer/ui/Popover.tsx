// 浮层（任务详情页的属性选择、「⋯」菜单、项目导航列上下文菜单，V0.1.1 设计）：贴着触发按钮弹出，不是模态对话框，不锁住焦点。
// 打开时焦点进到浮层里（带 data-autofocus 的元素，否则第一个可用控件）；点浮层外面、按 Esc、Tab 离开时关闭。
// 关闭时焦点还在浮层里（选了一项、按了 Esc）就还给触发按钮；点外面关闭时焦点已经去了别处，不抢回来。
// floating：容器带 overflow-y: auto（例如项目侧栏）时会把绝对定位的浮层横向裁切；开启后改用视口 fixed 坐标定位，既保留在同一棵 DOM 树内，又不会被外层滚动容器裁掉。

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../appearance.ts'

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface PopoverProps {
  open: boolean
  onClose: () => void
  /** 触发按钮：调用方自己处理点击打开，并标上 aria-haspopup、aria-expanded。 */
  trigger: ReactElement
  /** 浮层的读屏名称。 */
  label: string
  role?: 'dialog' | 'menu'
  /** 和触发按钮右对齐（靠右的按钮用，免得浮层伸出窗口）。 */
  alignEnd?: boolean
  /** 脱离外层滚动容器裁切的视口定位方向：right 向右侧浮出（侧栏菜单用），below 向下浮出。 */
  floating?: 'right' | 'below'
  className?: string
  children: ReactNode
}

export function Popover({
  open, onClose, trigger, label, role = 'dialog', alignEnd = false, floating, className, children,
}: PopoverProps): ReactElement {
  const anchor = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  const [floatingStyle, setFloatingStyle] = useState<CSSProperties | undefined>(undefined)
  useLayoutEffect(() => {
    close.current = onClose
  })

  const triggerElement = (): HTMLElement | null => {
    const first = anchor.current?.firstElementChild
    return first instanceof HTMLElement ? first : null
  }

  useLayoutEffect(() => {
    if (!open || floating === undefined) {
      setFloatingStyle(undefined)
      return undefined
    }
    const place = (): void => {
      const anchorEl = anchor.current
      const panelEl = panel.current
      if (anchorEl === null || panelEl === null) return
      const rect = anchorEl.getBoundingClientRect()
      const panelRect = panelEl.getBoundingClientRect()
      const vw = window.innerWidth || 1200
      const vh = window.innerHeight || 800
      const pw = panelRect.width || 220
      const ph = panelRect.height || 240
      const left = floating === 'right'
        ? Math.max(8, Math.min(rect.right + 6, vw - pw - 8))
        : alignEnd
          ? Math.max(8, Math.min(rect.right - pw, vw - pw - 8))
          : Math.max(8, Math.min(rect.left, vw - pw - 8))
      const top = floating === 'right'
        ? Math.max(8, Math.min(rect.top - 4, vh - ph - 8))
        : Math.max(8, Math.min(rect.bottom + 6, vh - ph - 8))
      setFloatingStyle({ position: 'fixed', left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, right: 'auto' })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, floating, alignEnd])

  useLayoutEffect(() => {
    if (!open) return undefined
    const element = panel.current
    const target = element?.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? element?.querySelector<HTMLElement>(FOCUSABLE)
    target?.focus()
    return () => {
      const active = document.activeElement
      const lost = active === null || active === document.body || !active.isConnected || (element?.contains(active) ?? false)
      if (lost) triggerElement()?.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && anchor.current?.contains(target) === true) return
      close.current()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>): void => {
    if (!open || event.key !== 'Escape' || isComposingKey(event.nativeEvent)) return
    // 只关浮层：不让 Esc 冒泡出去关掉外层的对话框或隐藏窗口。
    event.preventDefault()
    event.stopPropagation()
    close.current()
  }

  const onBlur = (event: FocusEvent<HTMLSpanElement>): void => {
    if (!open) return
    const next = event.relatedTarget
    // 焦点还在触发按钮或浮层里（在浮层里点来点去）时不关；Tab 出去、焦点去了页面别处时关。
    if (next instanceof Node && anchor.current?.contains(next) === true) return
    if (next === null) return
    close.current()
  }

  return (
    <span className="db-popover-anchor" ref={anchor} onKeyDown={onKeyDown} onBlur={onBlur}>
      {trigger}
      {open
        ? (
          <div
            ref={panel}
            style={floatingStyle}
            className={`db-popover${alignEnd && floating === undefined ? ' db-popover-end' : ''}${className === undefined ? '' : ` ${className}`}`}
            role={role}
            aria-label={label}
          >
            {children}
          </div>
        )
        : null}
    </span>
  )
}
