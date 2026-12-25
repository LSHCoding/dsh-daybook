// @vitest-environment jsdom
// 专注页的月视图（V0.1.7 样式 C）：切换数量、翻月、选中、键盘、空月份、刷新、跨午夜；格子里的数和当天合计；右栏专注记录的当天合计。
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, currentSession, disposeControllers, entry, entryView, fail, installDomStubs, mainBridge, mountMain, NOW, ok, prefs, session, settle,
  task, taskDetail, trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import type { FocusHistoryItem, FocusMonthDay } from '../../../src/shared/types.ts'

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
  vi.useRealTimers()
  vi.restoreAllMocks()
  checkUnhandled()
})

const MIN = 60_000
const HOUR = 60 * MIN

/** 一天的数据：专注各段的毫秒数、完成几个任务、写下几条想法。 */
function monthDay(date: string, focus: number[], tasks = 0, entries = 0): FocusMonthDay {
  return {
    date,
    focusMs: focus.reduce((sum, ms) => sum + ms, 0),
    sessions: focus.map((durationMs, i) => ({
      id: `wss_${date}_${i}`, taskId: null, taskTitle: null, focusTitle: `阅读 ${i + 1}`, startAt: at(date, '08:00') + i * HOUR, durationMs,
    })),
    tasks: Array.from({ length: tasks }, (_, i) => ({ id: `tsk_${date}_${i}`, title: `任务 ${i + 1}`, completedAt: at(date, '18:00') + i * MIN, source: 'user' })),
    entries: Array.from({ length: entries }, (_, i) => ({ id: `ent_${date}_${i}`, text: `想法 ${i + 1}`, recordedAt: at(date, '20:00') + i * MIN, sourceKind: 'user' })),
  }
}

/** 今天是 2026-11-11 周三。 */
const NOVEMBER = [
  monthDay('2026-11-02', [59 * MIN], 1, 4),
  monthDay('2026-11-03', [HOUR], 2),
  monthDay('2026-11-04', [HOUR, HOUR], 3),
  monthDay('2026-11-05', [4 * HOUR], 5),
  monthDay('2026-11-11', [50 * MIN, 45 * MIN], 1, 1),
]
const OCTOBER = [monthDay('2026-10-20', [30 * MIN]), monthDay('2026-10-28', [], 0, 1)]

function monthBridge(months: Record<string, FocusMonthDay[]> = { '2026-11': NOVEMBER, '2026-10': OCTOBER }): FakeBridge {
  return mainBridge()
    .handle('focus.listItems', () => ok([]))
    .handle('focus.overview', () => ok({ today: { count: 2, durationMs: 95 * MIN }, total: { count: 9, durationMs: 10 * HOUR } }))
    .handle('focus.history', () => ok({ items: [], next: null }))
    .handle('focus.month', ({ month }) => ok(months[month] ?? []))
}

const heat = (): HTMLElement => document.querySelector<HTMLElement>('.db-heat')!
const cell = (date: string): HTMLElement => heat().querySelector<HTMLElement>(`[data-date="${date}"]`)!
const head = (): string => heat().querySelector('.db-heat-head')!.textContent
/** 格子里日期下面的数；没写的是 undefined。 */
const value = (date: string): string | undefined => cell(date).querySelector('.db-heat-val')?.textContent
/** 选中那天的合计，一项一个。 */
const sum = (): string[] => [...heat().querySelector('.db-heat-sum')!.children].map(part => part.textContent)
const rows = (): string[] => [...heat().querySelectorAll('.db-heat-item')].map(row => row.getAttribute('aria-label') ?? '')
const selected = (): string[] => [...heat().querySelectorAll('[aria-selected="true"]')].map(item => item.getAttribute('data-date') ?? '')
const press = async (key: string): Promise<void> => {
  fireEvent.keyDown(document.activeElement!, { key })
  await settle()
}
const click = async (element: HTMLElement): Promise<void> => {
  fireEvent.click(element)
  await settle()
}
const button = (name: string): HTMLElement => within(heat()).getByRole('button', { name })

