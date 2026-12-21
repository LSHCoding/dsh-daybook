// @vitest-environment jsdom

import { useRef, useState, type ReactElement } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../../src/app/renderer/ui/ContextMenu.tsx'
import { Cite } from '../../../src/app/renderer/ui/Cite.tsx'
import { Glyph } from '../../../src/app/renderer/ui/Glyph.tsx'
import { Highlight } from '../../../src/app/renderer/ui/Highlight.tsx'
import { Modal } from '../../../src/app/renderer/ui/Modal.tsx'
import { PageHead } from '../../../src/app/renderer/ui/PageHead.tsx'
import { AnchoredPopover, Popover } from '../../../src/app/renderer/ui/Popover.tsx'
import { TaskCheck } from '../../../src/app/renderer/ui/TaskCheck.tsx'
import { Tooltip } from '../../../src/app/renderer/ui/Tooltip.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function key(element: Element, name: string, init: KeyboardEventInit = {}): void {
  fireEvent.keyDown(element, { key: name, ...init })
}

function StackedModals({ dismissible = true }: { dismissible?: boolean }): ReactElement {
  const [first, setFirst] = useState(false)
  const [second, setSecond] = useState(false)
  return (
    <div className="db-app">
      <aside data-testid="side"><button type="button">侧栏按钮</button></aside>
      <button type="button" onClick={() => { setFirst(true) }}>打开一层</button>
      {first
        ? (
          <Modal title="第一层" onClose={() => { setFirst(false) }} dismissible={dismissible} footer={<button type="button">底栏按钮</button>}>
            <button type="button" onClick={() => { setSecond(true) }}>打开二层</button>
          </Modal>
        )
        : null}
      {second
        ? (
          <Modal title="第二层" onClose={() => { setSecond(false) }}>
            <input aria-label="第二层输入" />
          </Modal>
        )
        : null}
    </div>
  )
}

