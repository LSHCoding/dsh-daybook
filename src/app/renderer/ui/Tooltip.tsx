// 悬停提示（V0.1.2 spec 4.12）：深墨底小气泡，500ms 延迟出现；键盘聚焦（:focus-visible）时同样出现，失焦即消失。
// 在按钮下方 6px，放不下放上方；role=tooltip，触发元素在提示出现期间带 aria-describedby。快捷键用 .db-kbd，写法由调用方按平台给（⌘ 或 Ctrl+）。
// 包住一个 DOM 元素用：<Tooltip text="开始专注" keys="⇧⌘S"><button …/></Tooltip>。提示挂在 body 上，不被滚动容器裁掉。

import { cloneElement, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'

export interface TooltipProps {
  text: string
  /** 快捷键键帽，已经按平台写好；多个键帽分开给。 */
  keys?: string | readonly string[] | undefined
  /** 出现前的延迟，默认 500ms。 */
  delay?: number | undefined
  /** 为 true 时不出现（按钮不可用时只想留读屏名）。 */
  disabled?: boolean | undefined
  children: ReactElement<Record<string, unknown>>
}

function focusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible')
  } catch {
    // 不认识 :focus-visible 的环境里，聚焦就当成键盘聚焦。
    return true
  }
}

export function Tooltip({ text, keys, delay = 500, disabled = false, children }: TooltipProps): ReactElement {
  const id = useId()
  const [target, setTarget] = useState<HTMLElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const tip = useRef<HTMLDivElement>(null)

  const hide = (): void => {
    clearTimeout(timer.current)
    setTarget(null)
  }
  const show = (element: HTMLElement): void => {
    clearTimeout(timer.current)
    if (disabled) return
    timer.current = setTimeout(() => {
      setTarget(element)
    }, delay)
  }

  useEffect(() => () => {
    clearTimeout(timer.current)
  }, [])

  // 出现以后 Esc、滚动、按下鼠标都收起。
  useEffect(() => {
    if (target === null) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') hide()
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('mousedown', hide, true)
    window.addEventListener('scroll', hide, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('mousedown', hide, true)
      window.removeEventListener('scroll', hide, true)
    }
  }, [target])

  useLayoutEffect(() => {
    const element = tip.current
    if (target === null || element === null) return
    const anchor = target.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    let top = anchor.bottom + 6
    if (top + box.height > vh - 4) top = anchor.top - box.height - 6
    const left = anchor.left + anchor.width / 2 - box.width / 2
    element.style.left = `${Math.round(Math.max(6, Math.min(left, vw - box.width - 6)))}px`
    element.style.top = `${Math.round(Math.max(4, top))}px`
  }, [target])

  const props = children.props as {
    onMouseEnter?: (event: MouseEvent<HTMLElement>) => void
    onMouseLeave?: (event: MouseEvent<HTMLElement>) => void
    onFocus?: (event: FocusEvent<HTMLElement>) => void
    onBlur?: (event: FocusEvent<HTMLElement>) => void
    onMouseDown?: (event: MouseEvent<HTMLElement>) => void
    onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void
    'aria-describedby'?: string
  }
  const keycaps = keys === undefined ? [] : typeof keys === 'string' ? [keys] : keys

  return (
    <>
      {cloneElement(children, {
        // 标记这个元素已经有外层的提示：Button 自带提示，看到它就不再自己包一层，免得同一个按钮出现两个气泡。
        'data-tooltip': '',
        onMouseEnter: (event: MouseEvent<HTMLElement>) => {
          props.onMouseEnter?.(event)
          show(event.currentTarget)
        },
        onMouseLeave: (event: MouseEvent<HTMLElement>) => {
          props.onMouseLeave?.(event)
          hide()
        },
        onFocus: (event: FocusEvent<HTMLElement>) => {
          props.onFocus?.(event)
          if (focusVisible(event.currentTarget)) show(event.currentTarget)
        },
        onBlur: (event: FocusEvent<HTMLElement>) => {
          props.onBlur?.(event)
          hide()
        },
        // 提示还没出现时的点击、打字也要清掉待出现的计时：出现后收起用的 document 监听这时还没登记，
        // 不清的话 500ms 后提示会盖在刚打开的浮层上（侧栏搜索框的快速查找）。
        onMouseDown: (event: MouseEvent<HTMLElement>) => {
          props.onMouseDown?.(event)
          hide()
        },
        onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
          props.onKeyDown?.(event)
          hide()
        },
        'aria-describedby': target === null ? props['aria-describedby'] : id,
      })}
      {target === null
        ? null
        : createPortal(
          <div ref={tip} id={id} className="db-tooltip" role="tooltip" style={{ position: 'fixed', left: 0, top: 0 }}>
            <span>{text}</span>
            {keycaps.map(key => <span key={key} className="db-kbd">{key}</span>)}
          </div>,
          document.body,
        )}
    </>
  )
}