describe('月视图的格子', () => {
  it('四档按起点分，没有内容的是 0 档，还没到的只有细线，今天有标记；标题写累计', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    expect(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'].map(date => cell(date).dataset['level'])).toEqual(['0', '1', '2', '3', '4'])
    expect(cell('2026-11-12').dataset['level']).toBeUndefined()
    expect(cell('2026-11-12').dataset['future']).toBe('')
    expect(cell('2026-11-12').getAttribute('aria-label')).toBe('11 月 12 日 周四 · 还没到')
    expect(cell('2026-11-01').getAttribute('aria-label')).toBe('11 月 1 日 周日 · 没有专注')
    expect(cell('2026-11-11').getAttribute('aria-label')).toBe('今天 · 11 月 11 日 周三 · 专注 1 小时 35 分')
    expect(heat().querySelectorAll('[data-today]')).toHaveLength(1)
    expect(head()).toContain('2026 年 11 月')
    expect(head()).toContain('累计 9 小时 34 分')
  })

  it('切到任务数量、想法数量：档位、累计和提示跟着换', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    await click(button('任务数量'))
    expect(['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'].map(date => cell(date).dataset['level'])).toEqual(['1', '2', '3', '4'])
    expect(head()).toContain('累计 12 个')
    expect(cell('2026-11-05').getAttribute('aria-label')).toBe('11 月 5 日 周四 · 完成 5 个任务')
    await click(button('想法数量'))
    expect(cell('2026-11-02').dataset['level']).toBe('4')
    expect(cell('2026-11-03').getAttribute('aria-label')).toBe('11 月 3 日 周二 · 没有想法')
    expect(head()).toContain('累计 5 条')
    expect(within(heat()).getByRole('img', { name: /没有想法、1 条、2 条、3 条、4 条以上/ })).toBeTruthy()
    // 选中的日子和明细不变
    expect(selected()).toEqual(['2026-11-11'])
  })

  it('格子里写当天的数，跟着切换变；没有内容和还没到的日子只写日期', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    const dates = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-11', '2026-11-12']
    expect(dates.map(value)).toEqual([undefined, '59m', '1h', '1h 35m', undefined])
    expect(cell('2026-11-01').textContent).toBe('1')
    expect(cell('2026-11-02').textContent).toBe('259m')
    expect(cell('2026-11-12').textContent).toBe('12')
    await click(button('任务数量'))
    expect(dates.map(value)).toEqual([undefined, '1 个', '2 个', '1 个', undefined])
    await click(button('想法数量'))
    expect(dates.map(value)).toEqual([undefined, '4 条', undefined, '1 条', undefined])
  })

  it('专注不足一分钟：格子有颜色，不写「0m」', async () => {
    await mountMain(monthBridge({ '2026-11': [monthDay('2026-11-02', [MIN - 1]), monthDay('2026-11-03', [MIN])] }), { name: 'focus' })
    expect(['2026-11-02', '2026-11-03'].map(date => [cell(date).dataset['level'], value(date)])).toEqual([['1', undefined], ['1', '1m']])
  })

  it('时长写短写；超过 6 个字符的标上 data-long', async () => {
    const month = [45, 120, 319, 648].map((minutes, i) => monthDay(`2026-11-0${i + 1}`, [minutes * MIN], i === 0 ? 12 : 1))
    const long = (): Array<string | undefined> => month.filter(({ date }) => cell(date).querySelector('[data-long]') !== null).map(({ date }) => value(date))
    await mountMain(monthBridge({ '2026-11': month }), { name: 'focus' })
    expect(month.map(({ date }) => value(date))).toEqual(['45m', '2h', '5h 19m', '10h 48m'])
    expect(long()).toEqual(['10h 48m'])
    // 读屏和悬停提示仍写全称
    expect(cell('2026-11-03').getAttribute('aria-label')).toBe('11 月 3 日 周二 · 专注 5 小时 19 分')
    cleanup()
    await mountMain(monthBridge({ '2026-11': month }).handle('prefs.get', () => ok(prefs({ locale: 'en' }))), { name: 'focus' })
    expect(value('2026-11-03')).toBe('5h 19m')
    await click(button('Tasks'))
    expect(month.map(({ date }) => value(date))).toEqual(['12 tasks', '1 task', '1 task', '1 task'])
    expect(long()).toEqual(['12 tasks'])
  })

  it('跟着周起始排：周一开始时 11 月 1 日（周日）在第一行最后一格，周日开始时在第一格', async () => {
    const column = (): number => [...cell('2026-11-01').parentElement!.children].indexOf(cell('2026-11-01'))
    await mountMain(monthBridge(), { name: 'focus' })
    expect(column()).toBe(6)
    expect(heat().querySelectorAll('[role="row"]')).toHaveLength(7)
    cleanup()
    await mountMain(monthBridge().handle('prefs.get', () => ok(prefs({ weekStart: 0 }))), { name: 'focus' })
    expect(column()).toBe(0)
    expect(heat().querySelector('[role="columnheader"]')?.textContent).toBe('日')
    expect(heat().querySelectorAll('[role="row"]')).toHaveLength(6)
  })

  it('一次专注都没有时只有一行说明，不显示月视图', async () => {
    const bridge = monthBridge().handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
    await mountMain(bridge, { name: 'focus' })
    expect(document.querySelector('.db-heat')).toBeNull()
    expect(bridge.callsTo('focus.month')).toEqual([])
    expect(document.body.textContent).toContain('近 7 天还没有专注')
  })
})

