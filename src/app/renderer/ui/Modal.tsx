// 对话框（需求 5.1「所在窗口上方居中」，N-08 键盘可完成）：打开时焦点在对话框里（带 data-autofocus 且可用的元素、
// 第一个输入框或第一个按钮，都没有时是对话框本身），Tab 在对话框里循环，Esc 关闭（输入法组字中不处理），关闭后焦点还给打开前的元素。
// 焦点所在的控件随数据变化消失或变为不可用时（「全部恢复」后提示消失、切换发送目标后那一行消失、处理中按钮不可用），
// 焦点交给对话框本身，Esc 和 Tab 照样有效；万一焦点还是落到了对话框外（body、提示气泡），最上面的对话框也接住 Esc 和 Tab。
// 焦点处理改编自 dsh-promptx 的 src/app/renderer/components/Dialog.tsx（同一维护者，MIT）。

import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../appearance.ts'
import { useFocusRecovery } from './focus.ts'

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface ModalProps {
  title: string
  titleAction?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** 只读详情可以选择点遮罩关闭，表单默认保留输入。 */
  closeOnBackdrop?: boolean
  /** 宽一些的对话框（时间块表单、改归属）。 */
  wide?: boolean
  /**
   * 从右侧滑入、占满窗口高度的面板（design-spec 9.4「范围与材料预览是主窗口内的面板（侧滑）」）。
   * 键盘行为和对话框一样：焦点留在面板里，Esc 关闭，关闭后焦点还给打开前的元素。
   */
  drawer?: boolean
  /** 隐藏外层自带的标题栏（由内部视图自行承载单层顶栏与关闭按钮，仍以 title 作为读屏对话框名）。 */
  hideHeader?: boolean
  className?: string
}

/** 对话框里焦点的去处都一样（对话框本身），不用记位置。 */
function anyPlace(): true {
  return true
}

function dialogItself(_anchor: true, root: HTMLElement): HTMLElement {
  return root
}

/** 叠在最上面的对话框：同样的层级时后渲染的在上面（MainApp 里侧滑面板在对话框之前）。 */
function isTopmost(element: HTMLElement): boolean {
  const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
  return dialogs.item(dialogs.length - 1) === element
}

/** 在对话框里循环的 Tab：从对话框本身、第一个或最后一个控件往外走时绕回来。 */
function wrapTab(element: HTMLElement, shift: boolean, active: Element | null): HTMLElement | null {
  const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
  const first = items.at(0)
  const last = items.at(-1)
  if (first === undefined || last === undefined) return element
  const outside = active === element || active === null || !element.contains(active)
  if (shift && (active === first || outside)) return last
  if (!shift && (active === last || outside)) return first
  return null
}

export function Modal({
  title, titleAction, onClose, children, footer, closeOnBackdrop, wide, drawer, hideHeader, className,
}: ModalProps): ReactElement {
  const titleId = useId()
  const root = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  })

  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return undefined
    const previous = document.activeElement
    // 带 data-autofocus 的元素不可用时（例如「确认所选」里一项都不能确认）跳过它，不然 focus() 不生效，焦点留在对话框外面。
    const target = element.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
      ?? element.querySelector<HTMLElement>('input:not([disabled]):not([type="checkbox"]):not([type="radio"]), textarea:not([disabled]), select:not([disabled])')
      ?? element.querySelector<HTMLElement>(FOCUSABLE)
      ?? element
    target.focus()
    return () => {
      // 关闭时焦点还在对话框里（或已经没有焦点）：还给打开前的元素，否则焦点落到 body 上，键盘用户要从头找起。
      const active = document.activeElement
      const lost = active === null || active === document.body || element.contains(active)
      if (lost && previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
    // 依赖故意为空：只在打开时决定一次焦点位置，之后用户自己移动焦点。
  }, [])

  useFocusRecovery(root, anyPlace, dialogItself)

  useEffect(() => {
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || isComposingKey(event)) return
      if (event.key !== 'Escape' && event.key !== 'Tab') return
      const element = root.current
      if (element === null || !isTopmost(element)) return
      // 从对话框里发出的按键由对话框自己的 onKeyDown 处理。
      if (event.target instanceof Node && element.contains(event.target)) return
      event.preventDefault()
      if (event.key === 'Escape') close.current()
      else wrapTab(element, event.shiftKey, document.activeElement)?.focus()
    }
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      document.removeEventListener('keydown', onDocumentKeyDown)
    }
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return
    const element = root.current
    if (element === null || !isTopmost(element)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const next = wrapTab(element, event.shiftKey, document.activeElement)
    if (next === null) return
    event.preventDefault()
    next.focus()
  }

  const heading = <h2 className="db-modal-title" id={titleId}>{title}</h2>
  return (
    <div
      className={`db-modal-backdrop${drawer === true ? ' db-modal-backdrop-drawer' : ''}`}
      onMouseDown={(event) => {
        // 保持当前焦点，关闭时交还给打开对话框的控件。
        if (event.target === event.currentTarget) event.preventDefault()
      }}
      onClick={(event) => {
        const element = root.current
        if (closeOnBackdrop === true && event.target === event.currentTarget && element !== null && isTopmost(element)) onClose()
      }}
    >
      <div
        className={`db-modal${wide === true ? ' db-modal-wide' : ''}${drawer === true ? ' db-drawer' : ''}${hideHeader === true ? ' db-modal-frameless' : ''}${className === undefined ? '' : ` ${className}`}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hideHeader === true ? undefined : titleId}
        aria-label={hideHeader === true ? title : undefined}
        // 焦点兜底的落点：里面的控件消失、不可用或没有可聚焦的元素时焦点放在对话框本身（不进 Tab 顺序）。
        tabIndex={-1}
        ref={root}
        onKeyDown={onKeyDown}
      >
        {hideHeader === true ? null : (titleAction === undefined ? heading : <div className="db-row">{heading}{titleAction}</div>)}
        <div className="db-modal-body">{children}</div>
        {footer === undefined ? null : <div className="db-modal-footer">{footer}</div>}
      </div>
    </div>
  )
}
