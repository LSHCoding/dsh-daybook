// 菜单（右键、行尾「⋯」、子菜单；V0.1.2 spec 4.12）。右键时在光标处打开；「⋯」按钮、⇧F10 或菜单键时贴着按钮或行打开，放不下翻到另一侧。
// 焦点在第一项；↑↓ 移动、Home / End、→ 打开子菜单并聚焦它的第一项、← 或 Esc 关子菜单（焦点回到父项）、再 Esc 关菜单；
// 回车 / 空格执行；点外面关闭；Tab 离开菜单即关：Tab 去触发控件后面的下一个控件，⇧Tab 回到触发控件。
// 关闭后焦点回到打开菜单时拥有焦点的行或按钮。选中菜单项时先把焦点还回去再执行动作：动作要是打开对话框，
// 对话框记下的返回点就是那个「⋯」，不是已经消失的菜单项（spec 4.17「关闭或处理后焦点还回去」）。

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { isComposingKey } from '../appearance.ts'
import { useStrayEscape } from './focus.ts'
import { Icon } from './icons.tsx'
import { EDGE, placeVertically } from './place.ts'
import { Tooltip } from './Tooltip.tsx'

/** 贴着按钮或行打开时的矩形（DOMRect 满足这个形状）。 */
export interface MenuRect {
  left: number
  top: number
  right: number
  bottom: number
}

/** 右键给光标位置，其余入口（「⋯」、⇧F10、菜单键）给被点的按钮或行的矩形。 */
export type MenuAnchor = { x: number; y: number } | { rect: MenuRect }

export interface MenuItem {
  key: string
  label: string
  /** 左侧图标；有 checked 的单选 / 多选项不画图标，画对勾。 */
  icon?: ReactNode | undefined
  /** 右侧提示（快捷键、原因）。 */
  hint?: ReactNode | undefined
  /** 地方不够时截提示、不截名字；默认反过来。 */
  clipHint?: boolean | undefined
  /** 悬停时的全文：名字可能很长、会被截断。 */
  title?: string | undefined
  danger?: boolean | undefined
  /** 强调色、半粗：菜单里的主要动作。 */
  accent?: boolean | undefined
  /** 不可用：画灰、不能选，键盘移动时跳过。 */
  disabled?: boolean | undefined
  /** 单选 / 多选项：选中时左侧出现对勾。 */
  checked?: boolean | undefined
  role?: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox' | undefined
  /** 读屏名；没有时用 label（AI 项要带上不可用原因）。 */
  ariaLabel?: string | undefined
  /** 子菜单。 */
  items?: MenuEntry[] | undefined
  onSelect?: () => void | undefined
}

/** 色块行（项目颜色）：一个单选组，菜单里算一个停点（当前颜色那一块），←→ 在色块间移动，回车 / 空格选定。 */
export interface MenuSwatches {
  /** 读屏名（单选组）。 */
  label: string
  /** 每个色块的类名（项目色）和读屏名 / 悬停提示。 */
  swatches: ReadonlyArray<{ className: string; label: string }>
  /** 当前颜色；没有时停点是第一块。 */
  value: number | null
  onPick: (index: number) => void
}

/** note 是一行说明小字，不能选。 */
export type MenuEntry = MenuItem | { separator: true } | { heading: string } | { note: string } | { swatchRow: MenuSwatches }

export interface ContextMenuProps {
  anchor: MenuAnchor
  items: MenuEntry[]
  /** 菜单的读屏名。 */
  label: string
  onClose: () => void
  /** 打开这个菜单的按钮：再点它时 mousedown 不当作「点外面」，由按钮自己的点击负责开关。 */
  triggerRef?: RefObject<HTMLElement | null> | undefined
  /** 贴着按钮打开时和按钮左对齐；默认右对齐（「⋯」在行尾）。 */
  alignStart?: boolean | undefined
  minWidth?: number | undefined
}

function isItem(entry: MenuEntry): entry is MenuItem {
  return 'key' in entry
}

/** 这一层菜单里能用的项（不含子菜单里的）。色块行只占一个停点：当前颜色那一块。 */
function enabledButtons(menu: HTMLElement): HTMLElement[] {
  const stops: HTMLElement[] = []
  for (const child of menu.children) {
    if (!(child instanceof HTMLElement)) continue
    if (child.classList.contains('db-menu-item') && child.getAttribute('aria-disabled') !== 'true') stops.push(child)
    else if (child.classList.contains('db-menu-swatches')) {
      const stop = child.querySelector<HTMLElement>('[data-swatch-stop]')
      if (stop !== null) stops.push(stop)
    }
  }
  return stops
}