describe('选中一天', () => {
  it('打开时选中今天；点别的日子，合计和明细换成那天的，为 0 的不写', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    expect(selected()).toEqual(['2026-11-11'])
    expect(sum()).toEqual(['今天 · 11 月 11 日', '1 小时 35 分 · 2 次', '完成 1 个任务', '写下 1 条想法'])
    expect(rows()).toEqual(['08:00 阅读 1 50 分', '09:00 阅读 2 45 分', '18:00 任务 1', '20:00 想法 1'])
    await click(cell('2026-11-04'))
    expect(selected()).toEqual(['2026-11-04'])
    expect(sum()).toEqual(['11 月 4 日 周三', '2 小时 · 2 次', '完成 3 个任务'])
    expect(rows()).toHaveLength(5)
    // 什么都没有的一天
    await click(cell('2026-11-08'))
    expect(sum()).toEqual(['11 月 8 日 周日'])
    expect(heat().textContent).toContain('这一天没有专注、任务和想法')
    // 还没到的日子点了不选
    await click(cell('2026-11-20'))
    expect(selected()).toEqual(['2026-11-08'])
  })

  it('专注行、任务行、想法行各自打开；AI 来源的带标记', async () => {
    const day = monthDay('2026-11-11', [10 * MIN, 20 * MIN, 30 * MIN], 2, 2)
    day.sessions[1] = { ...day.sessions[1]!, taskId: 'tsk_report', taskTitle: '准备报告', focusTitle: null }
    day.sessions[2] = { ...day.sessions[2]!, proposalId: 'prp_1' }
    day.tasks[1] = { ...day.tasks[1]!, source: 'ai' }
    day.entries[1] = { ...day.entries[1]!, sourceKind: 'ai_conversation' }
    const bridge = monthBridge({ '2026-11': [day] })
      .handle('sessions.detail', () => ok({ session: session({ id: day.sessions[0]!.id, taskId: null }), taskTitle: null, projectName: null, entries: [] }))
      .handle('tasks.detail', ({ id }) => ok(taskDetail(task({ id }))))
      .handle('entries.get', ({ id }) => ok(entryView(entry({ id }))))
    const { controller } = await mountMain(bridge, { name: 'focus' })
    const marked = [...heat().querySelectorAll('.db-heat-item')].filter(row => row.querySelector('.db-ai-mark') !== null)
    expect(marked.map(row => row.getAttribute('aria-label'))).toEqual(['10:00 阅读 3 AI 30 分', '18:01 任务 2 AI', '20:01 想法 2 AI'])

    await click(within(heat()).getByRole('button', { name: /阅读 1/ }))
    expect(controller.state.sessionRecord).toMatchObject({ id: day.sessions[0]!.id })
    act(() => {
      controller.closeSessionRecord()
    })
    await click(within(heat()).getByRole('button', { name: /准备报告/ }))
    expect(controller.state.taskDialog).toMatchObject({ id: 'tsk_report' })
    await click(within(heat()).getByRole('button', { name: /任务 1/ }))
    expect(controller.state.taskDialog).toMatchObject({ id: day.tasks[0]!.id })
    act(() => {
      controller.closeTaskDetails(day.tasks[0]!.id)
    })
    // 想法打开它所在的地方（这条没有归属，是收件箱），并高亮那一条，可以返回
    await click(within(heat()).getByRole('button', { name: /想法 1/ }))
    expect(controller.state.page.name).toBe('inbox')
    expect(controller.state.highlightEntry).toBe(day.entries[0]!.id)
    expect(controller.state.back).toHaveLength(1)
  })

  it('从旧月份的一条想法跳出去再返回：月份、选中的日子和数量都还在；从侧栏再进来时回到今天', async () => {
    const { controller } = await mountMain(monthBridge().handle('entries.get', ({ id }) => ok(entryView(entry({ id })))).handle('entries.inbox', () => ok([])), { name: 'focus' })
    await click(button('想法数量'))
    await click(button('上一月'))
    await click(cell('2026-10-20'))
    await click(cell('2026-10-28'))
    await click(within(heat()).getByRole('button', { name: /想法 1/ }))
    expect(controller.state.page.name).toBe('inbox')
    act(() => {
      controller.goBack()
    })
    await settle()
    expect(head()).toContain('2026 年 10 月')
    expect(selected()).toEqual(['2026-10-28'])
    expect(button('想法数量').getAttribute('aria-pressed')).toBe('true')

    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    act(() => {
      controller.navigate({ name: 'focus' })
    })
    await settle()
    expect(head()).toContain('2026 年 11 月')
    expect(selected()).toEqual(['2026-11-11'])
  })
})

