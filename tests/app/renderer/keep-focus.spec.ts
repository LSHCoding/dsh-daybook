// @vitest-environment jsdom
// 窗口隐藏后再显示时，macOS 自动聚焦页面里第一个控件（实机确认）：焦点要留在原来的地方，页面也不该收到这次聚焦。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keepFocusOnShow } from '../../../src/app/renderer/ui/focus.ts'

let stop: () => void
let state: DocumentVisibilityState
const seen = vi.fn()

function setVisible(next: DocumentVisibilityState): void {
  state = next
  document.dispatchEvent(new Event('visibilitychange'))
}

/**
 * 隐藏再显示，然后系统自动聚焦第一个控件。实机的顺序：visibilitychange → activeElement 变成第一个控件（页面还没有焦点，不发事件）
 * → 窗口 focus → 控件的 focusin。
 */
function hideAndShow(): void {
  setVisible('hidden')
  setVisible('visible')
  window.addEventListener('focusin', (event) => { event.stopImmediatePropagation() }, { capture: true, once: true })
  first().focus()
  window.dispatchEvent(new FocusEvent('focus'))
  first().dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
}

beforeEach(() => {
  vi.useFakeTimers()
  state = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state)
  document.body.innerHTML = '<input id="first"><textarea id="writing"></textarea>'
  document.body.addEventListener('focusin', seen)
  stop = keepFocusOnShow()
})

afterEach(() => {
  stop()
  document.body.removeEventListener('focusin', seen)
  seen.mockClear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const first = (): HTMLElement => document.querySelector<HTMLElement>('#first')!
const writing = (): HTMLElement => document.querySelector<HTMLElement>('#writing')!

describe('keepFocusOnShow', () => {
  it('drops the automatic focus when nothing was focused before', () => {
    hideAndShow()
    expect(document.activeElement).toBe(document.body)
    expect(seen).not.toHaveBeenCalled()
  })

  it('returns the focus to the element that had it', () => {
    writing().focus()
    seen.mockClear()
    hideAndShow()
    expect(document.activeElement).toBe(writing())
    expect(seen.mock.calls.map(([event]) => (event as FocusEvent).target)).toEqual([writing()])
  })

  it('leaves later focus changes and windows that were never hidden alone', () => {
    hideAndShow()
    first().focus()
    expect(document.activeElement).toBe(first())
    first().blur()
    window.dispatchEvent(new FocusEvent('focus'))
    first().focus()
    expect(document.activeElement).toBe(first())
  })

  it('keeps the focus in a dialog that opened before the window came to the front', () => {
    setVisible('hidden')
    setVisible('visible')
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"><button id="ok"></button></div>')
    window.dispatchEvent(new FocusEvent('focus'))
    const ok = document.querySelector<HTMLElement>('#ok')!
    ok.focus()
    expect(document.activeElement).toBe(ok)
  })

  it('stops waiting when no automatic focus follows', () => {
    setVisible('hidden')
    setVisible('visible')
    window.dispatchEvent(new FocusEvent('focus'))
    vi.advanceTimersByTime(200)
    first().focus()
    expect(document.activeElement).toBe(first())
  })
})
