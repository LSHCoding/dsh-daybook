// @vitest-environment jsdom
// 浮层和菜单放不下时的竖直定位（spec 4.12）：选空间大的一侧、限制高度并在内部滚动、不盖住触发按钮；外面滚动时菜单关闭；选项多的选择器带搜索框。

import { useState, type ReactElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextMenu, type MenuEntry, type MenuRect } from '../../../src/app/renderer/ui/ContextMenu.tsx'
import { placeVertically, placeWithin } from '../../../src/app/renderer/ui/place.ts'
import { AnchoredPopover } from '../../../src/app/renderer/ui/Popover.tsx'
import { SelectButton } from '../../../src/app/renderer/ui/SelectButton.tsx'

const VIEWPORT = 800
/** 浮层内容的自然高度：jsdom 没有排版，用样式里的 maxHeight 模拟「被限制后的可见高度」，scrollHeight 始终是自然高度。 */
let natural = 1200
/** 右下角提示气泡区（.db-toasts）的矩形；null 时它没有尺寸（和没有气泡一样）。 */
let toastRect: { left: number; right: number; top: number; bottom: number } | null = null

beforeEach(() => {
  natural = 1200
  toastRect = null
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: VIEWPORT })
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('db-toasts') && toastRect !== null) {
      const { left, right, top, bottom } = toastRect
      return { left, right, top, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }
    }
    const panel = this.classList.contains('db-popover')
    const height = panel ? Math.min(natural, Number.parseFloat(this.style.maxHeight) || natural) : 0
    const width = panel ? 260 : 0
    return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) }
  })
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('db-popover') ? natural : 0
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const rectOf = (top: number, bottom: number): MenuRect => ({ left: 100, right: 160, top, bottom })

function longMenu(count: number): MenuEntry[] {
  return Array.from({ length: count }, (_, i) => ({ key: `p${i}`, label: `项目${i}` }))
}

describe('placeVertically', () => {
  it('放得下时不限高度：先下方，下方不够翻到上方', () => {
    expect(placeVertically(100, 130, 200, 800, 6)).toEqual({ top: 136, maxHeight: null })
    expect(placeVertically(600, 630, 200, 800, 6)).toEqual({ top: 394, maxHeight: null })
    expect(placeVertically(600, 630, 200, 800, 6, 'above')).toEqual({ top: 394, maxHeight: null })
  })

  it('两侧都放不下：取空间大的一侧，限制高度，不盖住锚点', () => {
    expect(placeVertically(100, 130, 1200, 800, 6)).toEqual({ top: 136, maxHeight: 656 })
    expect(placeVertically(700, 730, 1200, 800, 6)).toEqual({ top: 8, maxHeight: 686 })
  })

  it('placeWithin：夹进视口，比视口还高时限制高度', () => {
    expect(placeWithin(700, 200, 800)).toEqual({ top: 592, maxHeight: null })
    expect(placeWithin(100, 900, 800)).toEqual({ top: 8, maxHeight: 784 })
  })
})

function MenuCase({ anchor, count = 40 }: { anchor: { top: number; bottom: number }; count?: number }): ReactElement {
  const [open, setOpen] = useState(true)
  return open
    ? <ContextMenu anchor={{ rect: rectOf(anchor.top, anchor.bottom) }} items={longMenu(count)} label="项目筛选" onClose={() => { setOpen(false) }} />
    : <p>已关闭</p>
}

