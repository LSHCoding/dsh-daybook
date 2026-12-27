// 浮层（任务详情页的属性选择、「⋯」菜单、项目导航列上下文菜单，V0.1.1 设计；V0.1.2 spec 4.12）：贴着触发按钮或一个矩形弹出，不是模态对话框，不锁住焦点。
// 打开时焦点进到浮层里（带 data-autofocus 的元素，否则第一个可用控件）；点浮层外面、按 Esc、Tab 离开时关闭。
// 关闭时焦点还在浮层里（选了一项、按了 Esc）就还给触发按钮（没有触发按钮时还给打开前拥有焦点的元素）；点外面关闭时焦点已经去了别处，不抢回来。
// 位置一律用视口 fixed 坐标：外层滚动容器（侧栏、对话框正文）会把绝对定位的浮层裁掉；放不下时翻到锚点的另一侧。
// 滚动时跟着锚点走；锚点整个滚出可见区时关掉，焦点回到锚点但不把它滚回来（spec 4.12「锚在滚动区里的浮层」）。
// 浮层挂在触发按钮后面的同一棵 DOM 里，所以 Tab 走出最后一个控件时自然落到触发按钮后面的下一个控件，⇧Tab 回到触发按钮。

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../appearance.ts'
import { useStrayEscape } from './focus.ts'
import { EDGE, placeVertically, placeWithin, type VerticalPlacement } from './place.ts'

// CodeMirror 的编辑区是 contenteditable，可编辑时没有 tabindex：不算进来，Tab 循环的首尾就都是按钮，键盘绕不回正文。
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

/** 矩形锚点：DOMRect 满足这个形状；周视图的块、格子这类没有独立按钮的锚点用它。 */
export interface PopoverRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PopoverProps {
  open: boolean
  onClose: () => void
  /** 触发按钮：调用方自己处理点击打开，并标上 aria-haspopup、aria-expanded。用 anchorRect 锚定时可以不给。 */
  trigger?: ReactElement
  /**
   * 矩形锚点。给函数时每次定位（打开、窗口缩放、滚动）都重新取，返回 null 表示锚点已经不在了；
   * 这样浮层能跟着滚动区里的锚点走，锚点滚出可见区时关掉。给固定矩形时滚动不会跟随。
   */
  anchorRect?: PopoverRect | (() => PopoverRect | null)
  /** 浮层的读屏名称。 */
  label: string
  role?: 'dialog' | 'menu' | 'alertdialog'
  /** 和锚点右对齐（靠右的按钮用，免得浮层伸出窗口）。 */
  alignEnd?: boolean
  /** 向右侧浮出（侧栏菜单用）；默认在锚点下方。 */
  floating?: 'right' | 'below' | 'above-end'
  /** Esc 先退回上一层（块详情从列表进来时回到列表）：给了就调它，不关浮层；调用方清掉自己的状态后再按 Esc 才关。 */
  onBack?: () => void
  className?: string
  children: ReactNode
}

/** 沿祖先找带滚动的容器，锚点整个落在某个容器的可见区外就算滚出去了。 */
function scrolledOut(rect: PopoverRect, from: Element | null): boolean {
  if (rect.right - rect.left === 0 && rect.bottom - rect.top === 0) return false
  for (let node = from; node !== null && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (!/(auto|scroll)/.test(`${style.overflowY} ${style.overflowX}`)) continue
    const box = node.getBoundingClientRect()
    if (box.width === 0 && box.height === 0) continue
    if (rect.bottom < box.top || rect.top > box.bottom || rect.right < box.left || rect.left > box.right) return true
  }
  const vw = window.innerWidth || 0
  const vh = window.innerHeight || 0
  return vw > 0 && vh > 0 && (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw)
}