describe('翻月', () => {
  it('上一月选中最近一个有内容的日子，不能翻到未来，离开本月后有「回到本月」', async () => {
    const { bridge } = await mountMain(monthBridge(), { name: 'focus' })
    expect(within(heat()).queryByRole('button', { name: '回到本月' })).toBeNull()
    expect(button('下一月').getAttribute('aria-disabled')).toBe('true')
    await click(button('下一月'))
    expect(head()).toContain('2026 年 11 月')

    await click(cell('2026-11-04'))
    await click(button('上一月'))
    expect(head()).toContain('2026 年 10 月')
    expect(head()).toContain('累计 30 分')
    expect(selected()).toEqual(['2026-10-28'])
    expect(sum()).toEqual(['10 月 28 日 周三', '写下 1 条想法'])
    expect(button('下一月').getAttribute('aria-disabled')).toBeNull()

    act(() => {
      button('回到本月').focus()
    })
    await click(button('回到本月'))
    expect(head()).toContain('2026 年 11 月')
    expect(selected()).toEqual(['2026-11-11'])
    // 按钮没了，焦点留在旁边的翻月按钮上
    expect(document.activeElement).toBe(button('上一月'))
    expect(bridge.callsTo('focus.month').map(params => params.month)).toEqual(['2026-11', '2026-10', '2026-11'])
  })

  it('空月份：不选任何一天，写「这个月没有专注、任务和想法」；点一天仍能选', async () => {
    await mountMain(monthBridge({ '2026-11': NOVEMBER }), { name: 'focus' })
    const live = heat().querySelector('.db-heat-sum')!
    await click(button('上一月'))
    expect(head()).toContain('没有专注')
    expect(selected()).toEqual([])
    expect(sum()).toEqual(['这个月没有专注、任务和想法'])
    expect(rows()).toEqual([])
    // 还是原来那一行，整行一起念；换成新插入的元素读屏就不念了
    expect(heat().querySelector('.db-heat-sum')).toBe(live)
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.getAttribute('aria-atomic')).toBe('true')
    // 没有选中的日子时 Tab 停在月末那天
    expect(cell('2026-10-31').tabIndex).toBe(0)
    await click(cell('2026-10-05'))
    expect(selected()).toEqual(['2026-10-05'])
    expect(heat().textContent).toContain('这一天没有专注、任务和想法')
  })

  it('新的月份还没读到时留着原来的月份，不闪空格子；读失败写明原因，格子还在', async () => {
    let release: (() => void) | null = null
    const bridge = monthBridge().handle('focus.month', ({ month }) => {
      if (month === '2026-11') return ok(NOVEMBER)
      if (month === '2026-09') return fail('daybook/internal')
      return new Promise((resolve) => {
        release = () => {
          resolve(ok(OCTOBER))
        }
      })
    })
    await mountMain(bridge, { name: 'focus' })
    await click(button('上一月'))
    expect(head()).toContain('2026 年 11 月')
    expect(cell('2026-11-05').dataset['level']).toBe('4')
    release!()
    await settle()
    expect(head()).toContain('2026 年 10 月')
    await click(button('上一月'))
    expect(within(heat()).getByRole('alert').textContent).toContain('加载失败')
    expect(cell('2026-10-28')).toBeTruthy()
  })
})

