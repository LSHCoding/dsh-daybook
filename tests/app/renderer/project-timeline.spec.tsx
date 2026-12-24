// @vitest-environment jsdom
// 项目页的时间线面板（V0.1.7）：上面是未来、下面是过去，「现在」是一条蓝线；四种状态、筛选数量、回到现在、点开、时间走动。
// 划分规则本身在 timeline-split.spec.ts 里测。测试里的「现在」是 2026-11-11（周三）10:00。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ProjectDetail, TimelineItem } from '../../../src/shared/types.ts'
import {
  at, block, disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, NOW, ok, project, session, settle, task,
  taskDetail, taskItem, trapUnhandled, type MountedMain,
} from './helpers.tsx'

const TODAY = '2026-11-11'
const originalWidth = window.innerWidth
let checkUnhandled: () => void

const setWidth = (value: number): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
}

beforeAll(() => {
  installDomStubs()
})
beforeEach(() => {
  checkUnhandled = trapUnhandled()
  // 宽窗口：时间线栏默认展开
  setWidth(1400)
})
afterEach(() => {
  cleanup()
  disposeControllers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setWidth(originalWidth)
  checkUnhandled()
})

const REPORT = task({ id: 'tsk_report', title: '写季度总结' })
const plan = (value: typeof REPORT, id: string, startAt: number, endAt: number): TimelineItem =>
  ({ kind: 'task', at: startAt, task: value, block: block({ id, taskId: value.id, startAt, endAt }) })
const due = (title: string, date: string, dueTime: string | null): TimelineItem =>
  ({ kind: 'task', at: at(date, dueTime ?? '23:59'), task: task({ id: `tsk_${title}`, title, dueDate: date, dueTime }), block: null })
const RUNNING = session({
  id: 'wss_run', taskId: REPORT.id, status: 'running', startedAt: at(TODAY, '09:21'), endedAt: null, reconcilePending: false,
  intervals: [{ startAt: at(TODAY, '09:21'), endAt: null }],
})
const running: TimelineItem = { kind: 'session', at: RUNNING.startedAt, session: RUNNING, taskTitle: REPORT.title }
const current = plan(REPORT, 'blk_now', at(TODAY, '09:00'), at(TODAY, '12:00'))
const lunch: TimelineItem = {
  kind: 'routine', at: at('2026-11-12', '12:00'),
  block: block({ id: 'blk_lunch', kind: 'routine', title: '和同事吃午饭', startAt: at('2026-11-12', '12:00'), endAt: at('2026-11-12', '13:00') }),
}
const finished: TimelineItem = {
  kind: 'task', at: at('2026-11-10', '21:06'), task: task({ id: 'tsk_done', title: '调整演示稿配色', status: 'done' }), block: null,
}
const note: TimelineItem = {
  kind: 'entry', at: at('2026-11-08', '08:18'), entry: entryView(entry({ id: 'ent_n', body: '先砍到 25 页', recordedAt: at('2026-11-08', '08:18') }), { taskTitle: '修改演示稿' }),
}

async function mount(
  timeline: TimelineItem[],
  now: () => number = () => NOW,
): Promise<MountedMain & { set: (items: TimelineItem[]) => void }> {
  let items = timeline
  const detail = (): ProjectDetail => ({
    project: project({ id: 'prj_1', name: '官网改版' }), tasks: [taskItem(REPORT)], timeline: [...items].sort((a, b) => b.at - a.at),
    duplicateName: false, planned: { count: 0, durationMs: 0 },
  })
  const mounted = await mountMain(mainBridge()
    .handle('projects.get', () => ok(detail()))
    .handle('tasks.detail', ({ id }) => ok(taskDetail(task({ id })))), { name: 'project', id: 'prj_1' }, { now })
  await settle()
  return {
    ...mounted,
    set: (next) => {
      items = next
      act(() => {
        mounted.controller.bump(['tasks'])
      })
    },
  }
}

const panel = (): HTMLElement => screen.getByRole('complementary', { name: '时间线' })
const list = (): HTMLElement => panel().querySelector<HTMLElement>('.db-timeline-list')!
/** 列表从上到下每一块的文字。 */
const lines = (): Array<string | null> => [...list().children].map(element => element.textContent)
function choose(name: RegExp): void {
  fireEvent.click(within(panel()).getByRole('button', { name: /^显示：/ }))
  fireEvent.click(screen.getByRole('menuitemradio', { name }))
}