/** 点标题、说明、分隔线：焦点留在原来的菜单项上。不拦的话焦点掉到 body，↑↓ 和 Esc 都没反应，抽屉里按 Esc 关掉的是整个抽屉。 */
function keepFocus(event: MouseEvent<HTMLElement>): void {
  if (event.target instanceof Element && event.target.closest('.db-menu-item, .db-swatch') === null) event.preventDefault()
}

interface ListProps {
  entries: MenuEntry[]
  label: string
  onPick: (item: MenuItem) => void
  /** 子菜单里按 ← 或 Esc：关掉自己，焦点回父项。第一层没有。 */
  onLeave?: () => void
  /** 打开时聚焦第一项。 */
  autoFocus?: boolean
  menuRef: RefObject<HTMLDivElement>
  style?: CSSProperties
}

function MenuList({ entries, label, onPick, onLeave, autoFocus, menuRef, style }: ListProps): ReactElement {
  const [sub, setSub] = useState<{ key: string; focus: boolean } | null>(null)
  const items = useRef(new Map<string, HTMLElement>())
  // 读屏在菜单里只停在选项上，说明小字挂成菜单的描述才读得到
  const notes = useId()
  const described = entries.flatMap((entry, index) => ('note' in entry ? [`${notes}-${index}`] : [])).join(' ')

  useLayoutEffect(() => {
    if (autoFocus === true && menuRef.current !== null) enabledButtons(menuRef.current).at(0)?.focus()
    // 只在打开时聚焦一次。
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    const menu = event.currentTarget
    const buttons = enabledButtons(menu)
    const active = document.activeElement
    // 焦点在色块行里：上下键按这一行的停点算位置，左右键在色块之间移动（不出菜单、不关子菜单）。
    const swatchGroup = active instanceof HTMLElement && active.classList.contains('db-swatch') ? active.closest<HTMLElement>('.db-menu-swatches') : null
    if (swatchGroup !== null && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const all = [...swatchGroup.querySelectorAll<HTMLElement>('.db-swatch')]
      const at = all.indexOf(active as HTMLElement)
      event.preventDefault()
      event.stopPropagation()
      all[Math.max(0, Math.min(all.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1)))]?.focus()
      return
    }
    const stop = swatchGroup?.querySelector<HTMLElement>('[data-swatch-stop]') ?? (active as HTMLElement | null)
    const current = buttons.indexOf(stop as HTMLElement)
    const move = (index: number): void => {
      event.preventDefault()
      event.stopPropagation()
      buttons[(index + buttons.length) % buttons.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown':
        move(current + 1)
        return
      case 'ArrowUp':
        move(current < 0 ? -1 : current - 1)
        return
      case 'Home':
        move(0)
        return
      case 'End':
        move(buttons.length - 1)
        return
      case 'ArrowRight': {
        // 只认这一层的项：子菜单里的按键已经在它自己那一层处理过。
        const active = document.activeElement
        const entry = entries.find((candidate): candidate is MenuItem => (
          isItem(candidate) && candidate.items !== undefined && active === items.current.get(candidate.key)
        ))
        if (entry === undefined) return
        event.preventDefault()
        event.stopPropagation()
        setSub({ key: entry.key, focus: true })
        return
      }
      case 'ArrowLeft':
      case 'Escape':
        if (onLeave === undefined) return
        // 子菜单：只关自己，Esc 不再往上冒泡去关整个菜单。
        event.preventDefault()
        event.stopPropagation()
        onLeave()
        return
      default:
    }
  }

  return (
    <div ref={menuRef} className="db-popover db-menu" role="menu" aria-label={label} aria-describedby={described === '' ? undefined : described} data-menu="" style={style} onKeyDown={onKeyDown} onMouseDown={keepFocus}>
      {entries.map((entry, index): ReactNode => {
        if ('separator' in entry) return <div key={`separator-${index}`} className="db-menu-sep" role="separator" />
        if ('heading' in entry) return <div key={`heading-${index}`} className="db-menu-label" role="presentation">{entry.heading}</div>
        if ('note' in entry) return <p key={`note-${index}`} id={`${notes}-${index}`} className="db-menu-note">{entry.note}</p>
        if ('swatchRow' in entry) {
          const row = entry.swatchRow
          const stop = row.value ?? 0
          return (
            <div key={`swatches-${index}`} className="db-menu-swatches" role="radiogroup" aria-label={row.label}>
              {row.swatches.map((swatch, i) => (
                <Tooltip key={i} text={swatch.label}>
                  <button
                    type="button"
                    className={`db-swatch ${swatch.className}`}
                    role="radio"
                    aria-checked={row.value === i}
                    aria-label={swatch.label}
                    tabIndex={-1}
                    {...(i === stop ? { 'data-swatch-stop': '' } : {})}
                    onClick={() => {
                      onPick({ key: `swatch-${i}`, label: swatch.label, onSelect: () => { row.onPick(i) } })
                    }}
                  >
                    {row.value === i ? <Icon name="check" className="db-icon-12" /> : null}
                  </button>
                </Tooltip>
              ))}
            </div>
          )
        }
        const role = entry.role ?? (entry.checked === undefined ? 'menuitem' : 'menuitemradio')
        const open = sub?.key === entry.key
        return (
          <Fragment key={entry.key}>
            <button
              type="button"
              ref={(element) => {
                if (element === null) items.current.delete(entry.key)
                else items.current.set(entry.key, element)
              }}
              className={`db-menu-item${entry.danger === true ? ' db-menu-item-danger' : ''}${entry.accent === true ? ' db-menu-item-accent' : ''}`}
              role={role}
              tabIndex={-1}
              aria-checked={entry.checked}
              aria-disabled={entry.disabled === true ? true : undefined}
              aria-label={entry.ariaLabel}
              title={entry.title}
              data-clip-hint={entry.clipHint === true ? '' : undefined}
              aria-haspopup={entry.items === undefined ? undefined : 'menu'}
              aria-expanded={entry.items === undefined ? undefined : open}
              onMouseEnter={() => {
                if (entry.items !== undefined) setSub({ key: entry.key, focus: false })
                else if (sub !== null) setSub(null)
              }}
              onClick={() => {
                if (entry.disabled === true) return
                if (entry.items === undefined) onPick(entry)
                else setSub({ key: entry.key, focus: true })
              }}
            >
              {entry.icon ?? (entry.checked === undefined ? null : <Icon name="check" className="db-menu-check" />)}
              <span>{entry.label}</span>
              {entry.hint === undefined ? null : <span className="db-menu-hint">{entry.hint}</span>}
              {entry.items === undefined ? null : <Icon name="chevron-right" className="db-icon-12 db-menu-sub-arrow" />}
            </button>
            {open && entry.items !== undefined
              ? (
                <Submenu
                  label={entry.label}
                  entries={entry.items}
                  focus={sub.focus}
                  onPick={onPick}
                  onLeave={() => {
                    setSub(null)
                    items.current.get(entry.key)?.focus()
                  }}
                />
              )
              : null}
          </Fragment>
        )
      })}
    </div>
  )
}

/**
 * 子菜单贴着上级菜单右边 2px，和父项顶端对齐（减去上级菜单的内边距）；右边放不下翻到上级菜单左边，
 * 两边都放不下（快速记录小窗）就靠右、摆在父项下面，不盖住父项。
 * 用视口 fixed 坐标：上级菜单太长时自己滚动（overflow-y: auto），绝对定位的子菜单会被它裁掉。
 * 上级菜单滚动时父项跟着动，子菜单重新摆一次。
 */
interface SubmenuProps {
  label: string
  entries: MenuEntry[]
  focus: boolean
  onPick: (item: MenuItem) => void
  onLeave: () => void
}

function Submenu({ label, entries, focus, onPick, onLeave }: SubmenuProps): ReactElement {
  const menu = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = menu.current
    const parent = element?.parentElement
    const item = element?.previousElementSibling
    if (element === null || parent === null || parent === undefined || !(item instanceof HTMLElement)) return undefined
    const place = (): void => {
      const box = parent.getBoundingClientRect()
      const row = item.getBoundingClientRect()
      element.style.maxHeight = ''
      element.style.overflowY = ''
      // 用 offsetWidth：打开的动画从 0.97 倍开始，getBoundingClientRect 量到的偏窄，摆在左边时会压住上级菜单几个像素
      const width = element.offsetWidth || element.getBoundingClientRect().width || 220
      const height = Math.max(element.getBoundingClientRect().height, element.scrollHeight) || 240
      const vw = window.innerWidth || 1200
      const vh = window.innerHeight || 800
      const beside = box.right + 2 + width <= vw - EDGE ? box.right + 2 : box.left - 2 - width
      const narrow = beside < EDGE
      const left = narrow ? vw - EDGE - width : beside
      // 和父项顶端对齐；放不下时上移，还不够就限制高度、内部滚动（不翻到父项上方：子菜单要挨着父项）。
      const top = Math.max(EDGE, Math.min(narrow ? row.bottom + 2 : row.top - 6, vh - Math.min(height, vh - 2 * EDGE) - EDGE))
      element.style.left = `${Math.round(Math.max(EDGE, left))}px`
      element.style.top = `${Math.round(top)}px`
      if (top + height > vh - EDGE) {
        element.style.maxHeight = `${Math.floor(vh - EDGE - top)}px`
        element.style.overflowY = 'auto'
      }
    }
    place()
    parent.addEventListener('scroll', place)
    return () => {
      parent.removeEventListener('scroll', place)
    }
  }, [])
  return <MenuList menuRef={menu} entries={entries} label={label} onPick={onPick} onLeave={onLeave} autoFocus={focus} style={{ position: 'fixed' }} />
}