describe('键盘', () => {
  it('只有一个 Tab 停点；方向键、Home / End 只移动焦点，回车才选中', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    const stops = (): string[] => [...heat().querySelectorAll<HTMLElement>('.db-heat-day[tabindex="0"]')].map(item => item.dataset['date'] ?? '')
    expect(within(heat()).getByRole('grid', { name: '2026 年 11 月每天的专注时长' })).toBeTruthy()
    expect(stops()).toEqual(['2026-11-11'])
    act(() => {
      cell('2026-11-11').focus()
    })
    const walk: Array<[string, string]> = [
      ['ArrowLeft', '2026-11-10'], ['ArrowUp', '2026-11-03'], ['Home', '2026-11-02'], ['End', '2026-11-08'], ['ArrowDown', '2026-11-15'],
      ['ArrowRight', '2026-11-16'],
    ]
    for (const [key, date] of walk) {
      await press(key)
      expect(document.activeElement).toBe(cell(date))
      expect(stops()).toEqual([date])
    }
    expect(selected()).toEqual(['2026-11-11'])
    // 月初那一周的头是 1 号，不走出这个月
    await click(cell('2026-11-04'))
    act(() => {
      cell('2026-11-01').focus()
    })
    await press('Home')
    expect(document.activeElement).toBe(cell('2026-11-01'))
    // 格子是按钮，回车就是点它
    await click(document.activeElement as HTMLElement)
    expect(selected()).toEqual(['2026-11-01'])
  })

  it('走出这个月、PageUp / PageDown 翻月，焦点跟过去；不走到未来的月份', async () => {
    await mountMain(monthBridge(), { name: 'focus' })
    act(() => {
      cell('2026-11-01').focus()
    })
    await press('ArrowLeft')
    expect(head()).toContain('2026 年 10 月')
    expect(document.activeElement).toBe(cell('2026-10-31'))
    expect(selected()).toEqual(['2026-10-28'])
    await press('PageDown')
    expect(document.activeElement).toBe(cell('2026-11-30'))
    await press('ArrowRight')
    await press('PageDown')
    expect(document.activeElement).toBe(cell('2026-11-30'))
    expect(head()).toContain('2026 年 11 月')
    await press('PageUp')
    expect(document.activeElement).toBe(cell('2026-10-30'))
  })
})

describe('刷新', () => {
  it('专注、任务、想法变了自动重读，选中的日子不丢', async () => {
    const months: Record<string, FocusMonthDay[]> = { '2026-11': NOVEMBER }
    const { bridge, controller } = await mountMain(monthBridge(months), { name: 'focus' })
    await click(cell('2026-11-04'))
    const before = bridge.callsTo('focus.month').length
    months['2026-11'] = [monthDay('2026-11-04', [10 * MIN], 0, 2)]
    for (const kind of ['sessions', 'tasks', 'entries'] as const) {
      act(() => {
        controller.bump([kind])
      })
      await settle()
    }
    expect(bridge.callsTo('focus.month')).toHaveLength(before + 3)
    expect(selected()).toEqual(['2026-11-04'])
    expect(sum()).toContain('10 分 · 1 次')
    act(() => {
      controller.bump(['proposals'])
    })
    await settle()
    expect(bridge.callsTo('focus.month')).toHaveLength(before + 3)
  })

  it('正在计时时每 30 秒重读一次、今天的合计不逐次念，暂停时不读', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const live = session({ taskId: null, status: 'running', startedAt: NOW - 5 * MIN, endedAt: null, lastActivityAt: NOW, intervals: [{ startAt: NOW - 5 * MIN, endAt: null }] })
    let current = currentSession(live)
    const { bridge, controller } = await mountMain(monthBridge().handle('sessions.current', () => ok(current)), { name: 'focus' })
    const count = (): number => bridge.callsTo('focus.month').length
    const announce = (): string | null => heat().querySelector('.db-heat-sum')!.getAttribute('aria-live')
    // 今天的时长每分钟都变，读屏不逐次念；看别的日子时照常念
    expect(announce()).toBe('off')
    await click(cell('2026-11-04'))
    expect(announce()).toBe('polite')
    await click(cell('2026-11-11'))
    const before = count()
    await act(async () => {
      vi.advanceTimersByTime(30_000)
    })
    await settle()
    expect(count()).toBe(before + 1)
    current = currentSession({ ...live, status: 'paused' })
    await act(async () => {
      await controller.refreshCurrent()
    })
    expect(announce()).toBe('polite')
    const paused = count()
    await act(async () => {
      vi.advanceTimersByTime(60_000)
    })
    await settle()
    expect(count()).toBe(paused)
  })

  it('跨过午夜：今天的标记和默认选中的日子跟着换，点选过的日子不动；月底跨到下个月', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let now = at('2026-11-29', '23:59')
    const tick = async (date: string): Promise<void> => {
      now = at(date, '00:00')
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      await settle()
    }
    await mountMain(monthBridge(), { name: 'focus' }, { now: () => now })
    expect(selected()).toEqual(['2026-11-29'])
    await tick('2026-11-30')
    expect(heat().querySelector('[data-today]')?.getAttribute('data-date')).toBe('2026-11-30')
    expect(selected()).toEqual(['2026-11-30'])
    await tick('2026-12-01')
    expect(head()).toContain('2026 年 12 月')
    expect(selected()).toEqual(['2026-12-01'])
    await click(button('上一月'))
    await click(cell('2026-11-05'))
    await tick('2026-12-02')
    expect(head()).toContain('2026 年 11 月')
    expect(selected()).toEqual(['2026-11-05'])
  })
})