describe('四种状态', () => {
  it('正在专注：框压在线上，写计时和「计划到」，计划块不再单独出现；上下的时间按未来、过去的写法', async () => {
    await mount([running, current, lunch, finished, note, due('提交考核表', '2026-11-15', '17:00'), due('签字', '2026-11-12', null), due('今天交', TODAY, null)])
    expect(lines()).toEqual([
      '任务截止11-15 周日 17:00提交考核表',
      '任务截止明天签字',
      '日常明天 12:00–13:00和同事吃午饭',
      '任务截止今天今天交',
      '10:00写季度总结计时中 39:00计划到 12:00',
      '任务昨天 21:06 · 完成调整演示稿配色',
      '想法11-08 08:18 · 修改演示稿先砍到 25 页',
    ])
    // 没发生的是空心圆；只有今天截止的用橙色
    expect([...list().querySelectorAll('[data-future]')]).toHaveLength(4)
    expect([...list().querySelectorAll('[data-due="today"]')].map(tag => tag.closest('[data-tl]')?.getAttribute('data-tl'))).toEqual(['task:tsk_今天交'])
  })

  it('暂停：写「已暂停」；到了计划时间没计时：写「还没计时」；日常块只写「计划到」', async () => {
    const paused = { ...RUNNING, status: 'paused' as const, intervals: [{ startAt: RUNNING.startedAt, endAt: at(TODAY, '09:40') }] }
    const { set } = await mount([{ ...running, session: paused }, current])
    expect(lines()).toEqual(['后面还没有安排', '10:00写季度总结已暂停计划到 12:00'])
    set([current])
    await settle()
    expect(lines()).toEqual(['后面还没有安排', '10:00写季度总结还没计时计划到 12:00'])
    set([{ kind: 'routine', at: at(TODAY, '09:00'), block: block({ kind: 'routine', title: '值班', startAt: at(TODAY, '09:00'), endAt: at('2026-11-12', '00:00') }) }])
    await settle()
    expect(lines()).toEqual(['后面还没有安排', '10:00值班计划到 24:00'])
  })

  it('没有进行中的事：只剩一条线；后面没有安排时按类别写一句，其他类别不写', async () => {
    await mount([finished, note])
    expect(lines()).toEqual(['后面还没有安排', '10:00', '任务昨天 21:06 · 完成调整演示稿配色', '想法11-08 08:18 · 修改演示稿先砍到 25 页'])
    choose(/任务/)
    expect(lines()).toEqual(['后面还没有安排', '10:00', '任务昨天 21:06 · 完成调整演示稿配色'])
    choose(/日常/)
    expect(lines()).toEqual(['后面没有日常安排', '10:00', '这一类还没有内容。'])
    choose(/对话/)
    expect(lines()).toEqual(['10:00', '这一类还没有内容。'])
  })

  it('全部为空时保留原来的空状态', async () => {
    await mount([])
    expect(lines()).toEqual(['后面还没有安排', '10:00', '时间线上还没有内容'])
  })
})

