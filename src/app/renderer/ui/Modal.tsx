// 对话框、Sheet 和右侧抽屉（需求 5.1「所在窗口上方居中」，N-08 键盘可完成；V0.1.2 spec 4.13）：打开时焦点在这一层里
// （带 data-autofocus 且可用的元素、data-sheet-focus、第一个输入框或第一个按钮，都没有时是这一层本身），Tab 在这一层里循环，
// Esc 关闭（输入法组字中不处理），关闭后焦点还给打开前的元素；几层叠着时各记各的返回点。
// 这一层开着时，同一个父元素下的其他内容（侧栏、内容区、被盖住的 Sheet）设 inert：读屏进不去、点不到；提示气泡 .db-toasts 例外。
// 焦点所在的控件随数据变化消失或变为不可用时（「全部恢复」后提示消失、切换发送目标后那一行消失、处理中按钮不可用），
// 焦点交给这一层本身，Esc 和 Tab 照样有效；万一焦点还是落到了层外（body、提示气泡），最上面的一层也接住 Esc 和 Tab。
// 三种形态：居中对话框（440 / 580，width 指定别的宽度，专注记录 520）、Sheet（hideHeader，任务详情用，头和正文由内容自己画）、
// 右侧抽屉（drawer，宽 560）。焦点处理改编自 dsh-promptx 的 src/app/renderer/components/Dialog.tsx（同一维护者，MIT）。

import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { isComposingKey } from '../appearance.ts'
import { useT } from '../i18n.ts'
import { useFocusRecovery } from './focus.ts'
import { Icon } from './icons.tsx'

// CodeMirror 的编辑区是 contenteditable，可编辑时没有 tabindex：不算进来，Tab 循环的首尾就都是按钮，键盘绕不回正文。
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

export interface ModalProps {
  title: string
  titleAction?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /**
   * 点遮罩关闭。居中对话框默认不关（表单保留输入）；Sheet 和抽屉默认关。
   * dismissible 为 false 时 Esc 和遮罩都不关，优先于它。
   */
  closeOnBackdrop?: boolean
  /** false：Esc 和点遮罩都不关（清除全部数据进行中）。默认 true。 */
  dismissible?: boolean
  /** 宽一些的对话框（时间块表单、改归属）：580。 */
  wide?: boolean
  /** 指定宽度（专注记录 520）；优先于 wide。 */
  width?: number
  /**
   * 从右侧滑入、占满窗口高度的面板（design-spec 9.4「范围与材料预览是主窗口内的面板（侧滑）」）。
   * 键盘行为和对话框一样：焦点留在面板里，Esc 关闭，关闭后焦点还给打开前的元素。
   */
  drawer?: boolean
  /** 头部右上角的「关闭」按钮（悬停写 Esc），抽屉和居中对话框都有。读屏名「关闭」。 */
  closeButton?: boolean
  /**
   * Sheet：没有外层标题栏，头（.db-sheet-head）和正文（.db-sheet-body）由内容自己画，title 只作读屏的对话框名。
   * 叠在最上面时 z-index 是 100；居中对话框 120，叠在 Sheet 和抽屉上。
   */
  hideHeader?: boolean
  /** 居中对话框的 role；确认类默认 dialog，需要读屏立刻读出的用 alertdialog。 */
  role?: 'dialog' | 'alertdialog'
  /** 抽屉的读屏名：看得见的标题短（「和教练聊」），读屏名带上范围（「和教练聊 · 范围：…」）时给它，代替 aria-labelledby。 */
  ariaLabel?: string
  className?: string
}

/** 对话框里焦点的去处都一样（这一层本身），不用记位置。 */
function anyPlace(): true {
  return true
}

function dialogItself(_anchor: true, root: HTMLElement): HTMLElement {
  return root
}

const LAYER = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'

/** 叠在最上面的一层：同样的层级时后渲染的在上面。 */
function isTopmost(element: HTMLElement): boolean {
  const layers = document.querySelectorAll(LAYER)
  return layers.item(layers.length - 1) === element
}