describe('ContextMenu 的竖直定位', () => {
  it('项目很多时限制高度并内部滚动：贴在触发按钮下方，不被夹到窗口顶端盖住按钮', () => {
    render(<MenuCase anchor={{ top: 100, bottom: 130 }} />)
    const menu = screen.getByRole('menu', { name: '项目筛选' })
    expect(menu.style.top).toBe('136px')
    expect(menu.style.maxHeight).toBe('656px')
    expect(menu.style.overflowY).toBe('auto')
  })

  it('触发按钮靠下时用上方的空间，菜单底边在按钮上方', () => {
    render(<MenuCase anchor={{ top: 700, bottom: 730 }} />)
    const menu = screen.getByRole('menu', { name: '项目筛选' })
    expect(menu.style.top).toBe('8px')
    expect(menu.style.maxHeight).toBe('686px')
    // 8 + 686 = 694，在按钮顶边 700 之上
    expect(8 + Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(700)
  })

  it('放得下的菜单不加高度限制', () => {
    natural = 120
    render(<MenuCase anchor={{ top: 100, bottom: 130 }} count={3} />)
    const menu = screen.getByRole('menu', { name: '项目筛选' })
    expect(menu.style.maxHeight).toBe('')
    expect(menu.style.overflowY).toBe('')
  })

  it('菜单外面的内容滚动时菜单关闭；菜单自己滚动不关', () => {
    render(<MenuCase anchor={{ top: 100, bottom: 130 }} />)
    fireEvent.scroll(screen.getByRole('menu', { name: '项目筛选' }))
    expect(screen.getByRole('menu', { name: '项目筛选' })).toBeTruthy()
    fireEvent.scroll(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('给了触发按钮时：滚的地方不含按钮就不关；窗口变高以后按新的高度再摆', () => {
    const close = vi.fn()
    const trigger = { current: null as HTMLButtonElement | null }
    render(
      <div data-testid="outer">
        <div data-testid="other" />
        <button type="button" ref={trigger}>选模型</button>
        <ContextMenu anchor={{ rect: rectOf(20, 40) }} triggerRef={trigger} items={[...longMenu(3), { note: '下一句起用' }]} label="选模型" onClose={close} />
      </div>,
    )
    const menu = screen.getByRole('menu', { name: '选模型' })
    expect(menu.style.maxHeight).toBe(`${VIEWPORT - 8 - 46}px`)
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 1600 })
    fireEvent(window, new Event('resize'))
    expect(menu.style.maxHeight).toBe('')
    // 说明小字不是选项，方向键跳过它
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement?.textContent).toBe('项目2')
    fireEvent.scroll(screen.getByTestId('other'))
    expect(close).not.toHaveBeenCalled()
    fireEvent.scroll(screen.getByTestId('outer'))
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('子菜单用视口坐标（fixed），上级菜单滚动时跟着父项重新摆放', () => {
    const items: MenuEntry[] = [{ key: 'move', label: '移到项目', items: [{ key: 'a', label: '项目甲' }] }, ...longMenu(3)]
    render(<ContextMenu anchor={{ rect: rectOf(100, 130) }} items={items} label="任务操作" onClose={() => {}} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '移到项目' }))
    const sub = screen.getByRole('menu', { name: '移到项目' })
    expect(sub.style.position).toBe('fixed')
    expect(sub.style.left).toMatch(/px$/)
  })
})

describe('Popover 的竖直定位', () => {
  it('内容比两侧空间都高：限制高度、内部滚动，贴在锚点下方', () => {
    render(
      <AnchoredPopover open onClose={() => {}} label="选择" anchorRect={rectOf(100, 130)}>
        <p>很长的内容</p>
      </AnchoredPopover>,
    )
    const panel = screen.getByRole('dialog', { name: '选择' })
    expect(panel.style.top).toBe('136px')
    expect(panel.style.maxHeight).toBe('656px')
    expect(panel.style.overflowY).toBe('auto')
  })
})

describe('SelectButton 的选项很多时', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ value: `v${i}`, label: `项目${i}` }))

  it('超过 10 项自动带搜索框，不是整张长列表', () => {
    render(<SelectButton label="范围" value="v0" options={many} onChange={() => {}} />)
    fireEvent.click(screen.getByRole('combobox', { name: '范围' }))
    // 搜索框和触发按钮都是 combobox；选项在带搜索的选择器里，不在 SelectButton 自己的 listbox 里
    expect(screen.getAllByRole('combobox').length).toBeGreaterThan(1)
    expect(document.querySelector('.db-chooser-list')).not.toBeNull()
  })

  it('10 项以内仍是普通列表', () => {
    render(<SelectButton label="范围" value="v0" options={many.slice(0, 10)} onChange={() => {}} />)
    fireEvent.click(screen.getByRole('combobox', { name: '范围' }))
    expect(screen.getByRole('listbox', { name: '范围' })).toBeTruthy()
  })
})

describe('Popover 避开右下角的提示气泡', () => {
  function Case({ left }: { left: number }): ReactElement {
    return (
      <>
        <div className="db-toasts"><span>已安排 12-18 周五 22:30–23:30 撤销</span></div>
        <AnchoredPopover open onClose={() => {}} anchorRect={{ left, right: left + 100, top: 740, bottom: 780 }} floating="right" label="块详情">
          <button type="button">移除时间块…</button>
        </AnchoredPopover>
      </>
    )
  }

  it('浮层和气泡区有交集时，浮层上移到气泡上方', () => {
    natural = 200
    toastRect = { left: 1000, right: 1260, top: 720, bottom: 780 }
    render(<Case left={900} />)
    const panel = screen.getByRole('dialog', { name: '块详情' })
    // 气泡顶 720，留 6px 间隙：浮层底边不能越过 714
    expect(Number.parseFloat(panel.style.top) + 200).toBeLessThanOrEqual(714)
  })

  it('横向没有交集时不动', () => {
    natural = 200
    toastRect = { left: 1000, right: 1260, top: 720, bottom: 780 }
    render(<Case left={100} />)
    expect(screen.getByRole('dialog', { name: '块详情' }).style.top).toBe('592px')
  })
})