describe('Modal', () => {
  it('打开时焦点进对话框，Esc 关闭后焦点回到打开它的按钮', () => {
    render(<StackedModals />)
    const opener = screen.getByRole('button', { name: '打开一层' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: '第一层' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    key(document.activeElement ?? dialog, 'Escape')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('关闭后焦点回到触发按钮：Chromium 里 inert 子树内 focus() 无效，先摘 inert 再还焦点', () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'focus') as PropertyDescriptor
    const original = descriptor.value as (this: HTMLElement, options?: FocusOptions) => void
    // jsdom 不屏蔽 inert 里的焦点，这里模拟 Chromium：祖先带 inert 的元素 focus() 什么也不做。
    HTMLElement.prototype.focus = function focus(this: HTMLElement, ...args: Parameters<typeof original>): void {
      if (this.closest('[inert]') !== null) return
      original.apply(this, args)
    }
    try {
      render(<StackedModals />)
      const opener = screen.getByRole('button', { name: '打开一层' })
      opener.focus()
      fireEvent.click(opener)
      fireEvent.click(within(screen.getByRole('dialog', { name: '第一层' })).getByRole('button', { name: '打开二层' }))
      const input = screen.getByLabelText('第二层输入')
      key(input, 'Escape')
      const inner = within(screen.getByRole('dialog', { name: '第一层' })).getByRole('button', { name: '打开二层' })
      expect(document.activeElement).toBe(inner)
      key(document.activeElement ?? inner, 'Escape')
      expect(document.activeElement).toBe(opener)
    } finally {
      HTMLElement.prototype.focus = original
    }
  })

  it('Tab 在对话框里首尾相接；下面的侧栏和内容区 inert', () => {
    render(<StackedModals />)
    fireEvent.click(screen.getByRole('button', { name: '打开一层' }))
    const dialog = screen.getByRole('dialog', { name: '第一层' })
    const inner = within(dialog).getByRole('button', { name: '打开二层' })
    const last = within(dialog).getByRole('button', { name: '底栏按钮' })
    last.focus()
    key(last, 'Tab')
    expect(document.activeElement).toBe(inner)
    key(inner, 'Tab', { shiftKey: true })
    expect(document.activeElement).toBe(last)
    expect(screen.getByTestId('side').hasAttribute('inert')).toBe(true)
  })

  it('叠两层：Esc 一层层关，焦点各回各的触发控件；上层关掉后下层恢复可用', () => {
    render(<StackedModals />)
    fireEvent.click(screen.getByRole('button', { name: '打开一层' }))
    const first = screen.getByRole('dialog', { name: '第一层' })
    const trigger = within(first).getByRole('button', { name: '打开二层' })
    trigger.focus()
    fireEvent.click(trigger)
    const second = screen.getByRole('dialog', { name: '第二层' })
    expect(document.activeElement).toBe(within(second).getByLabelText('第二层输入'))
    expect(first.parentElement?.hasAttribute('inert')).toBe(true)
    key(document.activeElement ?? second, 'Escape')
    expect(screen.queryByRole('dialog', { name: '第二层' })).toBeNull()
    expect(screen.getByRole('dialog', { name: '第一层' })).toBe(first)
    expect(document.activeElement).toBe(trigger)
    expect(first.parentElement?.hasAttribute('inert')).toBe(false)
    key(trigger, 'Escape')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('dismissible 为 false 时 Esc 不关', () => {
    render(<StackedModals dismissible={false} />)
    fireEvent.click(screen.getByRole('button', { name: '打开一层' }))
    key(document.activeElement ?? document.body, 'Escape')
    expect(screen.getByRole('dialog', { name: '第一层' })).toBeTruthy()
  })

  it('Sheet 形态不画标题栏，点遮罩关闭；抽屉用 aside', () => {
    const onClose = vi.fn()
    const { container, rerender } = render(<Modal title="任务详情" hideHeader onClose={onClose}><div className="db-sheet-body">内容</div></Modal>)
    expect(container.querySelector('.db-sheet .db-sheet-body')).not.toBeNull()
    expect(container.querySelector('.db-modal-title')).toBeNull()
    expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy()
    fireEvent.click(container.querySelector('.db-backdrop') as Element)
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<Modal title="和教练聊" drawer onClose={onClose} footer={<button type="button">发送</button>}>正文</Modal>)
    expect(container.querySelector('aside.db-panel .db-panel-foot')).not.toBeNull()
  })
})

function PopoverCase({ onBack }: { onBack?: () => void }): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button">之前的按钮</button>
      <Popover
        open={open}
        onClose={() => { setOpen(false) }}
        {...(onBack === undefined ? {} : { onBack })}
        label="选项"
        trigger={<button type="button" aria-expanded={open} onClick={() => { setOpen(value => !value) }}>触发</button>}
      >
        <button type="button">甲</button>
        <button type="button">乙</button>
      </Popover>
      <button type="button">之后的按钮</button>
    </div>
  )
}

describe('Popover', () => {
  it('打开时焦点进浮层，Esc 关闭后焦点回到触发按钮', () => {
    render(<PopoverCase />)
    const trigger = screen.getByRole('button', { name: '触发' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '甲' }))
    key(document.activeElement ?? trigger, 'Escape')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('再点一次触发按钮关掉；点浮层外面关闭', () => {
    render(<PopoverCase />)
    const trigger = screen.getByRole('button', { name: '触发' })
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: '选项' })).toBeTruthy()
    // 点触发按钮：mousedown 不算点外面，click 负责关。
    fireEvent.mouseDown(trigger)
    fireEvent.click(trigger)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.mouseDown(screen.getByRole('button', { name: '之后的按钮' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Tab 走出最后一个控件，浮层关掉', () => {
    render(<PopoverCase />)
    fireEvent.click(screen.getByRole('button', { name: '触发' }))
    const last = screen.getByRole('button', { name: '乙' })
    last.focus()
    act(() => {
      screen.getByRole('button', { name: '之后的按钮' }).focus()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('给了 onBack 时 Esc 先退回上一层，不关浮层', () => {
    const onBack = vi.fn()
    render(<PopoverCase onBack={onBack} />)
    fireEvent.click(screen.getByRole('button', { name: '触发' }))
    key(screen.getByRole('button', { name: '甲' }), 'Escape')
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: '选项' })).toBeTruthy()
  })

  it('矩形锚定：没有触发按钮，关闭后焦点回到打开前拥有焦点的元素', () => {
    function Case(): ReactElement {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => { setOpen(true) }}>时间格</button>
          <AnchoredPopover open={open} onClose={() => { setOpen(false) }} label="快速新建" anchorRect={{ left: 10, top: 20, right: 60, bottom: 40 }}>
            <input aria-label="标题" />
          </AnchoredPopover>
        </div>
      )
    }
    render(<Case />)
    const cell = screen.getByRole('button', { name: '时间格' })
    cell.focus()
    fireEvent.click(cell)
    const dialog = screen.getByRole('dialog', { name: '快速新建' })
    expect(dialog.style.position).toBe('fixed')
    expect(document.activeElement).toBe(screen.getByLabelText('标题'))
    key(document.activeElement ?? dialog, 'Escape')
    expect(document.activeElement).toBe(cell)
  })
})

function MenuCase({ items, onClose = () => {} }: { items: MenuEntry[]; onClose?: () => void }): ReactElement {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button type="button" ref={trigger} onClick={(event) => { setAnchor({ rect: event.currentTarget.getBoundingClientRect() }) }}>更多</button>
      <button type="button">下一个</button>
      {anchor === null
        ? null
        : (
          <ContextMenu
            anchor={anchor}
            items={items}
            label="任务操作"
            triggerRef={trigger}
            onClose={() => { setAnchor(null); onClose() }}
          />
        )}
    </div>
  )
}