describe('数量', () => {
  it('面板标题、页头按钮和「全部」一致；正在计时的任务在「专注」「任务」里都算', async () => {
    await mount([running, current, lunch, finished, note])
    expect(panel().querySelector('.db-timeline-head .db-count')?.textContent).toBe('4')
    expect(document.querySelector('[data-fk="timeline"] .db-btn-count')?.textContent).toBe('4')
    fireEvent.click(within(panel()).getByRole('button', { name: '显示：全部' }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(['全部4', '专注1', '任务2', '日常1', '想法1', '对话0', '复盘0'])
  })
})

describe('点开', () => {
  it('计划中的任务和压在线上的计划块：宽窗口在详情栏里打开，和左边列表一样', async () => {
    const { controller } = await mount([current, plan(REPORT, 'blk_later', at(TODAY, '15:00'), at(TODAY, '16:00'))])
    fireEvent.click(list().querySelector('[data-tl="task:blk_now"]')!)
    expect(controller.state.projectPane).toMatchObject({ kind: 'task', id: REPORT.id })
    act(() => {
      controller.closeProjectPane(REPORT.id)
    })
    fireEvent.click(list().querySelector('[data-tl="task:blk_later"] button')!)
    expect(controller.state.projectPane).toMatchObject({ kind: 'task', id: REPORT.id })
    expect(controller.state.taskDialog).toBeNull()
  })

  it('列表里没画的任务（已归档）从时间线打开，关掉详情栏后焦点回到时间线上的那一条', async () => {
    const { controller } = await mount([finished])
    fireEvent.click(within(list()).getByRole('button', { name: '调整演示稿配色' }))
    await settle()
    expect(controller.state.projectPane).toMatchObject({ id: 'tsk_done' })
    const pane = document.querySelector<HTMLElement>('.db-detail-pane')!
    const close = within(pane).getByRole('button', { name: '关闭' })
    close.focus()
    fireEvent.click(close)
    await settle()
    expect(controller.state.projectPane).toBeNull()
    expect(document.activeElement).toBe(within(list()).getByRole('button', { name: '调整演示稿配色' }))
  })

  it('紧凑档点任务用 Sheet；压在线上的专注和专注行一样打开任务详情', async () => {
    setWidth(1024)
    const { controller } = await mount([running, finished])
    fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    fireEvent.click(within(list()).getByRole('button', { name: '调整演示稿配色' }))
    expect(controller.state.taskDialog).toMatchObject({ id: 'tsk_done' })
    act(() => {
      controller.closeTaskDetails('tsk_done')
    })
    fireEvent.click(list().querySelector('[data-tl="session:wss_run"]')!)
    expect(controller.state.taskDialog).toMatchObject({ id: REPORT.id })
  })
})

describe('AI 来源的想法', () => {
  it('仍有 AI 标记和「来自对话」链接，编辑、改归属、删除都在；和别的行是兄弟元素', async () => {
    const ai = entryView(entry({ id: 'ent_ai', body: '先写已经投出去的两篇', sourceKind: 'ai_conversation', sourceRef: 'cnv_1' }))
    await mount([{ kind: 'entry', at: ai.entry.recordedAt, entry: ai }, note])
    const row = list().querySelector<HTMLElement>('[data-entry="ent_ai"]')!
    expect(row.hasAttribute('data-ai')).toBe(true)
    expect(row.parentElement).toBe(list())
    expect(within(row).getByRole('button', { name: '来自对话' })).toBeTruthy()
    expect([...row.querySelectorAll('.db-tl-tools button')].map(button => button.getAttribute('aria-label'))).toEqual(['编辑', '改归属', '删除'])
    expect(list().querySelector('[data-entry="ent_n"]')?.hasAttribute('data-ai')).toBe(false)
  })
})

describe('滚动', () => {
  /** jsdom 没有排版：列表高 500、顶在 100，线在内容里的 900 处。 */
  function layout(): void {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('db-timeline-list') ? 500 : 0
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const scrolled = this.closest('.db-timeline-list')?.scrollTop ?? 0
      return new DOMRect(0, this.classList.contains('db-tl-now') ? 100 + 900 - scrolled : 100, 360, 30)
    })
  }

  it('打开面板、切换筛选时线停在 36% 处；数据刷新不动滚动位置', async () => {
    layout()
    const { set } = await mount([current, finished, note])
    expect(list().scrollTop).toBe(900 - 180)
    list().scrollTop = 40
    set([current, finished])
    await settle()
    expect(list().children).toHaveLength(3)
    expect(list().scrollTop).toBe(40)
    choose(/任务/)
    expect(list().scrollTop).toBe(900 - 180)
  })

  it('从搜索打开、高亮着的想法：切换筛选、收起面板后清掉高亮，重新挂载时不会又滚过去', async () => {
    const { controller } = await mount([current, finished, note])
    act(() => {
      controller.highlightEntryRow('ent_n', true)
    })
    choose(/任务/)
    expect(controller.state.highlightEntry).toBeNull()
    act(() => {
      controller.highlightEntryRow('ent_n', true)
    })
    fireEvent.click(within(panel()).getByRole('button', { name: '收起时间线' }))
    expect(controller.state.highlightEntry).toBeNull()
    // 窗口变窄时自动收起也一样；展开时不清，从搜索跳来的那一下还要滚过去
    act(() => {
      controller.highlightEntryRow('ent_n', true)
      controller.fitSideToWindow(true)
    })
    expect(controller.state.highlightEntry).toBeNull()
    act(() => {
      controller.highlightEntryRow('ent_n')
      controller.fitSideToWindow(false)
    })
    expect(controller.state.highlightEntry).toBe('ent_n')
  })

  it('线滚出可见范围时出现「回到现在」，点了滚回去，焦点交给筛选按钮', async () => {
    const observers: Array<{ notify: (visible: boolean) => void; root: unknown; target: Element | null }> = []
    vi.stubGlobal('IntersectionObserver', class {
      private readonly record: (typeof observers)[number]
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void, options: { root: Element }) {
        this.record = {
          root: options.root,
          target: null,
          notify: (visible) => {
            callback([{ isIntersecting: visible }])
          },
        }
        observers.push(this.record)
      }

      observe(target: Element): void {
        this.record.target = target
      }

      disconnect(): void {}
    })
    layout()
    await mount([current, finished])
    const watch = observers.find(item => item.target?.classList.contains('db-tl-now') === true)!
    expect(watch.root).toBe(list())
    expect(screen.queryByRole('button', { name: '回到现在' })).toBeNull()
    list().scrollTop = 0
    act(() => {
      watch.notify(false)
    })
    fireEvent.click(within(panel()).getByRole('button', { name: '回到现在' }))
    expect(list().scrollTop).toBe(900 - 180)
    expect(document.activeElement).toBe(within(panel()).getByRole('button', { name: '显示：全部' }))
    act(() => {
      watch.notify(true)
    })
    expect(screen.queryByRole('button', { name: '回到现在' })).toBeNull()
  })
})

