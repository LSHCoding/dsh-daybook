// 对话框（需求 5.1「所在窗口上方居中」，N-08 键盘可完成）：打开时焦点在对话框里（带 data-autofocus 的元素、
// 第一个输入框或第一个按钮），Tab 在对话框里循环，Esc 关闭（输入法组字中不处理），关闭后焦点还给打开前的元素。
// 焦点处理改编自 dsh-promptx 的 src/app/renderer/components/Dialog.tsx（同一维护者，MIT）。

import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../appearance.ts'

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface ModalProps {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** 宽一些的对话框（时间块表单、改归属）。 */
  wide?: boolean
  /**
   * 从右侧滑入、占满窗口高度的面板（design-spec 9.4「范围与材料预览是主窗口内的面板（侧滑）」）。
   * 键盘行为和对话框一样：焦点留在面板里，Esc 关闭，关闭后焦点还给打开前的元素。
   */
  drawer?: boolean
  className?: string
}

export function Modal({ title, onClose, children, footer, wide, drawer, className }: ModalProps): ReactElement {
  const titleId = useId()
  const root = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return undefined
    const previous = document.activeElement
    const target = element.querySelector<HTMLElement>('[data-autofocus]')
      ?? element.querySelector<HTMLElement>('input:not([disabled]):not([type="checkbox"]):not([type="radio"]), textarea:not([disabled]), select:not([disabled])')
      ?? element.querySelector<HTMLElement>(FOCUSABLE)
    target?.focus()
    return () => {
      // 关闭时焦点还在对话框里（或已经没有焦点）：还给打开前的元素，否则焦点落到 body 上，键盘用户要从头找起。
      const active = document.activeElement
      const lost = active === null || active === document.body || element.contains(active)
      if (lost && previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // 依赖故意为空：只在打开时决定一次焦点位置，之后用户自己移动焦点。
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const element = root.current
    if (element === null) return
    const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = items.at(0)
    const last = items.at(-1)
    if (first === undefined || last === undefined) return
    const active = document.activeElement
    if (event.shiftKey && (active === first || !element.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !element.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className={`db-modal-backdrop${drawer === true ? ' db-modal-backdrop-drawer' : ''}`}
      onMouseDown={(event) => {
        // 点背景不让焦点离开对话框，也不关闭（表单里的输入不会因为误点丢失）。
        if (event.target === event.currentTarget) event.preventDefault()
      }}
    >
      <div
        className={`db-modal${wide === true ? ' db-modal-wide' : ''}${drawer === true ? ' db-drawer' : ''}${className === undefined ? '' : ` ${className}`}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={root}
        onKeyDown={onKeyDown}
      >
        <h2 className="db-modal-title" id={titleId}>{title}</h2>
        <div className="db-modal-body">{children}</div>
        {footer === undefined ? null : <div className="db-modal-footer">{footer}</div>}
      </div>
    </div>
  )
}