describe('ContextMenu', () => {
  const edit = vi.fn()
  const items: MenuEntry[] = [
    { key: 'edit', label: '编辑', onSelect: edit },
    { key: 'off', label: '不可用', disabled: true },
    { separator: true },
    {
      key: 'move',
      label: '移到项目',
      items: [{ key: 'a', label: '项目甲' }, { key: 'b', label: '项目乙' }],
    },
    { key: 'delete', label: '删除', danger: true },
  ]

  function names(): string[] {
    return screen.getAllByRole('menuitem').map(item => item.textContent ?? '')
  }

  it('焦点在第一项；↑↓ Home End 在可用项之间移动并跳过禁用项', () => {
    render(<MenuCase items={items} />)
    const trigger = screen.getByRole('button', { name: '更多' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(names()).toEqual(['编辑', '不可用', '移到项目', '删除'])
    const focused = (): string => document.activeElement?.textContent ?? ''
    const menu = screen.getByRole('menu', { name: '任务操作' })
    expect(focused()).toBe('编辑')
    key(document.activeElement ?? menu, 'ArrowDown')
    expect(focused()).toBe('移到项目')
    key(document.activeElement ?? menu, 'End')
    expect(focused()).toBe('删除')
    key(document.activeElement ?? menu, 'ArrowDown')
    expect(focused()).toBe('编辑')
    key(document.activeElement ?? menu, 'ArrowUp')
    expect(focused()).toBe('删除')
    key(document.activeElement ?? menu, 'Home')
    expect(focused()).toBe('编辑')
  })

  it('→ 打开子菜单并聚焦第一项，← 关子菜单回父项，Esc 先关子菜单再关菜单，焦点回到触发按钮', () => {
    render(<MenuCase items={items} />)
    const trigger = screen.getByRole('button', { name: '更多' })
    trigger.focus()
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: '任务操作' })
    key(document.activeElement ?? menu, 'ArrowDown')
    const parent = document.activeElement as HTMLElement
    expect(parent.getAttribute('aria-haspopup')).toBe('menu')
    key(parent, 'ArrowRight')
    const sub = screen.getByRole('menu', { name: '移到项目' })
    expect(document.activeElement).toBe(within(sub).getByRole('menuitem', { name: '项目甲' }))
    key(document.activeElement ?? sub, 'ArrowLeft')
    expect(screen.queryByRole('menu', { name: '移到项目' })).toBeNull()
    expect(document.activeElement).toBe(parent)
    key(parent, 'ArrowRight')
    key(document.activeElement ?? menu, 'Escape')
    expect(screen.queryByRole('menu', { name: '移到项目' })).toBeNull()
    expect(screen.getByRole('menu', { name: '任务操作' })).toBeTruthy()
    expect(document.activeElement).toBe(parent)
    key(parent, 'Escape')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('选中一项：焦点先回触发按钮，菜单关闭，再执行动作；禁用项点了不动', () => {
    const onClose = vi.fn()
    let focusAtSelect: Element | null = null
    edit.mockImplementation(() => {
      focusAtSelect = document.activeElement
    })
    render(<MenuCase items={items} onClose={onClose} />)
    const trigger = screen.getByRole('button', { name: '更多' })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: '不可用' }))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑' }))
    expect(edit).toHaveBeenCalledTimes(1)
    expect(focusAtSelect).toBe(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('⇧Tab 回到触发控件并关闭；点外面关闭', () => {
    render(<MenuCase items={items} />)
    const trigger = screen.getByRole('button', { name: '更多' })
    trigger.focus()
    fireEvent.click(trigger)
    key(document.activeElement ?? trigger, 'Tab', { shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    fireEvent.click(trigger)
    fireEvent.mouseDown(screen.getByRole('button', { name: '下一个' }))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('Tooltip', () => {
  it('提示出现前的点击、打字清掉待出现的计时（快速查找浮层不被提示盖住）', () => {
    vi.useFakeTimers()
    render(<Tooltip text="搜索" keys="⌘F"><input aria-label="找" /></Tooltip>)
    const input = screen.getByRole('textbox', { name: '找' })
    fireEvent.mouseEnter(input)
    act(() => {
      vi.advanceTimersByTime(80)
    })
    fireEvent.mouseDown(input)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseEnter(input)
    act(() => {
      vi.advanceTimersByTime(80)
    })
    fireEvent.keyDown(input, { key: 'a' })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    vi.useRealTimers()
  })

  it('键盘聚焦 500ms 后出现，失焦即消失；出现期间触发元素带 aria-describedby', () => {
    vi.useFakeTimers()
    // jsdom 里只有输入框的程序聚焦算 :focus-visible，按钮不算（Chromium 里键盘聚焦的按钮也算）。
    render(<Tooltip text="开始专注" keys="⇧⌘S"><input aria-label="开始" /></Tooltip>)
    const button = screen.getByRole('textbox', { name: '开始' })
    act(() => {
      button.focus()
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(500)
    })
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('开始专注')
    expect(tip.querySelector('.db-kbd')?.textContent).toBe('⇧⌘S')
    expect(button.getAttribute('aria-describedby')).toBe(tip.id)
    act(() => {
      button.blur()
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  it('悬停出现，Esc 收起', () => {
    vi.useFakeTimers()
    render(<Tooltip text="说明"><button type="button">按钮</button></Tooltip>)
    const button = screen.getByRole('button', { name: '按钮' })
    fireEvent.mouseEnter(button)
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByRole('tooltip')).toBeTruthy()
    key(document.body, 'Escape')
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

describe('展示类小构件', () => {
  it('Cite 的读屏名带状态，invalid 把编号换成「!」', () => {
    render(<><Cite n={2} label="记录 12-07 11:17" state="modified" /><Cite n={3} label="任务" state="invalid" /></>)
    expect(screen.getByRole('button', { name: '打开来源：记录 12-07 11:17（原文已改过）' }).getAttribute('data-state')).toBe('modified')
    expect(screen.getByRole('button', { name: '打开来源：任务（来源无效）' }).textContent).toBe('!')
  })

  it('TaskCheck：三态勾选，只读时是同形的 img', () => {
    const onToggle = vi.fn()
    const { rerender } = render(<TaskCheck status="doing" title="写周报" onToggle={onToggle} />)
    const box = screen.getByRole('checkbox', { name: '完成任务「写周报」 · 进行中' })
    expect(box.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(box)
    expect(onToggle).toHaveBeenCalledTimes(1)
    rerender(<TaskCheck status="done" title="写周报" readOnly />)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByRole('img', { name: '已完成' }).className).toContain('db-check')
  })

  it('PageHead：back 画「‹ 返回」；touchesCorner 控制 overlay 让位；column 控制栏', () => {
    const onBack = vi.fn()
    const { container, rerender } = render(<PageHead title="日历" back={{ to: '整理访谈纪要', onBack }} actions={<button type="button">新建</button>} column="doc" />)
    const header = container.querySelector('header') as HTMLElement
    expect(header.className).toContain('db-col-doc')
    expect(header.className).toContain('db-overlay-inset')
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(header.querySelector('.db-pagehead-actions')).not.toBeNull()
    rerender(<PageHead title="日历" touchesCorner={false} />)
    expect(container.querySelector('header')?.className).not.toContain('db-overlay-inset')
    expect(container.querySelector('header')?.className).not.toContain('db-col')
  })

  it('Highlight 在全角、大小写不同的原文上标出命中的字', () => {
    const { container } = render(<p><Highlight text="ＡＢＣ 评价标准 abc" terms={['abc', '评价']} /></p>)
    const marks = [...container.querySelectorAll('mark')].map(mark => mark.textContent)
    expect(marks).toEqual(['ＡＢＣ', '评价', 'abc'])
  })

  it('Glyph 的状态用 data 属性', () => {
    const { container } = render(<Glyph kind="actual" running />)
    expect(container.querySelector('.db-glyph-actual')?.hasAttribute('data-running')).toBe(true)
  })
})