describe('样式（jsdom 不加载 CSS，直接核对源文件）', () => {
  const css = readFileSync('src/app/renderer/styles/screens.css', 'utf8')
  /** 某一档 @container 的内容。 */
  const tier = (query: string): string => css.split(`@container heat (${query}) {\n`)[1]?.split('\n}')[0] ?? ''

  it('七列等宽占满整行；378px 起写数，500px 起再大一号，长的数在窄格子里小一号', () => {
    expect(css).toMatch(/\.db-heat-grid \{ --size: 28px;[^}]*grid-template-columns: repeat\(7, minmax\(0, 1fr\)\)/)
    expect(css).toMatch(/\.db-heat-val \{ display: none;/)
    expect(tier('min-width: 378px')).toContain('--size: 40px')
    expect(tier('min-width: 378px')).toContain('.db-heat-val { display: block; }')
    expect(tier('min-width: 500px')).toContain('--size: 44px')
    expect(tier('min-width: 500px')).toContain('.db-heat-val { font-size: var(--db-fs-caption); line-height: 16px; }')
    expect(tier('max-width: 499.98px')).toContain('.db-heat-val[data-long] { font-size: 10px; letter-spacing: -0.2px; }')
  })

  it('按热力图自己的宽度分档；合计占满一整行，不挤进明细左边的窄列', () => {
    expect(css).toMatch(/\.db-heat \{[^}]*container: heat \/ inline-size/)
    expect(css).toMatch(/\.db-heat-detail > :is\(\.db-heat-sum, \.db-heat-none\) \{ grid-column: 1 \/ -1; \}/)
  })

  it('今天的格子不裁，右上角的蓝点才完整', () => {
    expect(css).toMatch(/\.db-heat-day\[data-today\] \{ overflow: visible;/)
  })
})

describe('右侧专注记录的当天合计', () => {
  const item = (id: string, date: string, durationMs: number): FocusHistoryItem => ({
    id, startedAt: at(date, '09:00'), endedAt: at(date, '09:00') + durationMs, durationMs, status: 'ended', taskId: null, taskTitle: null,
    blockId: null, focusTitle: id, reconcilePending: false,
  })
  const metas = (): Array<string | undefined> => [...document.querySelectorAll('.db-log-day')].map(day => day.querySelector('.db-section-meta')?.textContent)

  it('还有更早的没载入时，最老那天不写合计；载入完整后再写', async () => {
    const next = { id: 'b', startedAt: at('2026-11-10', '09:00') }
    const bridge = monthBridge().handle('focus.history', ({ before }) => ok(before === undefined
      ? { items: [item('a', '2026-11-11', 20 * MIN), item('b', '2026-11-10', 10 * MIN)], next }
      : { items: [item('c', '2026-11-10', 30 * MIN), item('d', '2026-11-09', 5 * MIN)], next: null }))
    await mountMain(bridge, { name: 'focus' })
    expect(metas()).toEqual(['20 分 · 1 次', undefined])
    await click(screen.getByRole('button', { name: '加载更早的记录' }))
    expect(metas()).toEqual(['20 分 · 1 次', '40 分 · 2 次', '5 分 · 1 次'])
  })

  it('没有时长的一次列出来但不算次数，和「今天」、月视图一致', async () => {
    const bridge = monthBridge().handle('focus.history', () => ok({ items: [item('a', '2026-11-11', 20 * MIN), item('b', '2026-11-11', 0)], next: null }))
    await mountMain(bridge, { name: 'focus' })
    expect(document.querySelectorAll('.db-log-row')).toHaveLength(2)
    expect(metas()).toEqual(['20 分 · 1 次'])
  })
})
