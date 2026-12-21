// @vitest-environment jsdom
// 可拖动调宽的 hook：方向、上下限、方向键、双击、存储读写与异常、右键不拖。
import { useRef, type ReactElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useResizableWidth } from '../../../src/app/renderer/ui/use-resizable-width.ts'
import { installDomStubs, resetLocalStorage } from './helpers.tsx'

const KEY = 'test.width'

function Probe({ direction }: { direction: 1 | -1 }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const resize = useResizableWidth({ storageKey: KEY, defaultWidth: 300, min: 200, max: 400, direction, measureRef: ref })
  return (
    <div ref={ref}>
      <div role="separator" aria-valuenow={resize.value} data-width={resize.width ?? ''} {...resize.handleProps} />
    </div>
  )
}

const handle = (): HTMLElement => screen.getByRole('separator')

beforeAll(() => {
  installDomStubs()
  // jsdom 没有指针捕获
  HTMLElement.prototype.setPointerCapture = () => undefined
})
beforeEach(() => {
  resetLocalStorage()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useResizableWidth', () => {
  it('没拖过：width 为空、value 是默认值、不写存储', () => {
    render(<Probe direction={1} />)
    expect(handle().dataset.width).toBe('')
    expect(handle().getAttribute('aria-valuenow')).toBe('300')
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('direction=1：向右拖变宽，夹在上下限内，松手才写存储', () => {
    render(<Probe direction={1} />)
    fireEvent.pointerDown(handle(), { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle(), { clientX: 150, pointerId: 1 })
    expect(handle().getAttribute('aria-valuenow')).toBe('350')
    expect(localStorage.getItem(KEY)).toBeNull()
    fireEvent.pointerMove(handle(), { clientX: 900, pointerId: 1 })
    expect(handle().getAttribute('aria-valuenow')).toBe('400')
    fireEvent.pointerMove(handle(), { clientX: -900, pointerId: 1 })
    expect(handle().getAttribute('aria-valuenow')).toBe('200')
    fireEvent.pointerUp(handle(), { pointerId: 1 })
    expect(localStorage.getItem(KEY)).toBe('200')
  })

  it('direction=-1：向左拖变宽；pointercancel 同样落存储', () => {
    render(<Probe direction={-1} />)
    fireEvent.pointerDown(handle(), { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle(), { clientX: 60, pointerId: 1 })
    expect(handle().getAttribute('aria-valuenow')).toBe('340')
    fireEvent.pointerCancel(handle(), { pointerId: 1 })
    expect(localStorage.getItem(KEY)).toBe('340')
    // 拖动已结束，再移动不改宽度
    fireEvent.pointerMove(handle(), { clientX: 0, pointerId: 1 })
    expect(handle().getAttribute('aria-valuenow')).toBe('340')
  })

  it('右键按下不开始拖动', () => {
    render(<Probe direction={1} />)
    fireEvent.pointerDown(handle(), { button: 2, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle(), { clientX: 200, pointerId: 1 })
    fireEvent.pointerUp(handle(), { pointerId: 1 })
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(handle().getAttribute('aria-valuenow')).toBe('300')
  })

  it('方向键 ±16：direction=1 时右键变宽，direction=-1 时左键变宽；到上下限停住并写存储', () => {
    const view = render(<Probe direction={1} />)
    fireEvent.keyDown(handle(), { key: 'ArrowRight' })
    expect(handle().getAttribute('aria-valuenow')).toBe('316')
    expect(localStorage.getItem(KEY)).toBe('316')
    fireEvent.keyDown(handle(), { key: 'ArrowUp' })
    expect(handle().getAttribute('aria-valuenow')).toBe('316')
    view.unmount()
    localStorage.clear()
    render(<Probe direction={-1} />)
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' })
    expect(handle().getAttribute('aria-valuenow')).toBe('316')
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(handle(), { key: 'ArrowLeft' })
    expect(handle().getAttribute('aria-valuenow')).toBe('400')
    for (let i = 0; i < 20; i += 1) fireEvent.keyDown(handle(), { key: 'ArrowRight' })
    expect(handle().getAttribute('aria-valuenow')).toBe('200')
  })

  it('窗口压窄后（实测宽度小于记住的值）：往加宽方向按不把记住的值改小，往变窄方向按以实测宽度为准；aria-valuenow 报实测宽度', () => {
    localStorage.setItem(KEY, '380')
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300)
    class FakeObserver {
      constructor(private readonly callback: () => void) {}
      observe(): void {
        this.callback()
      }
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeObserver)
    try {
      render(<Probe direction={1} />)
      expect(handle().getAttribute('aria-valuenow')).toBe('300')
      fireEvent.keyDown(handle(), { key: 'ArrowRight' })
      expect(localStorage.getItem(KEY)).toBe('396')
      fireEvent.keyDown(handle(), { key: 'ArrowLeft' })
      expect(localStorage.getItem(KEY)).toBe('284')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('双击恢复默认并清掉存储', () => {
    render(<Probe direction={1} />)
    fireEvent.keyDown(handle(), { key: 'ArrowRight' })
    fireEvent.doubleClick(handle())
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(handle().dataset.width).toBe('')
  })

  it('存储里的合法值挂载时生效；非法值忽略', () => {
    localStorage.setItem(KEY, '350')
    render(<Probe direction={1} />)
    expect(handle().getAttribute('aria-valuenow')).toBe('350')
    cleanup()
    for (const bad of ['abc', '100', '9999', '']) {
      localStorage.setItem(KEY, bad)
      render(<Probe direction={1} />)
      expect(handle().getAttribute('aria-valuenow')).toBe('300')
      cleanup()
    }
  })

  it('存储读写抛错时不崩，本次拖动照常生效', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    // resetLocalStorage 换成了自制存储对象，上面的 spy 打不到它，直接替换方法
    const storage = localStorage
    storage.getItem = () => {
      throw new Error('denied')
    }
    storage.setItem = () => {
      throw new Error('denied')
    }
    render(<Probe direction={1} />)
    expect(handle().getAttribute('aria-valuenow')).toBe('300')
    fireEvent.keyDown(handle(), { key: 'ArrowRight' })
    expect(handle().getAttribute('aria-valuenow')).toBe('316')
  })
})
