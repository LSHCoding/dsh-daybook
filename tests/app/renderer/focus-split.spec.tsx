// @vitest-environment jsdom
// 专注页左右两栏之间的分隔条：方向键 ±16px、下限 280、双击恢复默认、宽度记在 localStorage（非法值当没有）。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, resetLocalStorage, settle, trapUnhandled } from './helpers.tsx'

const KEY = 'daybook.focusStageWidth'
let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
  // 换上内存存储（Node 自带的 localStorage 残缺）；挂载时用 'keep'，别让 mountMain 再换掉
  resetLocalStorage()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  checkUnhandled()
})

async function open(): Promise<{ split: HTMLElement; page: HTMLElement }> {
  const bridge = mainBridge()
    .handle('focus.listItems', () => ok([]))
    .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
    .handle('focus.history', () => ok({ items: [], next: null }))
  await mountMain(bridge, { name: 'focus' }, { todoOpen: 'keep' })
  await settle()
  const split = screen.getByRole('separator', { name: '调整左栏宽度' })
  return { split, page: split.parentElement as HTMLElement }
}

describe('专注页：左栏宽度分隔条', () => {
  it('没拖过：不写存储也不写内联变量；方向键每次 ±16px 并写入存储', async () => {
    const { split, page } = await open()
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(page.style.getPropertyValue('--db-focus-stage-width')).toBe('')
    expect(split.getAttribute('aria-valuemin')).toBe('280')
    fireEvent.keyDown(split, { key: 'ArrowRight' })
    expect(split.getAttribute('aria-valuenow')).toBe('400')
    expect(localStorage.getItem(KEY)).toBe('400')
    expect(page.style.getPropertyValue('--db-focus-stage-width')).toBe('400px')
    fireEvent.keyDown(split, { key: 'ArrowLeft' })
    fireEvent.keyDown(split, { key: 'ArrowLeft' })
    expect(split.getAttribute('aria-valuenow')).toBe('368')
  })

  it('左栏不小于 280px', async () => {
    localStorage.setItem(KEY, '284')
    const { split } = await open()
    fireEvent.keyDown(split, { key: 'ArrowLeft' })
    expect(split.getAttribute('aria-valuenow')).toBe('280')
    fireEvent.keyDown(split, { key: 'ArrowLeft' })
    expect(split.getAttribute('aria-valuenow')).toBe('280')
  })

  it('双击恢复默认并清掉存储', async () => {
    const { split, page } = await open()
    fireEvent.keyDown(split, { key: 'ArrowRight' })
    fireEvent.doubleClick(split)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(page.style.getPropertyValue('--db-focus-stage-width')).toBe('')
    expect(split.getAttribute('aria-valuenow')).toBe('384')
  })

  it('存储里的合法值在挂载时生效', async () => {
    localStorage.setItem(KEY, '450')
    const { split, page } = await open()
    expect(split.getAttribute('aria-valuenow')).toBe('450')
    expect(page.style.getPropertyValue('--db-focus-stage-width')).toBe('450px')
  })

  it.each(['abc', '100', '9999', ''])('非法值 %j 被忽略', async (value) => {
    localStorage.setItem(KEY, value)
    const { split, page } = await open()
    expect(split.getAttribute('aria-valuenow')).toBe('384')
    expect(page.style.getPropertyValue('--db-focus-stage-width')).toBe('')
  })
})

describe('专注页：分隔条拖动', () => {
  it('右键按下不开始拖动：不写存储，宽度不变', async () => {
    const { split } = await open()
    fireEvent.pointerDown(split, { button: 2, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(split, { clientX: 200, pointerId: 1 })
    fireEvent.pointerUp(split, { button: 2, pointerId: 1 })
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(split.getAttribute('aria-valuenow')).toBe('384')
  })
})