describe('时间走动', () => {
  it('每分钟更新时刻；块开始、结束时自己换边、换数量，其余时候过去的行不重渲染；过了午夜「明天」变「今天」', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const clock = { now: NOW }
    // 读一次标题就是渲染了一次这一行
    let renders = 0
    const counted: TimelineItem = {
      ...finished,
      task: Object.defineProperty({ ...task({ id: 'tsk_done', status: 'done' }) }, 'title', {
        enumerable: true,
        get: () => {
          renders += 1
          return '调整演示稿配色'
        },
      }),
    }
    await mount([plan(REPORT, 'blk_soon', at(TODAY, '10:30'), at(TODAY, '11:00')), lunch, counted], () => clock.now)
    const go = async (date: string, time: string): Promise<void> => {
      clock.now = at(date, time)
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      await settle()
    }
    const count = (): string | null | undefined => document.querySelector('[data-fk="timeline"] .db-btn-count')?.textContent
    const before = renders
    expect(before).toBeGreaterThan(0)
    await go(TODAY, '10:29')
    expect(lines()[2]).toBe('10:29')
    expect(renders).toBe(before)

    await go(TODAY, '10:30')
    expect(lines()).toEqual(['日常明天 12:00–13:00和同事吃午饭', '10:30写季度总结还没计时计划到 11:00', '任务昨天 21:06 · 完成调整演示稿配色'])
    expect(count()).toBe('3')
    await go(TODAY, '11:00')
    expect(lines()).toEqual(['日常明天 12:00–13:00和同事吃午饭', '11:00', '任务昨天 21:06 · 完成调整演示稿配色'])
    expect(count()).toBe('2')

    await go('2026-11-12', '00:01')
    expect(lines()).toEqual(['日常今天 12:00–13:00和同事吃午饭', '00:01', '任务11-10 21:06 · 完成调整演示稿配色'])
  })
})

describe('「最近」', () => {
  it('正在计时的专注在最前，完成的任务算进去，未来和进行中的计划不算', async () => {
    await mount([running, current, lunch, finished, note])
    fireEvent.click(screen.getAllByRole('button', { name: '收起时间线' })[0]!)
    const recent = screen.getByRole('region', { name: '最近' })
    expect([...recent.querySelectorAll('.db-recent-row')].map(row => row.textContent)).toEqual([
      '11-11 09:21专注 39 分写季度总结', '11-10 21:06调整演示稿配色任务 · 完成', '11-08 08:18先砍到 25 页修改演示稿',
    ])
    expect(recent.querySelector('.db-count')?.textContent).toBe('3')
  })
})
