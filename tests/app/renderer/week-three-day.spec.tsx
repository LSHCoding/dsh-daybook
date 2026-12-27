// @vitest-environment jsdom
// 3 天视图（今天、明天、后天）和接在蓝线左端的当前时间小牌。NOW 是 2026-11-11（周三）10:00。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, within } from '@testing-library/react'
import { parseUiPage } from '../../../src/app/main/prefs.ts'
import { at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, settle, trapUnhandled } from './helpers.tsx'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  checkUnhandled()
})

const pageHead = (): HTMLElement => document.querySelector<HTMLElement>('.db-pagehead')!
const columns = (): Array<string | undefined> => [...document.querySelectorAll<HTMLElement>('.db-week-col')].map(el => el.dataset.day)
const hourLabels = (): Array<string | null> => [...document.querySelectorAll('.db-hour-label')].map(el => el.textContent)

async function click(name: string): Promise<void> {
  fireEvent.click(within(pageHead()).getByRole('button', { name }))
  await settle()
}

async function press(key: string, code: string): Promise<void> {
  act(() => {
    fireEvent.keyDown(window, { key, code, metaKey: true })
  })
  await settle()
}

describe('3 天视图', () => {
  it('三列是今天、明天、后天，不受周起始影响；按钮翻 3 天，回到今天时不带 date', async () => {
    const bridge = mainBridge().handle('prefs.get', () => ok(prefs({ weekStart: 0 })))
    const { controller } = await mountMain(bridge, { name: 'week', days: 3 })
    expect(columns()).toEqual(['2026-11-11', '2026-11-12', '2026-11-13'])
    // V0.1.9：列数由时间格自己写（「今天」页也用它），不在页面外壳上
    expect(document.querySelector<HTMLElement>('.db-week-grid')!.style.getPropertyValue('--db-week-days')).toBe('3')
    expect(within(pageHead()).getByRole('heading', { name: '11 月 11 日 – 13 日' })).toBeTruthy()
    expect(pageHead().textContent).toContain('2026 · 第 46 周')
    expect(within(pageHead()).getByRole('button', { name: '3 天视图' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(pageHead()).getByRole('button', { name: '3 天视图' }).getAttribute('aria-keyshortcuts')).toBe('Meta+3')
    expect(bridge.callsTo('blocks.range').at(-1)).toEqual({ from: at('2026-11-11', '00:00'), to: at('2026-11-14', '00:00') })

    await click('后 3 天')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-14', days: 3 })
    expect(columns()).toEqual(['2026-11-14', '2026-11-15', '2026-11-16'])
    await click('前 3 天')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
    await click('前 3 天')
    expect(columns()).toEqual(['2026-11-08', '2026-11-09', '2026-11-10'])
    await click('今天')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
  })

  it('⌘3 进入，⌘] ⌘[ 翻 3 天，⌘T 回今天仍在 3 天视图；三个视图之间保留当前日期', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-18' })
    await press('3', 'Digit3')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18', days: 3 })
    await press(']', 'BracketRight')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-21', days: 3 })
    await press('[', 'BracketLeft')
    await press('1', 'Digit1')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18' })
    await click('3 天视图')
    await click('月视图')
    expect(controller.state.page).toEqual({ name: 'month', date: '2026-11-18' })
    await click('3 天视图')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-18', days: 3 })
    await press('t', 'KeyT')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
    // 起点是今天时切过去也不带 date
    await click('周视图')
    await click('3 天视图')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
  })

  it('本周里带着前几天的日期切进 3 天，从今天开始；已经在 3 天视图里按 ⌘3 不动', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: '2026-11-09' })
    await click('3 天视图')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
    await press('1', 'Digit1')
    controller.navigate({ name: 'week', date: '2026-11-09' })
    await press('3', 'Digit3')
    expect(controller.state.page).toEqual({ name: 'week', days: 3 })
    await click('后 3 天')
    await press('3', 'Digit3')
    expect(controller.state.page).toEqual({ name: 'week', date: '2026-11-14', days: 3 })
  })

  it('翻到别的三天时关掉块详情，正在填的表单留着', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', days: 3 })
    const draft = { kind: 'routine' as const, taskId: null, title: '写到一半', date: '2026-11-11', startMin: 600, endMin: 660, note: '' }
    act(() => {
      controller.openBlockForm(draft, null)
      controller.navigate({ name: 'week', date: '2026-11-12', days: 3 })
    })
    await settle()
    expect(controller.state.blockDialog?.mode).toBe('form')
  })

  it('从 3 天视图、月视图「在日历中查看」：换到周视图后新打开的详情留着；之前就开着的照旧关掉', async () => {
    const blocks = [
      calendarBlock(block({ id: 'blk_a', taskId: 'tsk_a', startAt: at('2026-11-12', '09:00'), endAt: at('2026-11-12', '10:00') })),
      calendarBlock(block({ id: 'blk_b', taskId: 'tsk_b', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00') })),
    ]
    const { controller } = await mountMain(mainBridge().handle('blocks.range', () => ok({ blocks, dueTasks: [] })), { name: 'week', days: 3 })
    const view = async (id: string): Promise<void> => {
      act(() => {
        controller.jump({ name: 'week', date: '2026-11-12' }, '')
        controller.openBlockDetail(id)
      })
      await settle()
    }
    // 浮层开着时快捷键不翻页，这里直接换页
    const go = async (page: Parameters<typeof controller.navigate>[0]): Promise<void> => {
      act(() => {
        controller.navigate(page)
      })
      await settle()
    }
    await view('blk_a')
    expect(columns()).toHaveLength(7)
    expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_a' })
    expect(document.querySelector('.db-block-pop')).not.toBeNull()
    // 原来开着 a 的详情，跳转时换成 b
    await go({ name: 'week', days: 3 })
    expect(controller.state.blockDialog).toBeNull()
    act(() => {
      controller.openBlockDetail('blk_a')
    })
    await settle()
    await view('blk_b')
    expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_b' })
    // 月视图：跳走时新打开的留着，只翻月时关掉
    await go({ name: 'month', date: '2026-11-12' })
    expect(controller.state.blockDialog).toBeNull()
    await view('blk_a')
    expect(controller.state.blockDialog).toEqual({ mode: 'detail', id: 'blk_a' })
    await go({ name: 'month', date: '2026-11-12' })
    act(() => {
      controller.openBlockDetail('blk_a')
    })
    await settle()
    await go({ name: 'month', date: '2026-12-01' })
    expect(controller.state.blockDialog).toBeNull()
  })

  it('月视图页头的补充文字和周视图一样，放不下时整段收起，不把右边的按钮挤出窗口', async () => {
    await mountMain(mainBridge(), { name: 'month', date: '2026-12-01' })
    expect(document.querySelector('.db-week-title .db-pagehead-title')?.textContent).toBe('2026 年 12 月')
    expect(document.querySelector('.db-week-title .db-pagehead-sub')).not.toBeNull()
  })

  it('快速新建开着时过了午夜先不换天，关掉后才从新的今天开始', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', days: 3 })
    await press('n', 'KeyN')
    expect(document.querySelector('.db-popover')).not.toBeNull()
    act(() => {
      controller.store.update(state => ({ ...state, today: '2026-11-12' }))
    })
    await settle()
    expect(document.querySelector('.db-popover')).not.toBeNull()
    expect(columns()[0]).toBe('2026-11-11')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(columns()[0]).toBe('2026-11-12')
  })

  it('上次停在 3 天视图时能读回来；days 只认 3', async () => {
    expect(parseUiPage({ name: 'week', days: 3 })).toEqual({ name: 'week', days: 3 })
    expect(parseUiPage({ name: 'week', days: 7 })).toBeNull()
    await mountMain(mainBridge().handle('prefs.get', () => ok(prefs({ lastPage: { name: 'week', days: 3 } }))))
    expect(columns()).toHaveLength(3)
  })
})

describe('当前时间小牌', () => {
  it('在今天那一列的时间线上，刻度栏里不再写当前时间；今天不是第一列时整点照画', async () => {
    await mountMain(mainBridge(), { name: 'week', date: '2026-11-11' }, { now: () => at('2026-11-11', '10:05') })
    const line = document.querySelector('.db-week-col[data-day="2026-11-11"] .db-now')!
    expect(line.getAttribute('aria-label')).toBe('当前时间 10:05')
    expect(line.querySelector('.db-now-chip')?.textContent).toBe('10:05')
    expect(hourLabels()).not.toContain('10:05')
    expect(hourLabels()).toContain('10:00')
  })

  it('今天是第一列时，离小牌不到 15px 的整点刻度让位', async () => {
    await mountMain(mainBridge(), { name: 'week', days: 3 }, { now: () => at('2026-11-11', '10:18') })
    expect(hourLabels()).not.toContain('10:00')
    expect(hourLabels()).toContain('11:00')
    cleanup()
    // 10:19 离 10:00 有 15.2px，不再叠字
    await mountMain(mainBridge(), { name: 'week', days: 3 }, { now: () => at('2026-11-11', '10:19') })
    expect(hourLabels()).toContain('10:00')
  })
})
