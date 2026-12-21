import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'

export interface ResizableWidthOptions {
  storageKey: string
  defaultWidth: number
  min: number
  max: number
  step?: number
  /** 向右拖是变宽（1，分隔条在栏右侧）还是变窄（-1，把手在栏左边缘）。 */
  direction: 1 | -1
  /** 被调整的那一栏，用来量实测宽度。 */
  measureRef: RefObject<HTMLElement | null>
}

/** 读存储的宽度；读不到、不是数、超出范围都当没有（回到默认值）。 */
function load(key: string, min: number, max: number): number | null {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return null
    const value = Number(raw)
    return Number.isFinite(value) && value >= min && value <= max ? Math.round(value) : null
  } catch {
    return null
  }
}

function save(key: string, value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, String(value))
  } catch {
    // 存储不可用时本次拖动照常生效，只是不记住
  }
}

/**
 * 可拖动调宽的分隔条 / 把手：左键拖动、方向键 ±step、双击恢复默认。
 * width 为 null 表示没拖过，调用方不写内联宽度，沿用 CSS 默认值；只在松手（或方向键、双击）时写一次存储。
 */
export function useResizableWidth(options: ResizableWidthOptions): {
  width: number | null
  /** aria-valuenow 用：实测宽度（窗口压窄后和记住的值不同）；量不到时用记住的宽度，没有则默认值。 */
  value: number
  handleProps: {
    tabIndex: 0
    onPointerDown: (event: PointerEvent<HTMLElement>) => void
    onPointerMove: (event: PointerEvent<HTMLElement>) => void
    onPointerUp: () => void
    onPointerCancel: () => void
    onDoubleClick: () => void
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  }
} {
  const { storageKey, defaultWidth, min, max, step = 16, direction, measureRef } = options
  const clamp = (value: number): number => Math.min(max, Math.max(min, Math.round(value)))
  // null 表示没拖过：不写内联变量，沿用 CSS 默认值
  const [width, setWidth] = useState<number | null>(() => load(storageKey, min, max))
  // 松手时要读最新宽度，事件处理函数里的 width 可能是旧闭包
  const widthRef = useRef(width)
  widthRef.current = width
  const drag = useRef<{ x: number; width: number } | null>(null)
  const update = (value: number | null): void => {
    setWidth(value)
    save(storageKey, value)
  }
  // 以实测宽度为准：窗口变窄后 CSS clamp 会把栏压得比记住的值小，用记住的值会让方向键和拖动起手有死区。
  // jsdom 里 offsetWidth 恒为 0，回落到记住的值或默认值
  const [measured, setMeasured] = useState(0)
  useEffect(() => {
    const element = measureRef.current
    if (element === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      setMeasured(element.offsetWidth)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [measureRef])
  const current = (): number => measureRef.current?.offsetWidth || width || defaultWidth
  const end = (): void => {
    if (drag.current === null) return
    drag.current = null
    save(storageKey, widthRef.current)
  }
  return {
    width,
    value: measured > 0 ? measured : (width ?? defaultWidth),
    handleProps: {
      tabIndex: 0,
      onPointerDown: (event) => {
        // 只响应主键；preventDefault 避免拖动时选中文字
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, width: current() }
      },
      onPointerMove: (event) => {
        // 拖动中只更新 state，松手时才写一次存储
        if (drag.current !== null) setWidth(clamp(drag.current.width + direction * (event.clientX - drag.current.x)))
      },
      onPointerUp: end,
      onPointerCancel: end,
      onDoubleClick: () => {
        update(null)
      },
      onKeyDown: (event) => {
        const sign = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
        if (sign === 0) return
        event.preventDefault()
        // 往加宽方向按、而栏被 CSS 压得比记住的值窄时，以记住的值为基准：不把记住的宽度改小。往变窄方向按以实测宽度为准。
        const widen = sign * direction > 0
        const base = widen ? Math.max(current(), width ?? 0) : current()
        update(clamp(base + sign * direction * step))
      },
    },
  }
}