export function ContextMenu({ anchor, items, label, onClose, triggerRef, alignStart = false, minWidth }: ContextMenuProps): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  // 在渲染时记下打开前拥有焦点的元素：第一项的自动聚焦发生在提交之后。
  const [opener] = useState<Element | null>(() => (typeof document === 'undefined' ? null : document.activeElement))
  useLayoutEffect(() => {
    close.current = onClose
  })

  const restoreFocus = (): void => {
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
  }

  useStrayEscape(true, () => {
    if (document.activeElement === document.body) restoreFocus()
    close.current()
  })

  const place = (at: MenuAnchor): void => {
    const element = menu.current
    if (element === null) return
    // 先去掉上一次的高度限制再量：量到的要是内容的自然高度。
    element.style.maxHeight = ''
    element.style.overflowY = ''
    const box = element.getBoundingClientRect()
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    const w = box.width || 220
    const h = Math.max(box.height, element.scrollHeight) || 240
    let left: number
    // 右键：光标是一个点，间距为 0；「⋯」、⇧F10：贴着按钮或行。两侧都放不下时限制高度并在内部滚动（spec 4.12），不盖住触发按钮。
    const rect = 'rect' in at ? at.rect : { left: at.x, right: at.x, top: at.y, bottom: at.y }
    const gap = 'rect' in at ? 6 : 0
    if ('rect' in at) left = alignStart ? rect.left : rect.right - w
    else {
      left = at.x
      if (left + w > vw - EDGE) left = at.x - w
    }
    const vertical = placeVertically(rect.top, rect.bottom, h, vh, gap)
    const top = Math.max(EDGE, Math.min(vertical.top, vh - (vertical.maxHeight ?? h) - EDGE))
    element.style.left = `${Math.round(Math.max(EDGE, Math.min(left, vw - w - EDGE)))}px`
    element.style.top = `${Math.round(top)}px`
    if (vertical.maxHeight !== null) {
      element.style.maxHeight = `${Math.floor(vertical.maxHeight)}px`
      element.style.overflowY = 'auto'
    }
  }
  useLayoutEffect(() => {
    place(anchor)
    // 快速记录小窗打开菜单时会把自己撑高：按新的高度再摆一次，不然菜单还缩在原来的矮窗口里。
    const onResize = (): void => {
      const rect = triggerRef?.current?.getBoundingClientRect()
      place(rect === undefined ? anchor : { rect })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
    }
  }, [anchor, alignStart])

  useEffect(() => {
    const onPointerDown = (event: globalThis.MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (root.current?.contains(target) === true) return
      if (triggerRef?.current?.contains(target) === true) return
      close.current()
    }
    // 菜单的位置只在打开时算一次，外面的内容滚动后它会悬在原处、指着别的东西：外面滚动就关掉。菜单自己滚动（长列表）不算。
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && menu.current?.contains(event.target) === true) return
      // 滚的地方不含触发按钮，按钮没动（和 Agent 说话时上面的对话自己往下跟）：菜单留着
      const trigger = triggerRef?.current
      if (trigger != null && event.target instanceof Node && !event.target.contains(trigger)) return
      restoreFocus()
      close.current()
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('scroll', onScroll, true)
    }
    // restoreFocus 只读打开时记下的 opener，不会变。
  }, [triggerRef])

  const start = 'rect' in anchor ? { left: anchor.rect.left, top: anchor.rect.bottom + 6 } : { left: anchor.x, top: anchor.y }

  return (
    <div
      ref={root}
      style={{ display: 'contents' }}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          restoreFocus()
          close.current()
        } else if (event.key === 'Tab') {
          // 菜单项不在 Tab 顺序里：先回到触发控件，Tab 让浏览器接着往后走，⇧Tab 停在触发控件上。
          restoreFocus()
          if (event.shiftKey) event.preventDefault()
          close.current()
        }
      }}
    >
      <MenuList
        menuRef={menu}
        entries={items}
        label={label}
        autoFocus
        style={{ position: 'fixed', left: start.left, top: start.top, minWidth }}
        onPick={(item) => {
          restoreFocus()
          close.current()
          item.onSelect?.()
        }}
      />
    </div>
  )
}
