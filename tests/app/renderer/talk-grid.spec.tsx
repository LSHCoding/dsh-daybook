// @vitest-environment jsdom
// 日历上还没确认的（V0.1.9 talk-spec 3、7）：虚线块、已有块上的记号、截止栏、上下沿的提示、多选；月视图同样的画法；只重画变了的那几列。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Talk, TalkItem, TalkResult } from '../../../src/shared/talk.ts'
import type { CalendarData, CalendarFocusInterval } from '../../../src/shared/types.ts'
import { createApi } from '../../../src/app/renderer/api.ts'
import { agentStore, startAgent } from '../../../src/app/renderer/agent/client.ts'
import { CalendarMarks } from '../../../src/app/renderer/agent/CalendarMarks.tsx'
import { DayGrid } from '../../../src/app/renderer/agent/grid/DayGrid.tsx'
import { layoutWithOpen } from '../../../src/app/renderer/agent/grid/open-ops.ts'
import { splitByDay } from '../../../src/app/renderer/calendar.ts'
import { MainController } from '../../../src/app/renderer/main/controller.ts'
import { MainContext } from '../../../src/app/renderer/main/hooks.ts'
import { MonthPage } from '../../../src/app/renderer/main/pages/MonthPage.tsx'
import {
  at, block, calendarBlock, disposeControllers, installDomStubs, mainBridge, mountMain, NOW, ok, resetLocalStorage, settle, trapUnhandled,
  TZ, type FakeBridge,
} from './helpers.tsx'

// 日列重排时量一次字号：数它就知道重排了哪几列
const { fitted } = vi.hoisted(() => ({ fitted: [] as Array<string | undefined> }))
vi.mock('../../../src/app/renderer/fit-text.ts', async importOriginal => ({
  ...await importOriginal<object>(),
  fitColumn: (column: HTMLElement) => {
    fitted.push(column.dataset.day)
  },
}))

const TODAY = '2026-11-11'
const NEXT = '2026-11-12'

let checkUnhandled: () => void
const cleanups: Array<() => void> = []
beforeAll(() => {
  installDomStubs()
})
beforeEach(() => {
  checkUnhandled = trapUnhandled()
  resetLocalStorage()
  fitted.length = 0
})
afterEach(() => {
  cleanup()
  disposeControllers()
  for (const run of cleanups.splice(0)) run()
  checkUnhandled()
})

const item = (fields: Partial<TalkItem> & Pick<TalkItem, 'n' | 'kind' | 'title'>): TalkItem => ({ project: null, ...fields })
function talk(items: TalkItem[], fields: Partial<Talk> = {}): Talk {
  return {
    id: 'tlk_1', kind: 'say', date: TODAY, startedAt: NOW, state: 'talking',
    messages: [{ id: 'm1', role: 'user', at: NOW, text: '虚构的一句话' }],
    previews: [{ version: 1, items, removed: [], delta: null, overlaps: [], late: [], missing: [], remarks: [] }],
    live: true, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [], problem: null, fresh: false,
    context: null,
    ...fields,
  }
}
const result = (fields: Partial<TalkResult> & Pick<TalkResult, 'n' | 'kind' | 'objectId'>): TalkResult => ({
  objectKind: 'block', title: '', project: null, done: false, later: [], undone: false, ...fields,
})

interface Shown { bridge: FakeBridge; controller: MainController; say: (talk: Talk) => Promise<void> }
async function mount(ui: 'grid' | 'month', talks: Talk[], options: { openId?: string | null; bridge?: FakeBridge; days?: string[] } = {}): Promise<Shown> {
  const { openId = 'tlk_1', bridge = mainBridge(), days = [TODAY, NEXT, '2026-11-16'] } = options
  bridge.handle('talk.list', () => ok(talks)).handle('talk.index', () => ok({ objectIds: [], days: [] }))
  const api = createApi(bridge)
  const controller = new MainController(api, { locale: 'zh', tz: TZ, now: () => NOW, systemDark: () => false, systemLocale: () => 'zh' })
  render(
    <MainContext.Provider value={controller}>
      <div className="db-app"><CalendarMarks />{ui === 'grid' ? <DayGrid days={days} /> : <MonthPage date={TODAY} />}</div>
    </MainContext.Provider>,
  )
  let stop = (): void => {}
  await act(async () => {
    await controller.start()
    stop = startAgent(api, { env: () => ({ locale: 'zh', tz: TZ, now: NOW }) })
  })
  cleanups.push(() => {
    stop()
    controller.dispose()
  })
  await settle()
  act(() => {
    agentStore.update(state => ({ ...state, talks, openId }))
  })
  await settle()
  return {
    bridge,
    controller,
    say: async (next) => {
      act(() => {
        bridge.emit('talk.event', { talk: next })
      })
      await settle()
    },
  }
}
const calendar = (data: Partial<CalendarData>): FakeBridge => mainBridge().handle('blocks.range', () => ok({ blocks: [], dueTasks: [], ...data }))