export function Popover({
  open, onClose, trigger, anchorRect, label, role = 'dialog', alignEnd = false, floating = 'below', onBack, className, children,
}: PopoverProps): ReactElement {
  const anchor = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  const back = useRef(onBack)
  const rectSource = useRef(anchorRect)
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', left: 0, top: 0 })
  useLayoutEffect(() => {
    close.current = onClose
    back.current = onBack
    rectSource.current = anchorRect
  })

  const triggerElement = (): HTMLElement | null => {
    let first = anchor.current?.firstElementChild
    // 触发元素本身是另一个浮层（行菜单的「⋯」套着「移到项目」再套着日期浮层）时，外层拿到的第一个子元素是内层的锚点 span，
    // 它不能聚焦，焦点就丢到 body；一直往里找到真正的触发按钮。内层的第一个子元素永远是它的触发元素，面板排在后面。
    while (first instanceof HTMLElement && first.classList.contains('db-popover-anchor')) first = first.firstElementChild ?? undefined
    return first instanceof HTMLElement && first !== panel.current ? first : null
  }

  const currentRect = (): PopoverRect | null => {
    const source = rectSource.current
    if (source !== undefined) return typeof source === 'function' ? source() : source
    return (triggerElement() ?? anchor.current)?.getBoundingClientRect() ?? null
  }

  useLayoutEffect(() => {
    if (!open) return undefined
    const place = (scrolled: boolean): void => {
      const panelEl = panel.current
      const rect = currentRect()
      if (panelEl === null) return
      if (rect === null || (scrolled && scrolledOut(rect, triggerElement()?.parentElement ?? anchor.current))) {
        if (scrolled) close.current()
        return
      }
      const panelRect = panelEl.getBoundingClientRect()
      const vw = window.innerWidth || 1200
      const vh = window.innerHeight || 800
      const pw = panelRect.width || 220
      // 内容的自然高度：上一次限制过高度时 getBoundingClientRect 只是被限制后的高度，scrollHeight 才是内容的。
      const ph = Math.max(panelRect.height, panelEl.scrollHeight) || 240
      let left: number
      let vertical: VerticalPlacement
      if (floating === 'right') {
        left = rect.right + 6
        if (left + pw > vw - EDGE) left = rect.left - pw - 6
        vertical = placeWithin(rect.top - 4, ph, vh)
      } else if (floating === 'above-end') {
        // 侧栏底部的连接状态：浮层在按钮上方，右边对齐按钮右边
        left = rect.right - pw
        vertical = placeVertically(rect.top, rect.bottom, ph, vh, 6, 'above')
      } else {
        left = alignEnd ? rect.right - pw : rect.left
        vertical = placeVertically(rect.top, rect.bottom, ph, vh, 6)
      }
      left = Math.max(EDGE, Math.min(left, vw - pw - EDGE))
      let top = Math.max(EDGE, Math.min(vertical.top, vh - (vertical.maxHeight ?? ph) - EDGE))
      // 右下角的提示气泡（.db-toasts，z-index 比浮层高）会盖住贴着窗口底部的浮层，按钮点到的是气泡（旁边就是「撤销」）：
      // 浮层和气泡区在横向上有交集、纵向会压到时，把浮层往上挪到气泡上方。
      const toasts = document.querySelector('.db-toasts')?.getBoundingClientRect()
      if (toasts !== undefined && toasts.height > 0 && left < toasts.right && left + pw > toasts.left) {
        const height = vertical.maxHeight ?? ph
        if (top + height > toasts.top - 6 && top < toasts.bottom) top = Math.max(EDGE, toasts.top - 6 - height)
      }
      const limit = vertical.maxHeight === null ? {} : { maxHeight: `${Math.floor(vertical.maxHeight)}px`, overflowY: 'auto' as const }
      const next: CSSProperties = { position: 'fixed', left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, right: 'auto', ...limit }
      setStyle(current => (current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight ? current : next))
    }
    const onResize = (): void => {
      place(false)
    }
    const onScroll = (event: Event): void => {
      // 浮层自己里面滚动（长列表）不算锚点动了。
      if (event.target instanceof Node && panel.current?.contains(event.target) === true) return
      place(true)
    }
    place(false)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    // 锚点在正在播入场动画的对话框里（上移 8px + 0.985 缩放）时，开着的瞬间量到的是动画第一帧的位置，动画结束再摆一次。
    window.addEventListener('animationend', onResize, true)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('animationend', onResize, true)
    }
    // currentRect 只读 ref，不进依赖。
  }, [open, floating, alignEnd, anchorRect])

  useLayoutEffect(() => {
    if (!open) return undefined
    const element = panel.current
    const previous = document.activeElement
    const target = element?.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? element?.querySelector<HTMLElement>(FOCUSABLE)
    target?.focus()
    return () => {
      const active = document.activeElement
      const lost = active === null || active === document.body || !active.isConnected || (element?.contains(active) ?? false)
      if (!lost) return
      const returnTo = triggerElement() ?? (previous instanceof HTMLElement && previous.isConnected ? previous : null)
      returnTo?.focus({ preventScroll: true })
    }
  }, [open])

  const leave = (): void => {
    if (back.current === undefined) close.current()
    else back.current()
  }
  useStrayEscape(open, leave)

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      // 点在触发按钮或浮层里面不算「点外面」：触发按钮自己的点击负责开关。点在对话框里的浮层外面，浮层关掉，对话框不动。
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
    leave()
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
            style={style}
            className={`db-popover${className === undefined ? '' : ` ${className}`}`}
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

/** 锚在一个矩形上的浮层（周视图快速新建、块详情、「+N」）：没有触发按钮，锚点必填。 */
export function AnchoredPopover(props: Omit<PopoverProps, 'trigger' | 'anchorRect'> & { anchorRect: NonNullable<PopoverProps['anchorRect']> }): ReactElement {
  return <Popover {...props} />
}