/** 在这一层里循环的 Tab：从这一层本身、第一个或最后一个控件往外走时绕回来。 */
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
  title, titleAction, onClose, children, footer, closeOnBackdrop, dismissible = true, wide, width, drawer, closeButton, hideHeader, role = 'dialog', ariaLabel, className,
}: ModalProps): ReactElement {
  const t = useT()
  const titleId = useId()
  const backdrop = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  const canDismiss = useRef(dismissible)
  useLayoutEffect(() => {
    close.current = onClose
    canDismiss.current = dismissible
  })

  // 下面的内容设 inert。声明在焦点效果之前：卸载时 cleanup 按声明顺序执行，要先摘 inert 再还焦点，
  // 否则 previous.focus() 落在 inert 子树里是空操作（Chromium），焦点掉到 body。上层关掉时按原来的值放回去（下面一层自己可能也是被更下面的层设了 inert）。
  useLayoutEffect(() => {
    const own = backdrop.current
    const parent = own?.parentElement
    if (own === null || parent === null || parent === undefined) return undefined
    const marked: Element[] = []
    for (const sibling of Array.from(parent.children)) {
      if (sibling === own || sibling.classList.contains('db-toasts') || sibling.hasAttribute('inert')) continue
      sibling.setAttribute('inert', '')
      marked.push(sibling)
    }
    return () => {
      for (const sibling of marked) sibling.removeAttribute('inert')
    }
  }, [])

  useLayoutEffect(() => {
    const element = root.current
    if (element === null) return undefined
    const previous = document.activeElement
    // 带 data-autofocus 的元素不可用时（例如「确认所选」里一项都不能确认）跳过它，不然 focus() 不生效，焦点留在对话框外面。
    const target = element.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
      ?? element.querySelector<HTMLElement>('[data-sheet-focus]')
      ?? element.querySelector<HTMLElement>('input:not([disabled]):not([type="checkbox"]):not([type="radio"]), textarea:not([disabled]), select:not([disabled])')
      ?? element.querySelector<HTMLElement>(FOCUSABLE)
      ?? element
    target.focus()
    return () => {
      // 关闭时焦点还在这一层里（或已经没有焦点）：还给打开前的元素，否则焦点落到 body 上，键盘用户要从头找起。
      const active = document.activeElement
      const lost = active === null || active === document.body || element.contains(active)
      if (lost && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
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
      // 从这一层里发出的按键由它自己的 onKeyDown 处理。
      if (event.target instanceof Node && element.contains(event.target)) return
      event.preventDefault()
      if (event.key === 'Escape') {
        if (canDismiss.current) close.current()
      } else wrapTab(element, event.shiftKey, document.activeElement)?.focus()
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
      if (dismissible) onClose()
      return
    }
    if (event.key !== 'Tab') return
    const next = wrapTab(element, event.shiftKey, document.activeElement)
    if (next === null) return
    event.preventDefault()
    next.focus()
  }

  const sheet = hideHeader === true
  const backdropCloses = dismissible && (closeOnBackdrop ?? (sheet || drawer === true))
  const frameProps = {
    role: drawer === true || sheet ? 'dialog' : role,
    'aria-modal': true,
    'aria-labelledby': sheet ? undefined : titleId,
    'aria-label': sheet ? title : undefined,
    // 焦点兜底的落点：里面的控件消失、不可用或没有可聚焦的元素时焦点放在这一层本身（不进 Tab 顺序）。
    tabIndex: -1,
    ref: root,
    onKeyDown,
  } as const
  const extra = className === undefined ? '' : ` ${className}`

  return (
    <div
      ref={backdrop}
      className={`db-backdrop${drawer === true ? ' db-panel-backdrop' : ''}`}
      // 居中对话框盖在 Sheet 和抽屉上（确认框 120），Sheet 和抽屉是 100。
      style={drawer === true || sheet ? undefined : { zIndex: 120 }}
      data-page-overlay={drawer === true ? '' : undefined}
      onMouseDown={(event) => {
        // 保持当前焦点，关闭时交还给打开这一层的控件。
        if (event.target === event.currentTarget) event.preventDefault()
      }}
      onClick={(event) => {
        const element = root.current
        // 只算点在遮罩本身上：这一层里的空白处不会冒泡成关闭。
        if (backdropCloses && event.target === event.currentTarget && element !== null && isTopmost(element)) onClose()
      }}
    >
      {drawer === true
        ? (
          <aside {...frameProps} className={`db-panel${extra}`} aria-labelledby={ariaLabel === undefined ? titleId : undefined} aria-label={ariaLabel}>
            <header className="db-panel-head db-drag">
              <h2 className="db-panel-title" id={titleId}>{title}</h2>
              <span className="db-spacer" />
              {titleAction}
              {closeButton === true
                ? (
                  <button type="button" className="db-btn db-btn-icon db-head-close" aria-label={t('common.close')} title={`${t('common.close')} Esc`} onClick={onClose}>
                    <Icon name="close" />
                    <span className="db-head-close-label">{t('common.close')}</span>
                  </button>
                )
                : null}
            </header>
            <div className="db-panel-body">{children}</div>
            {footer === undefined ? null : <footer className="db-panel-foot">{footer}</footer>}
          </aside>
        )
        : sheet
          ? <section {...frameProps} className={`db-sheet${extra}`}>{children}</section>
          : (
            <div {...frameProps} className={`db-modal${wide === true ? ' db-modal-wide' : ''}${extra}`} style={width === undefined ? undefined : { width }}>
              <div className="db-modal-head">
                {titleAction === undefined && closeButton !== true
                  ? <h2 className="db-modal-title" id={titleId}>{title}</h2>
                  : (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <h2 className="db-modal-title" id={titleId}>{title}</h2>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {titleAction}
                        {closeButton === true
                          ? (
                            <button type="button" className="db-btn db-btn-icon db-head-close" aria-label={t('common.close')} title={`${t('common.close')} Esc`} onClick={onClose}>
                              <Icon name="close" />
                            </button>
                          )
                          : null}
                      </span>
                    </div>
                  )}
              </div>
              <div className="db-modal-body">{children}</div>
              {footer === undefined ? null : <div className="db-modal-foot">{footer}</div>}
            </div>
          )}
    </div>
  )
}