const column = (day: string): HTMLElement => document.querySelector<HTMLElement>(`.db-week-col[data-day="${day}"]`)!
const ghost = (n: number, talkId = 'tlk_1'): HTMLElement | null => document.querySelector<HTMLElement>(`[data-ghost="talk:${talkId}:${n}"]`)
const chip = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-block="${id}"]`)!
const mouse = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100 }
function drag(target: HTMLElement, dy: number): void {
  fireEvent.pointerDown(target, { ...mouse, clientY: 100 })
  fireEvent.pointerMove(window, { ...mouse, clientY: 100 + dy })
  fireEvent.pointerUp(window, { ...mouse, clientY: 100 + dy })
}

const PLAN = item({ n: 1, kind: 'task_block', title: '优化插件', startAt: at(TODAY, '13:00'), endAt: at(TODAY, '14:30'), done: true, project: { id: 'prj_1', name: '标注工具', color: 2 } })
const NAP = item({ n: 2, kind: 'routine', title: '睡觉', startAt: at(NEXT, '14:00') })
const OLD = calendarBlock(block({ id: 'blk_old', taskId: 'tsk_old', startAt: at(TODAY, '09:00'), endAt: at(TODAY, '10:00') }), { taskTitle: '审稿' })

describe('时间格上的虚线块', () => {
  it('正展开的那一段带编号、虚线勾；没说多久的下沿敞开，写「多久？」', async () => {
    await mount('grid', [talk([PLAN, NAP])])
    const plan = within(column(TODAY)).getByRole('button', { name: '还没确认，第 1 条，优化插件，13:00 到 14:30' }).parentElement!
    expect(plan.querySelector('.db-tk-num')?.textContent).toBe('1')
    expect(plan.querySelector('.db-tk-tick')).not.toBeNull()
    expect(plan.style.height).toBe('70px')
    expect(ghost(2)!.closest('.db-week-col')).toBe(column(NEXT))
    expect(ghost(2)!.hasAttribute('data-rough')).toBe(true)
    expect(ghost(2)!.textContent).toContain('多久？')
    // 没说多久先画一小时
    expect(ghost(2)!.style.height).toBe('46px')
  })

  it('放着的不带编号、没有 ×；过夜没确认的不画', async () => {
    await mount('grid', [talk([PLAN], { id: 'tlk_p' }), talk([NAP], { id: 'tlk_x', expired: true })], { openId: null })
    expect(ghost(1, 'tlk_p')).not.toBeNull()
    expect(ghost(1, 'tlk_p')!.hasAttribute('data-open')).toBe(false)
    expect(ghost(1, 'tlk_p')!.querySelector('.db-tk-num, .db-ag-ghost-x')).toBeNull()
    expect(ghost(2, 'tlk_x')).toBeNull()
  })

  it('专注画在轨道上，不当成计划块', async () => {
    await mount('grid', [talk([item({ n: 1, kind: 'focus', title: '写引言', startAt: at(TODAY, '09:53'), endAt: at(TODAY, '10:23') })])])
    expect(ghost(1)!.classList.contains('db-trace')).toBe(true)
  })

  it('改时间：原块变淡、位置不动；归档变淡加虚线框；标完成打虚线勾', async () => {
    const other = calendarBlock(block({ id: 'blk_arc', taskId: 'tsk_arc', startAt: at(TODAY, '11:00'), endAt: at(TODAY, '12:00') }), { taskTitle: '旧事' })
    const done = calendarBlock(block({ id: 'blk_done', taskId: 'tsk_done', startAt: at(TODAY, '15:00'), endAt: at(TODAY, '16:00') }), { taskTitle: '周报' })
    await mount('grid', [talk([
      item({ n: 1, kind: 'move', title: '审稿', blockId: 'blk_old', startAt: at(TODAY, '09:30'), endAt: at(TODAY, '10:30'), was: { startAt: at(TODAY, '09:00'), endAt: at(TODAY, '10:00') } }),
      item({ n: 2, kind: 'edit_task', title: '旧事', taskId: 'tsk_arc', archived: true }),
      item({ n: 3, kind: 'status', title: '周报', taskId: 'tsk_done', status: 'done' }),
    ])], { bridge: calendar({ blocks: [OLD, other, done] }) })
    expect(chip('blk_old').hasAttribute('data-dragging')).toBe(true)
    // 只往后推半小时，新旧两块不各占半边
    expect(chip('blk_old').hasAttribute('data-cols')).toBe(false)
    expect(ghost(1)!.hasAttribute('data-cols')).toBe(false)
    expect(chip('blk_arc').hasAttribute('data-archiving')).toBe(true)
    expect(chip('blk_done').querySelector('.db-tk-check')).not.toBeNull()
    expect(chip('blk_done').getAttribute('aria-label')).toContain('要标成完成，还没确认')
    expect(document.querySelectorAll('[data-ghost]')).toHaveLength(1)
  })

  it('只有截止的新任务画在那天的截止栏', async () => {
    await mount('grid', [talk([item({ n: 1, kind: 'task', title: '交报告', due: { date: NEXT, time: null } })])])
    expect(document.querySelector('.db-week-due-cell .db-tk-due')?.textContent).toBe('1交报告')
    expect(document.querySelector('[data-ghost]')).toBeNull()
  })

  it('拖动、拉长改的是预览，不动数据库；× 去掉这一条', async () => {
    const bridge = mainBridge().handle('talk.edit', () => ok(talk([PLAN]))).handle('talk.remove', () => ok(talk([])))
    await mount('grid', [talk([PLAN])], { bridge })
    drag(ghost(1)!.querySelector('.db-ag-ghost-hit')!, 48)
    await settle()
    drag(ghost(1)!.querySelector('.db-block-resize')!, 24)
    await settle()
    expect(bridge.callsTo('talk.edit')).toEqual([
      { talkId: 'tlk_1', n: 1, patch: { startAt: at(TODAY, '14:00'), endAt: at(TODAY, '15:30') } },
      { talkId: 'tlk_1', n: 1, patch: { endAt: at(TODAY, '15:00') } },
    ])
    expect(bridge.callsTo('blocks.update')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '去掉第 1 条' }))
    await settle()
    expect(bridge.callsTo('talk.remove')).toEqual([{ talkId: 'tlk_1', n: 1 }])
    expect(ghost(1)).toBeNull()
  })

  it('还没说多久的只挪开始，不算答了时长', async () => {
    const bridge = mainBridge().handle('talk.edit', () => ok(talk([NAP])))
    await mount('grid', [talk([NAP])], { bridge })
    drag(ghost(2)!.querySelector('.db-ag-ghost-hit')!, 48)
    await settle()
    expect(bridge.callsTo('talk.edit')).toEqual([{ talkId: 'tlk_1', n: 2, patch: { startAt: at(NEXT, '15:00') } }])
  })

  it('拖着的时候翻走：先留着的新预览照样放进来', async () => {
    const { say } = await mount('grid', [talk([PLAN])])
    fireEvent.pointerDown(ghost(1)!.querySelector('.db-ag-ghost-hit')!, { ...mouse, clientY: 100 })
    fireEvent.pointerMove(window, { ...mouse, clientY: 160 })
    await say(talk([PLAN, NAP]))
    expect(ghost(2)).toBeNull()
    cleanup()
    expect(agentStore.getState().talks[0]?.previews[0]?.items).toHaveLength(2)
  })

  it('写入后虚线留到日历读到真的块为止，中间不空一下；商量出来的块不挂 AI 标记', async () => {
    let blocks: CalendarData['blocks'] = []
    const bridge = mainBridge().handle('blocks.range', () => ok({ blocks, dueTasks: [] }))
    const { controller, say } = await mount('grid', [talk([PLAN])], { bridge })
    await say(talk([PLAN], { live: false, state: 'written', fresh: true, results: [result({ n: 1, kind: 'task_block', objectId: 'blk_new' })] }))
    expect(ghost(1)).not.toBeNull()
    expect(ghost(1)!.hasAttribute('data-open')).toBe(false)
    blocks = [calendarBlock(block({ id: 'blk_new', source: 'ai', proposalId: 'prp_1', startAt: at(TODAY, '13:00'), endAt: at(TODAY, '14:30') }), { taskTitle: '优化插件' })]
    act(() => {
      controller.bump(['blocks'])
    })
    await settle()
    expect(ghost(1)).toBeNull()
    expect(chip('blk_new').hasAttribute('data-ai')).toBe(false)
  })

  it('算了的立刻收走', async () => {
    const { say } = await mount('grid', [talk([PLAN])])
    await say(talk([PLAN], { live: false, state: 'dropped' }))
    expect(ghost(1)).toBeNull()
  })

  it('放不下时先画虚线块，收进「+N」的是已有的块', () => {
    const real = Array.from({ length: 4 }, (_, i) => calendarBlock(block({ id: `blk_${i}`, startAt: at(TODAY, '09:00'), endAt: at(TODAY, '10:00') })))
    const mine = { ...calendarBlock(block({ id: 'talk:t:1', startAt: at(TODAY, '09:00'), endAt: at(TODAY, '10:00') })), ghost: {} }
    const of = (blocks: CalendarData['blocks']) => splitByDay(blocks, [TODAY], TZ).get(TODAY)!
    const layout = layoutWithOpen(of(real), of([mine]), new Set(), [], 7 * 60, () => 2)
    expect(layout.plans.map(slice => slice.segment.item.block.id)).toEqual(['talk:t:1'])
    expect(layout.more[0]?.hidden).toHaveLength(4)
  })
})

describe('只重画变了的那几列', () => {
  it('它换一行「在看……」、来回的话变了：一列都不重排；改一条预览：只有那一列', async () => {
    const { say } = await mount('grid', [talk([PLAN, NAP])], { bridge: calendar({ blocks: [OLD] }) })
    fitted.length = 0
    await say(talk([PLAN, NAP], { messages: [{ id: 'm1', role: 'user', at: NOW, text: '虚构' }, { id: 'm2', role: 'agent', at: NOW, text: '虚构的回话' }] }))
    expect(fitted).toEqual([])
    await say(talk([PLAN, { ...NAP, endAt: at(NEXT, '15:00') }]))
    expect(fitted).toEqual([NEXT])
  })
})

describe('上下沿的提示、日期头、多选', () => {
  it('虚线块滚在外面时，那一列的边上写第几条、几点（列窄时只写编号，读屏名写全）', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
    try {
      await mount('grid', [talk([PLAN])])
      const scroller = document.querySelector<HTMLElement>('.db-week-scroll')!
      act(() => {
        scroller.scrollTop = 0
        fireEvent.scroll(scroller)
      })
      expect(screen.getByRole('button', { name: '第 1 条 13:00' }).textContent).toBe('↓ 1')
      act(() => {
        scroller.scrollTop = 600
        fireEvent.scroll(scroller)
      })
      expect(screen.getByRole('button', { name: '第 1 条 13:00' }).textContent).toBe('↑ 1')
    } finally {
      height.mockRestore()
    }
  })

  it('点日期去那天的页；不相邻的两天之间有分隔；说过话的日子有小点', async () => {
    await mount('grid', [talk([])])
    fireEvent.click(screen.getByRole('button', { name: '看 11-12 周四 这天的页' }))
    expect(agentStore.getState().visit?.date).toBe(NEXT)
    expect([...document.querySelectorAll('.db-week-day')].map(el => el.hasAttribute('data-gap'))).toEqual([false, false, true])
    expect(document.querySelectorAll('.db-ag-said-dot')).toHaveLength(1)
  })

  it('⌘点选两块一起拖：隔几天、差几分钟都不变；撤销一起放回去', async () => {
    const second = calendarBlock(block({ id: 'blk_two', taskId: 'tsk_two', startAt: at(NEXT, '11:15'), endAt: at(NEXT, '12:00') }), { taskTitle: '写引言' })
    const bridge = calendar({ blocks: [OLD, second] })
      .handle('blocks.check', () => ok({ errors: [], warnings: [], overlaps: [] }))
      .handle('blocks.update', () => ok(OLD.block))
    const { controller } = await mount('grid', [], { bridge, openId: null })
    fireEvent.click(chip('blk_old'), { metaKey: true })
    fireEvent.click(chip('blk_two'), { metaKey: true })
    expect(document.querySelectorAll('[data-picked]')).toHaveLength(2)
    expect(controller.state.blockDialog).toBeNull()
    drag(chip('blk_old'), 48)
    await settle()
    expect(bridge.callsTo('blocks.update').map(({ id, draft }) => [id, draft.startAt])).toEqual([['blk_old', at(TODAY, '10:00')], ['blk_two', at(NEXT, '12:15')]])
    const toast = controller.state.toasts.at(-1)!
    expect(toast.text).toBe('已移动 2 个块')
    toast.action!.run()
    await settle()
    expect(bridge.callsTo('blocks.update').slice(2).map(({ id, draft }) => [id, draft.startAt])).toEqual([['blk_old', at(TODAY, '09:00')], ['blk_two', at(NEXT, '11:15')]])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelectorAll('[data-picked]')).toHaveLength(0)
  })
})

describe('聚光', () => {
  it('按块和专注的 ID 生成样式；不需要再读专注的区间', async () => {
    const interval: CalendarFocusInterval = { intervalId: 7, sessionId: 'ses_1', taskId: null, taskTitle: null, projectColor: null, startAt: at(TODAY, '08:00'), endAt: at(TODAY, '08:30') }
    const bridge = mainBridge().handle('sessions.range', () => ok([interval]))
    await mount('grid', [], { bridge, openId: null })
    expect(document.querySelector('[data-session="ses_1"]')?.getAttribute('data-focus')).toBe('7')
    act(() => {
      agentStore.update(state => ({ ...state, spotlight: { ids: ['ses_1', 'x"]{}'], talkId: null } }))
    })
    const css = document.querySelector('style')!.textContent
    expect(css).toContain('[data-session="ses_1"]')
    expect(css).toContain('[data-block="x"]')
  })
})

describe('月视图', () => {
  it('没定的画在当天格子里，放不下时先露出来；点日期去那天的页，挪走的变淡', async () => {
    const blocks = [OLD, ...['10:00', '11:00', '12:00'].map((time, i) => calendarBlock(block({ id: `blk_m${i}`, startAt: at(TODAY, time), endAt: at(TODAY, `${time.slice(0, 2)}:30`) }), { taskTitle: `安排 ${i}` }))]
    await mount('month', [talk([
      item({ n: 1, kind: 'move', title: '审稿', blockId: 'blk_old', startAt: at(TODAY, '18:00'), endAt: at(TODAY, '19:00') }),
    ])], { bridge: calendar({ blocks }) })
    const cell = document.querySelector<HTMLElement>(`[data-month-cell="${TODAY}"]`)!
    const mine = within(cell).getByRole('button', { name: '18:00–19:00 · 审稿 · 还没确认' })
    expect(mine.textContent).toBe('1审稿18:00')
    expect(chip('blk_old').hasAttribute('data-leaving')).toBe(true)
    fireEvent.click(mine)
    expect(agentStore.getState().hot).toEqual({ talkId: 'tlk_1', n: 1 })
    fireEvent.click(within(cell).getByRole('button', { name: '看 11-11 周三 这天的页' }))
    expect(agentStore.getState().visit?.date).toBe(TODAY)
  })
})

describe('接到主窗口里', () => {
  it('商量出来的块：详情写「商量的　看这段」，不写「AI 建议」；别的 AI 块照旧', async () => {
    const ai = { source: 'ai' as const, proposalId: 'prp_1', startAt: at(TODAY, '13:00'), endAt: at(TODAY, '14:00') }
    const bridge = mainBridge()
      .handle('blocks.get', ({ id }) => ok({ block: calendarBlock(block({ id, ...ai }), { taskTitle: '优化插件' }), changes: [], sessions: [] }))
      .handle('talk.origin', ({ objectId }) => ok(objectId === 'blk_said' ? { talkId: 'tlk_1', date: TODAY, at: at(TODAY, '09:20'), text: '虚构', n: 1 } : null))
    const { controller } = await mountMain(bridge, { name: 'week', date: TODAY })
    act(() => {
      controller.openBlockDetail('blk_said')
    })
    await settle()
    const said = screen.getByRole('dialog', { name: '时间块' })
    expect(said.textContent).toContain('09:20 商量的')
    expect(said.textContent).not.toContain('AI')
    act(() => {
      controller.openBlockDetail('blk_other')
    })
    await settle()
    expect(screen.getByRole('dialog', { name: '时间块' }).textContent).toContain('AI')
  })

  it('页头分段的「日」：看着的这一周里有今天就去今天，不然去那一天', async () => {
    const { controller } = await mountMain(mainBridge(), { name: 'week', date: NEXT })
    fireEvent.click(screen.getByRole('button', { name: '日页' }))
    expect(controller.state.page).toEqual({ name: 'home' })
    act(() => {
      controller.navigate({ name: 'month', date: '2026-12-08' })
    })
    fireEvent.click(screen.getByRole('button', { name: '日页' }))
    expect(controller.state.page).toEqual({ name: 'home', date: '2026-12-08' })
  })
})
