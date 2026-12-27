// @vitest-environment jsdom
// 「今天」页和对话的界面（V0.1.9 box-spec、talk-spec）：按键、草稿、折起和接着商量、撤回、没有回应、dsh 没开、⌃⌥O、贴底。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, createEvent, fireEvent, screen, within } from '@testing-library/react'
import type { Talk, TalkItem, TalkPreview, TalkResult } from '../../../src/shared/talk.ts'
import type { AppStatus, HostView, Prefs } from '../../../src/shared/types.ts'
import { agentStore, pointAt, showTalk } from '../../../src/app/renderer/agent/client.ts'
import type { MainController } from '../../../src/app/renderer/main/controller.ts'
import {
  at, disposeControllers, fail, installDomStubs, mainBridge, mountMain, NOW, ok, prefs, project, settle, status, task, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'

const TODAY = '2026-11-11'

let checkUnhandled: () => void
/** 界面里防误写按 performance.now 数毫秒：测试自己拨。 */
let clock = 0
const pass = (ms: number): void => {
  clock += ms
}

beforeAll(() => {
  installDomStubs()
  // jsdom 没有版面，元素都量不出方框：输入框聚焦前要看它画没画出来，这里当作都画出来了
  HTMLTextAreaElement.prototype.getClientRects = () => [new DOMRect()] as unknown as DOMRectList
})
beforeEach(() => {
  checkUnhandled = trapUnhandled()
  clock = 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
})
afterEach(() => {
  cleanup()
  disposeControllers()
  vi.restoreAllMocks()
  checkUnhandled()
})

const item = (fields: Partial<TalkItem> = {}): TalkItem => ({
  n: 1, kind: 'task_block', title: '改图', project: null, startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00'), ...fields,
})
const version = (items: TalkItem[], fields: Partial<TalkPreview> = {}): TalkPreview => ({
  version: 1, items, removed: [], delta: null, overlaps: [], late: [], missing: [], remarks: [], ...fields,
})
const result = (fields: Partial<TalkResult> = {}): TalkResult => ({
  n: 1, kind: 'task_block', objectKind: 'block', objectId: 'blk_1', title: '改图', project: null, startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00'),
  done: false, later: [], undone: false, ...fields,
})
const talk = (fields: Partial<Talk> = {}): Talk => ({
  id: 'tlk_1', kind: 'say', date: TODAY, startedAt: NOW, state: 'talking', messages: [{ id: 'm1', role: 'user', at: NOW, text: '明天三点到四点改图', previewVersion: 1 }],
  previews: [version([item()])], live: true, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [],
  problem: null, fresh: false, context: null, ...fields,
})
const written = (fields: Partial<Talk> = {}): Talk => talk({ state: 'written', live: false, fresh: true, results: [result()], ...fields })

const online = (agentAvailable = true): AppStatus => status({
  connection: 'connected', activeHostId: 'host-1',
  hosts: [{ id: 'host-1', profile: 'web', hostVersion: '0.3.0-rc.1', connectedAt: NOW, outdated: null, modelAvailable: true, modelName: '虚构模型', agentAvailable, pagesOnline: 1 }],
})

interface Shown { bridge: FakeBridge; controller: MainController; say: (next: Talk) => Promise<void> }
async function home(talks: Talk[] = [], options: { bridge?: FakeBridge; host?: AppStatus; storage?: 'keep'; prefs?: Partial<Prefs>; now?: () => number } = {}): Promise<Shown> {
  const { bridge = mainBridge(), host = online() } = options
  bridge
    .handle('app.status', () => ok(host))
    // 第一次使用的说明看过了；没看过的另测
    .handle('prefs.get', () => ok(prefs({ lastPage: { name: 'week' }, aiNoticeAcknowledged: true, ...options.prefs })))
    .handle('talk.list', () => ok(talks))
    .handle('talk.get', ({ id }) => {
      const found = talks.find(one => one.id === id)
      return found === undefined ? fail('daybook/not-found') : ok(found)
    })
    .handle('talk.send', ({ talkId }) => ok({ talkId: talkId ?? 'tlk_1' }))
    .handle('talk.write', () => ok({ wrote: [1], left: [], differs: false }))
  const { controller } = await mountMain(bridge, { name: 'home' }, {
    ...(options.storage === undefined ? {} : { todoOpen: options.storage }), ...(options.now === undefined ? {} : { now: options.now }),
  })
  // 对话框之外的事件都等：输入框聚焦用 setTimeout 0
  await tick()
  return {
    bridge, controller,
    say: async (next) => {
      act(() => {
        bridge.emit('talk.event', { talk: next })
      })
      await tick()
    },
  }
}
/** 等 setTimeout 0 的聚焦和攒在一起的重读。 */
async function tick(ms = 70): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  })
  await settle()
}
const box = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>('.db-tk-composer textarea')!
const type = (text: string): void => {
  fireEvent.change(box(), { target: { value: text } })
}
const enter = (init: Partial<KeyboardEventInit> = {}): boolean => fireEvent.keyDown(box(), { key: 'Enter', ...init })
const command = (init: Partial<KeyboardEventInit> = {}): boolean => enter({ metaKey: true, ...init })
const writeButton = (): HTMLElement => document.querySelector<HTMLElement>('.db-tk-write')!
/** 展开早先放着的那一段。 */
async function openParked(bridge: FakeBridge, next = talk()): Promise<void> {
  bridge.handle('talk.reopen', () => ok(next))
  fireEvent.click(document.querySelector<HTMLElement>('.db-tk-rec .db-tk-words')!)
  await tick()
}

describe('首页', () => {
  it('没有上次的页面、上次停在老的「今天」任务列表时打开「今天」；别的照旧回到上次的页', async () => {
    const start = async (last: Parameters<typeof prefs>[0]): Promise<string> => {
      const { controller } = await mountMain(mainBridge().handle('prefs.get', () => ok(prefs(last))))
      cleanup()
      return JSON.stringify(controller.state.page)
    }
    expect(await start({ lastPage: null })).toBe('{"name":"home"}')
    expect(await start({ lastPage: { name: 'project-tasks', view: 'today' } })).toBe('{"name":"home"}')
    expect(await start({ lastPage: { name: 'home', date: '2026-11-09' } })).toBe('{"name":"home"}')
    expect(await start({ lastPage: { name: 'focus' } })).toBe('{"name":"focus"}')
  })

  it('三块：记录、输入框、没定时间；排好时间的任务不在「没定时间」里', async () => {
    const loose = task({ id: 'tsk_a', title: '写周报', dueDate: TODAY })
    await home([], { bridge: mainBridge().handle('tasks.list', () => ok([taskItem(loose)])) })
    expect(screen.getByText('今天还没有记录')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '没定时间' })).getByRole('button', { name: '写周报' })).toBeTruthy()
    expect(box().placeholder).toBe('说点什么：做了什么，或要做什么')
    expect(screen.queryByText(/起个头/)).toBeNull()
  })

  it('⌘T、⌘0 到「今天」，⌘[ 翻到前一天：没有「没定时间」，那一天成了框里的标签', async () => {
    const { controller, bridge } = await home()
    act(() => {
      controller.navigate({ name: 'focus' })
    })
    fireEvent.keyDown(document.body, { key: 't', code: 'KeyT', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'home' })
    await tick()
    // 焦点就在输入框里也能翻
    fireEvent.keyDown(box(), { key: '[', code: 'BracketLeft', metaKey: true })
    await tick()
    expect(controller.state.page).toEqual({ name: 'home', date: '2026-11-10' })
    expect(document.querySelector('.db-ag-point')?.textContent).toBe('昨天')
    expect(box().placeholder).toBe('补记周二的事')
    type('和同事对了指标')
    command()
    await tick()
    expect(bridge.callsTo('talk.send')).toEqual([{ talkId: null, text: '和同事对了指标', context: { date: '2026-11-10' } }])
    fireEvent.keyDown(document.body, { key: '0', code: 'Digit0', metaKey: true })
    expect(controller.state.page).toEqual({ name: 'home' })
  })
})

describe('按键（box-spec 2）', () => {
  it('↩、⇧↩ 是换行，不发送；⌘↩ 有字时发送；⌥⌘↩ 只记下', async () => {
    const { bridge } = await home()
    bridge.handle('talk.note', () => ok({ talkId: 'tlk_9' }))
    type('明天三点到四点改图')
    // 没有拦下来，浏览器自己插入换行
    expect(enter()).toBe(true)
    expect(enter({ shiftKey: true })).toBe(true)
    expect(bridge.callsTo('talk.send')).toEqual([])
    expect(command()).toBe(false)
    await tick()
    expect(bridge.callsTo('talk.send')).toEqual([{ talkId: null, text: '明天三点到四点改图', context: {} }])
    expect(box().value).toBe('')
    type('一句想法')
    command({ altKey: true })
    await tick()
    expect(bridge.callsTo('talk.note')).toEqual([{ text: '一句想法', context: {} }])
    expect(bridge.callsTo('talk.send')).toHaveLength(1)
  })

  it('组字时的 ⌘↩、↩、Esc 都不当快捷键；按住不放的重复不算', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    type('改图')
    command({ isComposing: true })
    command({ repeat: true })
    fireEvent.keyDown(box(), { key: 'Escape', isComposing: true })
    await tick()
    expect(bridge.callsTo('talk.send')).toEqual([])
    expect(agentStore.getState().openId).toBe('tlk_1')
  })

  it('框空着、有能写的预览时 ⌘↩ 写入；键标写在此刻起作用的那个按钮上', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    pass(1000)
    expect(writeButton().textContent).toBe('写入 1 条，含周四⌘↩')
    type('第 1 条改成四点')
    expect(writeButton().textContent).toBe('写入 1 条，含周四')
    type('')
    command()
    await tick()
    expect(bridge.callsTo('talk.write')).toEqual([{ talkId: 'tlk_1', version: 1 }])
  })

  it('没有预览、框也空着：⌘↩ 什么都不做', async () => {
    const { bridge } = await home()
    command()
    await tick()
    expect([bridge.callsTo('talk.send'), bridge.callsTo('talk.write')]).toEqual([[], []])
  })

  it('刚发完又按一次 ⌘↩，不会写入旧的预览；新预览画出来 0.6 秒内也不收', async () => {
    const { bridge, say } = await home([talk()])
    await openParked(bridge)
    pass(1000)
    type('第 1 条改成四点')
    command()
    command()
    await tick()
    command()
    await tick()
    expect(bridge.callsTo('talk.send')).toHaveLength(1)
    expect(bridge.callsTo('talk.write')).toEqual([])
    pass(1000)
    // 等回话：旧的那一版变淡，按钮写「等它改完」，⌘↩ 不写
    await say(talk({ busy: { since: NOW, step: 'thinking' } }))
    expect(writeButton().textContent).toBe('等它改完')
    command()
    fireEvent.click(writeButton())
    pass(1000)
    await say(talk({ previews: [version([item()]), version([item({ startAt: at('2026-11-12', '16:00'), endAt: at('2026-11-12', '17:00') })], { version: 2 })] }))
    command()
    expect(bridge.callsTo('talk.write')).toEqual([])
    pass(601)
    command()
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(1)
  })

  it('框里有半句时点「写入」：不写，说还有半句没发', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    pass(1000)
    type('第 1 条')
    fireEvent.click(writeButton())
    await tick()
    expect(bridge.callsTo('talk.write')).toEqual([])
    expect(screen.getByText('还有半句没发')).toBeTruthy()
  })

  it('写之前重查发现不一样：手快连按的下一下不写，看过了再按才写', async () => {
    const { bridge, say } = await home([talk()])
    await openParked(bridge)
    pass(1000)
    const differs = talk({ previews: [version([item()], { differs: [{ n: 1, reason: 'moved', startAt: at('2026-11-12', '16:00'), endAt: at('2026-11-12', '17:00') }] })] })
    const reply = Promise.withResolvers<undefined>()
    bridge.handle('talk.write', async () => {
      await reply.promise
      bridge.emit('talk.event', { talk: differs })
      return ok({ wrote: [], left: [1], differs: true })
    })
    command()
    // 第一下还没回来
    command()
    fireEvent.click(writeButton())
    reply.resolve(undefined)
    await tick()
    expect(document.querySelector('.db-tk-tell[data-bad]')?.textContent).toContain('和刚才不一样')
    pass(200)
    command()
    fireEvent.click(writeButton())
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(1)
    pass(601)
    command()
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(2)
    // 别处引起的重查（没经过这里的写入）也一样
    pass(1000)
    await say(talk())
    command()
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(2)
  })

  it('预览里的键盘：Tab 到标题、再到换项目；没有标题的照常往下走；想法那一条 ↩ 打开「记在哪」', async () => {
    const items = [
      item({ title: '改表' }), item({ n: 2, taskId: 'tsk_2', title: '已有的任务' }),
      { n: 3, kind: 'note' as const, title: '', body: '一句想法', project: null, target: { kind: 'inbox' as const, id: null, title: '' } },
    ]
    const many = talk({ previews: [version(items)] })
    const { bridge } = await home([many])
    await openParked(bridge, many)
    const row = (n: number): HTMLElement => document.querySelector<HTMLElement>(`.db-tk-item[data-n="${n}"]`)!
    const tab = (target: Element): boolean => fireEvent.keyDown(target, { key: 'Tab' })
    act(() => {
      row(1).focus()
    })
    expect(tab(row(1))).toBe(false)
    const title = screen.getByRole('textbox', { name: '标题' })
    tab(title)
    await tick()
    const project = row(1).querySelector<HTMLElement>('.db-tk-project')!
    expect(document.activeElement).toBe(project)
    expect(project.tabIndex).toBe(0)
    fireEvent.keyDown(project, { key: 'Escape' })
    expect(document.activeElement).toBe(row(1))
    // 没有拦下来，浏览器自己走到下一个能停的
    expect([tab(row(2)), tab(row(3))]).toEqual([true, true])
    act(() => {
      row(3).focus()
    })
    fireEvent.keyDown(row(3), { key: 'Enter' })
    await tick()
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: '收件箱' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    // 读屏按「去掉」和按 ⌫ 一样：焦点先到旁边那条
    for (const [n, next] of [[2, 3], [3, 2]] as const) {
      fireEvent.click(row(n).querySelector('.db-tk-x')!, { detail: 0 })
      expect(document.activeElement).toBe(row(next))
      expect(bridge.callsTo('talk.remove').at(-1)).toEqual({ talkId: many.id, n })
    }
  })

  it('还缺时长：按钮写还差什么，⌘↩ 把光标放到那一格，填完存成改动', async () => {
    const open = item()
    delete open.endAt
    const asking = talk({ previews: [version([open], { missing: [{ n: 1, what: 'duration' }] })], question: { kind: 'duration', items: [1], options: [{ id: 'a', minutes: 30 }] } })
    const { bridge } = await home([asking])
    await openParked(bridge, asking)
    pass(1000)
    expect(writeButton().textContent).toBe('还差第 1 条的时长')
    expect(screen.getByRole('group', { name: '「改图」大概多久？' })).toBeTruthy()
    expect(box().placeholder).toBe('回答它，或者说别的……')
    command()
    await tick()
    const cell = screen.getByRole('textbox', { name: '多久，或几点结束' })
    bridge.handle('talk.edit', () => ok(talk()))
    fireEvent.change(cell, { target: { value: '一小时' } })
    fireEvent.keyDown(cell, { key: 'Enter' })
    await tick()
    expect(bridge.callsTo('talk.edit')).toEqual([{ talkId: 'tlk_1', n: 1, patch: { endAt: at('2026-11-12', '16:00') } }])
    expect(bridge.callsTo('talk.write')).toEqual([])
  })
})

describe('草稿、折起、接着商量', () => {
  it('没发出去：话放回框里，说原因', async () => {
    const { bridge } = await home()
    bridge.handle('talk.send', () => fail('daybook/db/write-failed'))
    type('明天三点到四点改图')
    command()
    await tick()
    expect(box().value).toBe('明天三点到四点改图')
    expect(screen.getByRole('alert').textContent).toContain('保存失败')
  })

  it('每段各留各的半句，换页、重开窗口都在', async () => {
    const { bridge, controller } = await home([talk()])
    type('新的一段写到一半')
    await openParked(bridge)
    expect(box().value).toBe('')
    type('这一段写到一半')
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    expect(box().value).toBe('新的一段写到一半')
    expect(screen.getByText('有半句没发')).toBeTruthy()
    act(() => {
      controller.navigate({ name: 'focus' })
    })
    act(() => {
      controller.navigate({ name: 'home' })
    })
    await tick()
    expect(box().value).toBe('新的一段写到一半')
    cleanup()
    disposeControllers()
    await home([talk()], { storage: 'keep' })
    expect(box().value).toBe('新的一段写到一半')
  })

  it('放着的一段：条目照样列出，不展开也能写入、不要；点原话接着商量，画在最后；Esc 放回去', async () => {
    const early = talk({ startedAt: at(TODAY, '08:00'), messages: [{ id: 'm1', role: 'user', at: at(TODAY, '08:00'), text: '明天三点到四点改图', previewVersion: 1 }] })
    const asked = written({ id: 'tlk_2', startedAt: at(TODAY, '09:00'), fresh: false, results: [result({ objectId: 'blk_2', title: '看文献' })] })
    const { bridge } = await home([early, asked])
    bridge.handle('talk.drop', () => ok(talk({ state: 'dropped', live: false })))
    const row = document.querySelector<HTMLElement>('.db-tk-rec[data-talk="tlk_1"]')!
    expect(row.querySelector('.db-tk-span')?.textContent).toBe('周四 15:00–16:00')
    fireEvent.click(within(row).getByRole('button', { name: '写入 1 条，含周四' }))
    await tick()
    expect(bridge.callsTo('talk.write')).toEqual([{ talkId: 'tlk_1', version: 1 }])
    await openParked(bridge, early)
    expect(bridge.callsTo('talk.reopen')).toEqual([{ talkId: 'tlk_1' }])
    expect(document.querySelector('.db-tk-feed')?.lastElementChild?.matches('.db-tk-seg[data-talk="tlk_1"]')).toBe(true)
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    expect(document.querySelector('.db-tk-feed')?.firstElementChild?.getAttribute('data-talk')).toBe('tlk_1')
    expect(screen.getByText('还有 1 段没确认 ›')).toBeTruthy()
  })

  it('点「算了」：这一段折起，⌘Z 能放回来', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    bridge.handle('talk.drop', () => ok(talk({ state: 'dropped', live: false, fresh: true })))
      .handle('talk.undo', () => ok({ undone: [], refused: [], reopened: true, talkId: 'tlk_1' }))
    fireEvent.click(screen.getByRole('button', { name: '算了' }))
    await tick()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(screen.getByText('没写入')).toBeTruthy()
    fireEvent.keyDown(document.body, { key: 'z', code: 'KeyZ', metaKey: true })
    await tick()
    expect(bridge.callsTo('talk.undo')).toEqual([{ talkId: 'tlk_1' }])
    expect(agentStore.getState().openId).toBe('tlk_1')
  })

  it('同一段不在两个窗口里同时展开：小窗展开了，这边就折起；半句跟着走', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    const other = new BroadcastChannel('daybook.talk')
    try {
      other.postMessage({ key: 'tlk_1', text: '小窗里写的半句' })
      other.postMessage({ opened: 'tlk_1' })
      await tick(150)
      expect(agentStore.getState().openId).toBeNull()
      expect(agentStore.getState().drafts.tlk_1).toBe('小窗里写的半句')
    } finally {
      other.close()
    }
  })

  it('第一句就按了停：那段收走，话回到新的框里', async () => {
    const waiting = talk({ previews: [], live: false, busy: { since: NOW - 5000, step: 'reading-schedule' } })
    const { bridge, say } = await home()
    type('明天三点到四点改图')
    command()
    await tick()
    await say(waiting)
    expect(screen.getByText('在看日程')).toBeTruthy()
    bridge.handle('talk.stop', () => {
      bridge.emit('talk.event', { gone: 'tlk_1' })
      return ok({ text: '明天三点到四点改图' })
    })
    fireEvent.click(screen.getByRole('button', { name: '停' }))
    await tick()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(box().value).toBe('明天三点到四点改图')
  })
})

describe('没发出去的字哪一句都不丢（红线 1）', () => {
  const BUSY = { since: NOW - 5000, step: 'thinking' as const }

  it('等回话时又打了字再按「停」：退回的在前，后打的接在后面', async () => {
    const { bridge, say } = await home([talk()])
    await openParked(bridge)
    type('第 1 条推迟十分钟')
    command()
    await tick()
    await say(talk({ busy: BUSY }))
    type('再加一条取快递')
    bridge.handle('talk.stop', () => ok({ text: '第 1 条推迟十分钟' }))
    fireEvent.click(screen.getByRole('button', { name: '停' }))
    await tick()
    expect(box().value).toBe('第 1 条推迟十分钟\n再加一条取快递')
  })

  it('第一句就按停、这一段收走：等的时候又打的半句跟着话回到新的框里', async () => {
    const { bridge, say } = await home()
    type('明天三点改图')
    command()
    await tick()
    await say(talk({ previews: [], live: false, busy: BUSY }))
    type('还有，记得带笔')
    bridge.handle('talk.stop', () => {
      bridge.emit('talk.event', { gone: 'tlk_1' })
      return ok({ text: '明天三点改图' })
    })
    fireEvent.click(screen.getByRole('button', { name: '停' }))
    await tick()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(box().value).toBe('明天三点改图\n还有，记得带笔')
    expect(agentStore.getState().drafts).toEqual({ new: '明天三点改图\n还有，记得带笔' })
  })

  it('第一句就按停、回信比「收走」先到：话和半句照样回到新的框里', async () => {
    const { bridge, say } = await home()
    type('明天三点改图')
    command()
    await tick()
    await say(talk({ previews: [], live: false, busy: BUSY }))
    type('还有，记得带笔')
    bridge.handle('talk.stop', () => ok({ text: '明天三点改图' }))
    fireEvent.click(screen.getByRole('button', { name: '停' }))
    await tick()
    act(() => { bridge.emit('talk.event', { gone: 'tlk_1' }) })
    await tick()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(box().value).toBe('明天三点改图\n还有，记得带笔')
    expect(agentStore.getState().drafts).toEqual({ new: '明天三点改图\n还有，记得带笔' })
  })

  it('没发出去、期间又打了字：两段都在', async () => {
    const { bridge } = await home()
    for (const [method, keys] of [['talk.send', {}], ['talk.note', { altKey: true }]] as const) {
      const wait = Promise.withResolvers<undefined>()
      bridge.handle(method, async () => {
        await wait.promise
        return fail('daybook/db/write-failed')
      })
      type('这句发不出去')
      command(keys)
      type('新打的')
      wait.resolve(undefined)
      await tick()
      expect(box().value).toBe('这句发不出去\n新打的')
      pass(1000)
    }
  })

  it('有半句的一段从折起的记录写入、点「不要了」：半句接到新的框里', async () => {
    for (const [name, method, next] of [['写入 1 条，含周四', 'talk.write', written()], ['不要了', 'talk.drop', talk({ state: 'dropped', live: false })]] as const) {
      const { bridge, say } = await home([talk()])
      bridge.handle('talk.drop', () => ok(talk({ state: 'dropped', live: false })))
      type('新的一段写到一半')
      await openParked(bridge)
      type('顺便把图注也写了')
      fireEvent.keyDown(box(), { key: 'Escape' })
      await tick()
      expect(screen.getByText('有半句没发')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name }))
      await tick()
      expect(bridge.callsTo(method)).toHaveLength(1)
      await say(next)
      expect(box().value).toBe('新的一段写到一半\n顺便把图注也写了')
      expect(Object.keys(agentStore.getState().drafts)).toEqual(['new'])
      cleanup()
      disposeControllers()
    }
  })

  it('展开着点「算了」、它自己写入的也一样；小窗里展开着的归小窗搬', async () => {
    const { bridge, say } = await home([talk()])
    bridge.handle('talk.drop', () => ok(talk({ state: 'dropped', live: false, fresh: true })))
    await openParked(bridge)
    type('顺便把图注也写了')
    fireEvent.click(screen.getByRole('button', { name: '算了' }))
    await tick()
    expect(box().value).toBe('顺便把图注也写了')
    type('')
    const other = new BroadcastChannel('daybook.talk')
    try {
      other.postMessage({ key: 'tlk_1', text: '小窗里的半句' })
      other.postMessage({ opened: 'tlk_1' })
      await tick(150)
      await say(written())
      expect(box().value).toBe('')
      expect(agentStore.getState().drafts.tlk_1).toBe('小窗里的半句')
    } finally {
      other.close()
    }
  })

  it('恢复了别的数据、那一段没有了：半句搬到新的框里，不留在看不见的地方；读不到的先不动', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    type('这一段写到一半')
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    bridge.handle('talk.list', () => ok([])).handle('talk.get', () => fail('daybook/db/unavailable'))
    const changed = async (): Promise<void> => {
      act(() => {
        bridge.emit('data.changed', { kinds: ['all'] })
      })
      await tick(150)
    }
    await changed()
    expect(agentStore.getState().drafts).toEqual({ tlk_1: '这一段写到一半' })
    bridge.handle('talk.get', () => fail('daybook/not-found'))
    await changed()
    expect(agentStore.getState().drafts).toEqual({ new: '这一段写到一半' })
  })

  it('关窗口时开着的那一段，再打开时已经定了：它的半句也搬到新的框里', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    type('这一段写到一半')
    cleanup()
    disposeControllers()
    await home([written({ fresh: false })], { storage: 'keep' })
    await tick()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(box().value).toBe('这一段写到一半')
  })

  it('清除全部数据：两个窗口的半句都清掉，本地存储里也不留', async () => {
    const { bridge, controller } = await home([talk()])
    await openParked(bridge)
    type('段里的半句')
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    type('虚构的私密半句')
    globalThis.localStorage.setItem('daybook.talkDrafts.capture', JSON.stringify({ tlk_1: '小窗的半句' }))
    const told: unknown[] = []
    const other = new BroadcastChannel('daybook.talk')
    other.onmessage = (event) => {
      told.push(event.data)
    }
    bridge.handle('data.info', () => ok({ dataDir: '/tmp/x', dbPath: '/tmp/x/d.db', backupsDir: '/tmp/x/b', backupCount: 0 } as never)).handle('data.clear', () => {
      bridge.emit('data.changed', { kinds: ['all'] })
      return ok({})
    }).handle('talk.list', () => ok([])).handle('talk.get', () => fail('daybook/not-found'))
    act(() => {
      controller.navigate({ name: 'settings' })
    })
    await tick()
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await tick()
    const dialog = within(screen.getByRole('dialog', { name: '清除全部数据？' }))
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(dialog.getByRole('button', { name: '清除全部数据' }))
    await tick(150)
    expect(bridge.callsTo('data.clear')).toHaveLength(1)
    expect(agentStore.getState().drafts).toEqual({})
    for (const key of ['daybook.talkDrafts', 'daybook.talkDrafts.capture']) expect(globalThis.localStorage.getItem(key)).toBeNull()
    expect(told).toContainEqual({ forget: true })
    other.close()
  })
})

describe('第一次说给 Agent 之前先过说明（N-03、AT-41）', () => {
  it('写明发到哪、带上什么；取消不发，话留在框里；答应了才发，以后不再问', async () => {
    const { bridge } = await home([], { prefs: { aiNoticeAcknowledged: false } })
    bridge.handle('prefs.update', ({ patch }) => ok({ prefs: prefs({ aiNoticeAcknowledged: patch.aiNoticeAcknowledged === true }), shortcuts: [], saved: true }))
    type('明天三点到四点改图')
    command()
    await tick()
    const notice = screen.getByRole('alertdialog')
    expect(notice.textContent).toContain('web · 虚构模型')
    expect(notice.textContent).toContain('说明和想法的正文')
    fireEvent.click(within(notice).getByRole('button', { name: '取消' }))
    await tick()
    expect(bridge.callsTo('talk.send')).toEqual([])
    expect(box().value).toBe('明天三点到四点改图')
    command()
    await tick()
    fireEvent.click(screen.getByRole('button', { name: '知道了，继续' }))
    await tick()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { aiNoticeAcknowledged: true } }])
    expect(bridge.callsTo('talk.send')).toEqual([{ talkId: null, text: '明天三点到四点改图', context: {} }])
    type('再加一条')
    pass(1000)
    command()
    await tick()
    expect(bridge.callsTo('talk.send')).toHaveLength(2)
  })

  it('只记下、dsh 没开时存成想法不发给模型，不问；在小窗里答应过也不再问', async () => {
    const { bridge } = await home([], { prefs: { aiNoticeAcknowledged: false } })
    bridge.handle('talk.note', () => ok({ talkId: 'tlk_9' }))
    type('一句想法')
    command({ altKey: true })
    await tick()
    expect(bridge.callsTo('talk.note')).toHaveLength(1)
    act(() => {
      bridge.emit('app.status', status())
    })
    type('换一张封面')
    command()
    await tick()
    expect(bridge.callsTo('talk.send')).toHaveLength(1)
    bridge.handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    act(() => {
      bridge.emit('app.status', online())
    })
    type('四点取快递')
    command()
    await tick()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(bridge.callsTo('talk.send')).toHaveLength(2)
  })
})

describe('长回答', () => {
  it('同一条消息的字陆续到：后来的段落接着往下出', async () => {
    const answer = (text: string): Talk => talk({
      previews: [], live: false, busy: { since: Date.now(), step: 'thinking' },
      messages: [{ id: 'm1', role: 'user', at: Date.now(), text: '我现在该做什么' }, { id: 'm2', role: 'agent', at: Date.now(), text }],
    })
    const { say } = await home()
    type('我现在该做什么')
    command()
    await tick()
    await say(answer('先把对比实验跑完。'))
    expect(screen.getByText('先把对比实验跑完。')).toBeTruthy()
    await say(answer('先把对比实验跑完。\n\n四点以后再回邮件。\n\n晚上空着。'))
    // act 里的计时器到点以后，要等它退出才画：一段一段等
    await tick(300)
    await tick(300)
    expect(screen.getByText('四点以后再回邮件。')).toBeTruthy()
    expect(screen.getByText('晚上空着。')).toBeTruthy()
  })
})

describe('写入以后', () => {
  async function wrote(): Promise<Shown> {
    const shown = await home([talk()])
    await openParked(shown.bridge)
    pass(1000)
    command()
    await tick()
    await shown.say(written())
    return shown
  }

  it('折成记录，行尾写已写入和撤回；光标在新的框里', async () => {
    await wrote()
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(document.querySelector('.db-tk-wrote')?.textContent).toBe('已写入 1 条撤回⌘Z')
    expect(document.activeElement).toBe(box())
    expect(box().placeholder).toBe('说点什么：做了什么，或要做什么')
  })

  it('⌘Z 撤回写入的这一段并重新展开；框里打过字，⌘Z 归文字，键标也不写了', async () => {
    const { bridge, say } = await wrote()
    bridge.handle('talk.undo', () => ok({ undone: [1], refused: [], reopened: true, talkId: 'tlk_1' }))
    type('先')
    expect(document.querySelector('.db-tk-wrote')?.textContent).toBe('已写入 1 条撤回')
    fireEvent.keyDown(box(), { key: 'z', code: 'KeyZ', metaKey: true })
    await tick()
    expect(bridge.callsTo('talk.undo')).toEqual([])
    type('')
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))
    await tick()
    await say(talk())
    expect(bridge.callsTo('talk.undo')).toEqual([{ talkId: 'tlk_1' }])
    expect(document.querySelector('.db-tk-seg')).toBeTruthy()
  })

  it('手改过的不直接撤：说明原因，点「仍然撤回」才撤', async () => {
    const { bridge } = await wrote()
    bridge.handle('talk.undo', ({ force }) => ok(force === true
      ? { undone: [1], refused: [], reopened: false, talkId: 'tlk_1' }
      : { undone: [], refused: [{ n: 1, title: '改图', reason: 'done' }], reopened: false, talkId: 'tlk_1' }))
    fireEvent.click(screen.getByRole('button', { name: '撤回⌘Z' }))
    await tick()
    expect(screen.getByText('「改图」你后来勾了完成')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '仍然撤回' }))
    await tick()
    expect(bridge.callsTo('talk.undo')).toEqual([{ talkId: 'tlk_1' }, { talkId: 'tlk_1', force: true }])
    expect(screen.queryByText('「改图」你后来勾了完成')).toBeNull()
  })

  it('有一句它还没看就写了：那句放回框里', async () => {
    const stuck = talk({ problem: { kind: 'failed', error: { code: 'daybook/llm/timeout' } } })
    const { bridge, say } = await home([stuck])
    await openParked(bridge, stuck)
    bridge.handle('talk.write', () => ok({ wrote: [1], left: [], differs: false, unseen: '第 1 条改成四点' }))
    pass(1000)
    fireEvent.click(writeButton())
    await tick()
    await say(written())
    expect(box().value).toBe('第 1 条改成四点')
  })

  it('在别的页面写入：弹一句带撤回', async () => {
    const { controller, bridge, say } = await home([talk()])
    act(() => {
      controller.navigate({ name: 'week' })
    })
    fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ', metaKey: true })
    await tick()
    expect(document.querySelector('.db-tk-float .db-tk-composer')).toBeTruthy()
    bridge.handle('talk.reopen', () => ok(talk()))
    fireEvent.click(screen.getByRole('button', { name: '周四 改图，还没确认 ›' }))
    await tick()
    expect(document.querySelector('.db-tk-float .db-tk-seg')).toBeTruthy()
    await say(written())
    expect(document.querySelector('.db-tk-float')).toBeNull()
    expect(controller.state.toasts.map(toast => [toast.text, toast.action?.label])).toEqual([['已写入 1 条', '撤回']])
  })
})

describe('没有回应、dsh 没开', () => {
  it('没有回应时框空着 ⌘↩ 是再试，不写旧的预览', async () => {
    const stuck = talk({ problem: { kind: 'failed', error: { code: 'daybook/llm/timeout' } } })
    const { bridge } = await home([stuck])
    await openParked(bridge, stuck)
    bridge.handle('talk.retry', () => ok({ talkId: 'tlk_1' }))
    pass(1000)
    expect(screen.getByText('没有回应')).toBeTruthy()
    expect(screen.getByRole('button', { name: '再试⌘↩' })).toBeTruthy()
    expect(writeButton().textContent).toBe('写入 1 条，含周四')
    command()
    command()
    await tick()
    expect(bridge.callsTo('talk.retry')).toEqual([{ talkId: 'tlk_1' }])
    expect(bridge.callsTo('talk.write')).toEqual([])
  })

  it('dsh 没开：框照常能写，只有一个「存成想法」，旁边能打开 dsh', async () => {
    const { bridge } = await home([], { host: status() })
    expect(screen.getByText('dsh 没开，先存成想法')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /只记下/ })).toBeNull()
    type('换一张封面')
    fireEvent.click(screen.getByRole('button', { name: '存成想法⌘↩' }))
    await tick()
    // 由主进程存成想法，界面照样发
    expect(bridge.callsTo('talk.send')).toEqual([{ talkId: null, text: '换一张封面', context: {} }])
    bridge.handle('app.openDsh', () => ok({ opened: true, navigated: true }))
    fireEvent.click(screen.getByRole('button', { name: '打开 dsh' }))
    expect(bridge.callsTo('app.openDsh')).toEqual([{ target: 'app' }])
  })

  it('dsh 开着但 Agent 用不了：不说「dsh 没开」；能用了马上换回来', async () => {
    const { bridge } = await home([], { host: online(false) })
    expect(screen.getByText('dsh 的 Agent 用不了，先存成想法')).toBeTruthy()
    act(() => {
      bridge.emit('app.status', online())
    })
    expect(screen.getByRole('button', { name: '能看到全部内容' })).toBeTruthy()
  })
})

describe('说不了话的几种原因各说各的（A-05、A-07）', () => {
  const HOSTS = online().hosts
  const host = (fields: Partial<HostView>): HostView => ({ ...HOSTS[0]!, ...fields })
  const off = (): string => document.querySelector('.db-tk-off')?.textContent ?? ''

  it('选定的不在线能就地改用在线的那个；没选过、正在连、没有模型也不说成「dsh 没开」', async () => {
    const away = status({ connection: 'connected', preferredProfile: 'web', activeHostId: null, hosts: [host({ id: 'h2', profile: 'work' })] })
    const { bridge, controller } = await home([], { host: away })
    bridge.handle('app.selectHost', () => ok({}))
    const now = (next: Partial<AppStatus>): void => {
      act(() => {
        bridge.emit('app.status', status(next))
      })
    }
    expect(off()).toBe('web 不在线，先存成想法改用 work')
    fireEvent.click(screen.getByRole('button', { name: '改用 work' }))
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'h2' }])
    now({ connection: 'connecting' })
    expect(off()).toBe('正在连接 dsh，先存成想法')
    now({ connection: 'error', connectionError: { code: 'daybook/internal' } })
    expect(off()).toBe('和 dsh 的连接出错了，先存成想法去设置')
    now({ connection: 'connected', activeHostId: 'h1', hosts: [host({ id: 'h1', modelAvailable: false, agentAvailable: false })] })
    expect(off()).toBe('dsh 里还没有模型，先存成想法打开 dsh')
    now({ connection: 'connected', activeHostId: null, hosts: [host({ id: 'h1' }), host({ id: 'h2', profile: 'desktop' })] })
    expect(off()).toBe('还没选发给哪个 dsh，先存成想法去选择')
    fireEvent.click(screen.getByRole('button', { name: '去选择' }))
    expect(controller.state.page).toEqual({ name: 'settings' })
  })

  it('能点的按钮不在会截断的那段字里', async () => {
    await home([], { host: status() })
    expect(screen.getByRole('button', { name: '打开 dsh' }).closest('.db-tk-small')).toBeNull()
  })
})

describe('记录', () => {
  it('手动排到别的日子的，前面写是哪天', async () => {
    const manual = (id: string, date: string) => ({
      id, at: NOW, kind: 'block' as const, objectKind: 'block' as const, objectId: id, title: id, startAt: at(date, '14:00'), endAt: at(date, '15:00'), project: null, done: false, later: [],
    })
    const bridge = mainBridge().handle('talk.day', ({ date }) => ok({
      date, isToday: true, manual: [manual('blk_a', TODAY), manual('blk_b', '2026-11-12')], late: [], stale: [], wrap: { ready: false, items: [], done: [] },
    }))
    await home([], { bridge })
    expect([...document.querySelectorAll('[data-manual] .db-tk-span')].map(one => one.textContent)).toEqual(['14:00–15:00', '周四 14:00–15:00'])
  })

  it('「看这段」把那一段滚到眼前再闪；很早以前那天的，等读到了再滚', async () => {
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      ids.push(this.getAttribute('data-talk') ?? '')
    })
    const ids: string[] = []
    const old = written({ id: 'tlk_old', date: '2026-11-03', startedAt: at('2026-11-03', '09:00'), fresh: false })
    const { bridge, controller } = await home([written({ fresh: false })])
    act(() => {
      showTalk('tlk_1')
    })
    await tick()
    expect(ids).toEqual(['tlk_1'])
    expect(document.querySelector('.db-tk-rec[data-talk="tlk_1"] .db-tk-history')).toBeTruthy()
    bridge.handle('talk.list', ({ date }) => ok(date === '2026-11-03' ? [old] : [written({ fresh: false })]))
    act(() => {
      showTalk('tlk_old', '2026-11-03')
    })
    await tick(150)
    expect(controller.state.page).toEqual({ name: 'home', date: '2026-11-03' })
    expect(ids).toEqual(['tlk_1', 'tlk_old'])
    expect(agentStore.getState().seek).toBeNull()
    scrolled.mockRestore()
  })

  it('按钮、收尾撤回时发现后来改过：说明改了什么，点「仍然撤回」才撤', async () => {
    const offered = talk({ previews: [], live: false, offers: [{ id: 'o1', action: 'start-focus', title: '写引言', done: true }], messages: [{ id: 'm1', role: 'user', at: NOW, text: '开始专注：写引言' }], question: { kind: 'model', text: '还要别的吗？', options: [] } })
    const { bridge } = await home([offered])
    await openParked(bridge, offered)
    bridge.handle('talk.undo', ({ force }) => ok({ undone: [], refused: force === true ? [] : [{ n: 0, title: '写引言', reason: 'focused' }], reopened: false, talkId: 'tlk_1' }))
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))
    await tick()
    expect(screen.getByText('「写引言」已经记了一段专注')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '仍然撤回' }))
    await tick()
    expect(bridge.callsTo('talk.undo')).toEqual([{ talkId: 'tlk_1', offerId: 'o1' }, { talkId: 'tlk_1', offerId: 'o1', force: true }])
    expect(screen.queryByText('「写引言」已经记了一段专注')).toBeNull()
  })
})

describe('没定时间', () => {
  const one = taskItem(task({ id: 'tsk_a', title: '甲任务' }))
  const region = () => within(screen.getByRole('region', { name: '没定时间' }))

  it('一条都没有时也能加；加的不带截止和时段', async () => {
    const { controller } = await home()
    fireEvent.click(region().getByRole('button', { name: '加一条没定时间的任务' }))
    await tick()
    expect(controller.state.taskForm).toEqual({ projectId: null, selectAfterCreate: false })
    expect(screen.getByRole('dialog', { name: '新建任务' })).toBeTruthy()
  })

  it('行尾直接开始专注；右键、⇧F10 是和待办栏同一份菜单', async () => {
    const { bridge } = await home([], { bridge: mainBridge().handle('tasks.list', () => ok([one])) })
    fireEvent.click(region().getByRole('button', { name: '开始专注' }))
    await settle()
    expect(bridge.callsTo('sessions.start')).toHaveLength(1)
    fireEvent.contextMenu(region().getByRole('button', { name: '甲任务' }))
    await settle()
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(expect.arrayContaining(['开始专注', '安排时间…', '归档任务']))
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await settle()
    fireEvent.keyDown(region().getByRole('button', { name: '甲任务' }), { key: 'F10', shiftKey: true })
    await settle()
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('拖进日程又取消：不留选中；在周视图选过的待办也不带进来', async () => {
    const { controller } = await home([], { bridge: mainBridge().handle('tasks.list', () => ok([one])) })
    // jsdom 没有 DragEvent，clientY 要自己补在事件上。
    const drop = createEvent.drop(document.querySelector('.db-week-col[data-day]')!, { dataTransfer: { types: ['text/x-db-task'], getData: () => 'tsk_a' } })
    Object.defineProperty(drop, 'clientY', { value: 100 })
    fireEvent(document.querySelector('.db-week-col[data-day]')!, drop)
    await settle()
    const title = (): string | undefined => document.querySelector<HTMLInputElement>('.db-quick-title')?.value
    expect(title()).toBe('甲任务')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await settle()
    expect(controller.state.selectedTodo).toBeNull()
    act(() => {
      controller.selectTodo('tsk_a')
    })
    fireEvent.keyDown(document.body, { key: 'n', code: 'KeyN', metaKey: true })
    await settle()
    expect(title()).toBe('')
  })
})

describe('⌃⌥O', () => {
  const compose = async ({ bridge }: Shown): Promise<void> => {
    act(() => {
      bridge.emit('ui.compose', {})
    })
    await tick(120)
  }

  it('在别的页、开着任务详情：到「今天」，光标在输入框里，没有开着的详情', async () => {
    const shown = await home([talk()])
    await openParked(shown.bridge)
    act(() => {
      shown.controller.navigate({ name: 'settings' })
    })
    await compose(shown)
    expect(shown.controller.state.page).toEqual({ name: 'home' })
    expect(document.activeElement).toBe(box())
    // 正在商量的那一段还展开着
    expect(document.querySelector('.db-tk-seg')).toBeTruthy()
  })

  it('没改过的对话框关掉再过去；改了没存的不走，提醒一声，连按只留一条', async () => {
    const shown = await home()
    act(() => {
      shown.controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    await compose(shown)
    expect(document.querySelector('[aria-modal="true"]')).toBeNull()
    act(() => {
      shown.controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    const title = within(screen.getByRole('dialog', { name: '新建任务' })).getByRole('textbox', { name: '标题' })
    fireEvent.keyDown(title, { key: 'x' })
    fireEvent.change(title, { target: { value: '写到一半' } })
    await compose(shown)
    await compose(shown)
    expect(document.querySelector('[aria-modal="true"]')).toBeTruthy()
    expect(shown.controller.state.toasts.map(toast => toast.text)).toEqual(['这里还有没存的，先存下或取消'])
  })

  it('比偏好先到：读到上次的页面后不再跳走', async () => {
    let answer: (() => void) | null = null
    const bridge = mainBridge().handle('prefs.get', () => new Promise((resolve) => {
      answer = () => {
        resolve(ok(prefs({ lastPage: { name: 'week' } })))
      }
    }))
    const mounting = mountMain(bridge)
    await tick()
    act(() => {
      bridge.emit('ui.compose', {})
      answer?.()
    })
    const { controller } = await mounting
    expect(controller.state.page).toEqual({ name: 'home' })
  })
})

describe('上面一块贴底', () => {
  it('内容变高跟到底；自己往上翻过就不拉，来了新预览说一声，点了回到底', async () => {
    let high = 1000
    const sizes: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(run: () => void) {
        sizes.push(run)
      }

      observe(): void {}
      disconnect(): void {}
    })
    const tops = (name: 'scrollHeight' | 'clientHeight', value: () => number): void => {
      vi.spyOn(HTMLElement.prototype, name, 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('db-home-top') ? value() : 0
      })
    }
    // jsdom 里这两个属性在 Element 上：先在 HTMLElement 上放一份才能换
    for (const name of ['scrollHeight', 'clientHeight'] as const) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => 0 })
    tops('scrollHeight', () => high)
    tops('clientHeight', () => 400)
    const grow = (to: number): void => {
      high = to
      act(() => {
        for (const run of sizes) run()
      })
    }
    try {
      const { bridge, say } = await home([talk()])
      const top = document.querySelector<HTMLElement>('.db-home-top')!
      expect(top.scrollTop).toBe(1000)
      await openParked(bridge)
      grow(1400)
      expect(top.scrollTop).toBe(1400)
      top.scrollTop = 100
      fireEvent.scroll(top)
      grow(1500)
      expect(top.scrollTop).toBe(100)
      await say(talk({ previews: [version([item()]), version([item({ title: '改表' })], { version: 2, delta: { changed: [1], added: [], removed: [] } })] }))
      fireEvent.click(screen.getByRole('button', { name: '有新预览 ↓' }))
      expect(top.scrollTop).toBe(1500)
      expect(screen.queryByRole('button', { name: '有新预览 ↓' })).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      for (const name of ['scrollHeight', 'clientHeight'] as const) Reflect.deleteProperty(HTMLElement.prototype, name)
    }
  })
})

describe('收个尾', () => {
  it('清单在上面，写一句把那段时间带进框里；完成了就地变成结果，能撤', async () => {
    const wrap = {
      ready: true, done: [],
      items: [
        { id: 'block:tsk_1', kind: 'block' as const, title: '补测试', startAt: at(TODAY, '08:00'), endAt: at(TODAY, '09:00'), taskId: 'tsk_1', project: null, actions: ['done', 'tomorrow', 'skip'] as const },
        { id: 'gap:1', kind: 'gap' as const, title: '', startAt: at(TODAY, '08:30'), endAt: at(TODAY, '09:30'), project: null, actions: ['write'] as const },
      ].map(one => ({ ...one, actions: [...one.actions] })),
    }
    const day = { date: TODAY, isToday: true, manual: [], late: [], stale: [], wrap }
    const bridge = mainBridge()
      .handle('talk.day', () => ok(day))
      .handle('talk.wrap', () => ok({ ...day, wrap: { ...wrap, done: [{ itemId: 'block:tsk_1', action: 'done', title: '补测试' }] } }))
    await home([], { bridge })
    fireEvent.click(screen.getByRole('button', { name: '收个尾 2 处 ›' }))
    await tick()
    const list = within(screen.getByRole('region', { name: '收个尾' }))
    fireEvent.click(list.getByRole('button', { name: '写一句' }))
    expect(document.querySelector('.db-ag-point')?.textContent).toBe('今天 08:30–09:30')
    fireEvent.click(list.getByRole('button', { name: '完成了' }))
    await settle()
    expect(bridge.callsTo('talk.wrap')).toEqual([{ date: TODAY, itemId: 'block:tsk_1', action: 'done' }])
    expect(document.querySelector('.db-ag-wu-item[data-solved]')?.textContent).toBe('补测试　完成了撤回')
  })

  it('键盘按完：焦点到下一条的第一个按钮，没有下一条到输入框；鼠标点的不抢', async () => {
    const one = (id: string, title: string) => ({ id, kind: 'block' as const, title, startAt: at(TODAY, '08:00'), endAt: at(TODAY, '09:00'), taskId: id, project: null, actions: ['done' as const, 'skip' as const] })
    const items = [one('a', '甲'), one('b', '乙'), one('c', '丙')], done: Array<{ itemId: string; action: 'skip'; title: string }> = []
    const day = () => ({ date: TODAY, isToday: true, manual: [], late: [], stale: [], wrap: { ready: true, items, done: [...done] } })
    const bridge = mainBridge().handle('talk.day', () => ok(day())).handle('talk.wrap', ({ itemId }) => {
      done.push({ itemId, action: 'skip', title: itemId })
      return ok(day())
    })
    await home([], { bridge })
    fireEvent.click(screen.getByRole('button', { name: '收个尾 3 处 ›' }))
    await tick()
    const skip = async (index: number, detail: number): Promise<void> => {
      const button = screen.getAllByRole('button', { name: '先不管' })[index]!
      button.focus()
      fireEvent.click(button, { detail })
      await tick()
    }
    await skip(0, 0)
    expect(document.activeElement).toBe(screen.getAllByRole('button', { name: '完成了' })[0])
    await skip(0, 1)
    expect(document.activeElement).toBe(document.body)
    await skip(0, 0)
    expect(document.activeElement).toBe(box())
  })

  it('键盘按［撤回］：焦点回到这一条重新露出来的第一个按钮', async () => {
    const items = [{ id: 'block:a', kind: 'block' as const, title: '甲', startAt: at(TODAY, '08:00'), endAt: at(TODAY, '09:00'), taskId: 'a', project: null, actions: ['done' as const, 'skip' as const] }]
    let done: Array<{ itemId: string; action: 'skip'; title: string }> = [{ itemId: 'block:a', action: 'skip', title: '甲' }]
    const day = () => ({ date: TODAY, isToday: true, manual: [], late: [], stale: [], wrap: { ready: true, items, done } })
    const bridge = mainBridge().handle('talk.day', () => ok(day())).handle('talk.wrap', () => {
      done = []
      return ok(day())
    })
    await home([], { bridge })
    fireEvent.click(screen.getByRole('button', { name: /收个尾/ }))
    await tick()
    const back = screen.getByRole('button', { name: '撤回' })
    back.focus()
    fireEvent.click(back)
    await tick()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '完成了' }))
  })
})

describe('对话里的［删掉］', () => {
  it('键盘按完：焦点到下一条的按钮，都做完了到输入框', async () => {
    const offer = (id: string, done = false) => ({ id, action: 'remove-block' as const, title: id, done })
    const base = (first: boolean, second: boolean): Talk => talk({ previews: [], live: false, offers: [offer('o1', first), offer('o2', second)], question: { kind: 'model', text: '还要别的吗？', options: [] } })
    const { bridge, say } = await home([base(false, false)])
    await openParked(bridge, base(false, false))
    bridge.handle('talk.offer', () => ok(base(true, false)))
    const press = async (next: Talk): Promise<void> => {
      const button = screen.getAllByRole('button', { name: '删掉' })[0]!
      button.focus()
      fireEvent.click(button)
      await say(next)
    }
    await press(base(true, false))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '删掉' }))
    await press(base(true, true))
    expect(document.activeElement).toBe(box())
  })
})

describe('读屏播报', () => {
  const aloud = (): string => document.querySelector('.db-tk-aloud')?.textContent ?? ''
  const mine = { id: 'm1', role: 'user' as const, at: NOW, text: '我现在该做什么' }
  const busy = { since: NOW, step: 'thinking' as const }

  it('回答等说完了念第一段，不跟着字念；提问念问题；没有回应也说', async () => {
    const { say } = await home()
    const reply = (text: string) => ({ id: 'm2', role: 'agent' as const, at: NOW, text })
    const base = { previews: [], live: false }
    await say(talk({ ...base, messages: [mine], busy }))
    await say(talk({ ...base, messages: [mine, reply('先跑实验。')], busy }))
    expect(aloud()).toBe('')
    await say(talk({ ...base, messages: [mine, reply('先跑实验。\n\n四点再回邮件。')] }))
    expect(aloud()).toBe('先跑实验。')
    await say(talk({ ...base, messages: [mine], busy }))
    expect(aloud()).toBe('')
    const question = { kind: 'model' as const, text: '是哪个实验？', options: [] }
    await say(talk({ ...base, messages: [mine], question }))
    expect(aloud()).toBe('是哪个实验？')
    await say(talk({ ...base, messages: [mine], question, busy }))
    await say(talk({ ...base, messages: [mine], question, problem: { kind: 'failed', error: { code: 'daybook/llm/timeout' } } }))
    expect(aloud()).toBe('没有回应')
  })
})

describe('改规则的预览、现在的时刻', () => {
  it('第二行写这个文件管什么，自己加的不写；没有时段可拖就不提日历', async () => {
    const rule = (n: number, file: string): TalkItem => ({ n, kind: 'rule', title: file, project: null, file, lines: [{ type: 'add', text: '新的一句' }] })
    const shown = talk({ previews: [version([rule(1, 'PRIORITIES.md'), rule(2, 'mine.md')])] })
    const { bridge, say } = await home([shown])
    await openParked(bridge, shown)
    expect([...document.querySelectorAll('.db-tk-preview[data-live] .db-tk-what')].map(one => one.textContent)).toEqual(['PRIORITIES.md项目的先后+新的一句', 'mine.md+新的一句'])
    expect(screen.queryByText('也可以直接改上面的，或在日历上拖')).toBeNull()
    await say(talk())
    expect(screen.getByText('也可以直接改上面的，或在日历上拖')).toBeTruthy()
  })

  it('输入框左边和日历的蓝线是同一个时刻，整分才走', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let now = at(TODAY, '15:20') + 40_000
      await mountMain(mainBridge().handle('talk.list', () => ok([])), { name: 'home' }, { now: () => now })
      const read = () => [document.querySelector('.db-home-row time')?.textContent, document.querySelector('.db-now-chip')?.textContent]
      expect(read()).toEqual(['15:20', '15:20'])
      const wait = (ms: number): void => {
        act(() => {
          now += ms
          vi.advanceTimersByTime(ms)
        })
      }
      wait(19_000)
      expect(read()).toEqual(['15:20', '15:20'])
      wait(1000)
      expect(read()).toEqual(['15:21', '15:21'])
      wait(60_000)
      expect(read()).toEqual(['15:22', '15:22'])
    } finally {
      vi.useRealTimers()
    }
  })
})

/** 键盘按的：先有焦点，click 的 detail 是 0。 */
async function pressKey(button: HTMLElement): Promise<void> {
  button.focus()
  fireEvent.click(button, { detail: 0 })
  await tick()
}
const DAY_END = at(TODAY, '23:59')
const css = (file: string): string => readFileSync(join(import.meta.dirname, '../../../src/app/renderer/styles', file), 'utf8')

describe('按完按钮，焦点不掉到 body', () => {
  it('再试、恢复、只记下、去掉标签：回到输入框', async () => {
    const silent = talk({ problem: { kind: 'failed', error: { code: 'daybook/llm/timeout' } } })
    const { bridge, say } = await home([silent])
    await openParked(bridge, silent)
    bridge.handle('talk.retry', () => ok({ talkId: 'tlk_1' }))
    const retry = screen.getByRole('button', { name: /^再试/ })
    retry.focus()
    fireEvent.click(retry, { detail: 0 })
    await say(talk({ busy: { since: NOW, step: 'thinking' } }))
    expect(document.activeElement).toBe(box())
    await say(talk({ previews: [version([item()], { removed: [{ n: 2, title: '看稿' }] })] }))
    bridge.handle('talk.restore', () => ok(talk()))
    await pressKey(screen.getByRole('button', { name: '恢复' }))
    expect(document.activeElement).toBe(box())
    bridge.handle('talk.note', () => ok({ talkId: 'tlk_9' }))
    type('一句想法')
    await pressKey(screen.getByRole('button', { name: '只记下' }))
    expect(document.activeElement).toBe(box())
    act(() => {
      pointAt({ kind: 'task', id: 'tsk_1', label: '写引言' })
    })
    await pressKey(screen.getByRole('button', { name: /写引言/ }))
    expect(document.querySelector('.db-ag-point')).toBeNull()
    expect(document.activeElement).toBe(box())
  })

  it('折起的记录里写入、不要了：键盘按的到下一段没确认的原话，没有就回输入框；鼠标点的回输入框', async () => {
    const parked = (id: string, time: string): Talk => talk({ id, startedAt: at(TODAY, time), messages: [{ id: 'm1', role: 'user', at: at(TODAY, time), text: id, previewVersion: 1 }] })
    const { bridge, say } = await home([parked('tlk_a', '08:00'), parked('tlk_b', '08:10'), parked('tlk_c', '08:20')])
    bridge.handle('talk.drop', ({ talkId }) => ok(talk({ id: talkId, state: 'dropped', live: false })))
    const row = (id: string): HTMLElement => document.querySelector<HTMLElement>(`.db-tk-rec[data-talk="${id}"]`)!
    const write = within(row('tlk_a')).getByRole('button', { name: /^写入/ })
    write.focus()
    fireEvent.click(write, { detail: 0 })
    await say(written({ id: 'tlk_a', fresh: false }))
    // 不停在下一段的［写入］上：按住回车会一路写下去
    expect(document.activeElement).toBe(row('tlk_b').querySelector('.db-tk-words'))
    const drop = within(row('tlk_b')).getByRole('button', { name: '不要了' })
    drop.focus()
    fireEvent.click(drop, { detail: 1 })
    await tick()
    expect(document.activeElement).toBe(box())
    await pressKey(within(row('tlk_c')).getByRole('button', { name: '不要了' }))
    expect(document.activeElement).toBe(box())
  })

  it('点开的记录里撤回一条、整段撤回', async () => {
    const two = (undone: boolean, state: Talk['state'] = 'written'): Talk => written({ state, fresh: false, results: [result({ undone }), result({ n: 2, objectId: 'blk_2', title: '看稿', undone: state === 'undone' })] })
    const { bridge, say } = await home([two(false)])
    bridge.handle('talk.undo', () => ok({ undone: [1], refused: [], reopened: false, talkId: 'tlk_1' }))
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-rec .db-tk-words')!)
    await tick()
    const undo = async (name: string, next: Talk): Promise<void> => {
      const button = screen.getAllByRole('button', { name })[0]!
      button.focus()
      fireEvent.click(button, { detail: 0 })
      await say(next)
    }
    await undo('撤回', two(true))
    expect(document.activeElement).toBe(screen.getAllByRole('button', { name: '撤回' })[0])
    await undo('整段撤回', two(true, 'undone'))
    expect(document.activeElement).toBe(box())
  })

  it('浮窗收起：焦点还给呼出它之前的地方', async () => {
    const { bridge, controller, say } = await home([talk()])
    act(() => {
      controller.navigate({ name: 'week' })
    })
    await tick()
    const before = document.querySelector<HTMLElement>('.db-nav-btn')!
    const summon = async (): Promise<void> => {
      before.focus()
      fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ', metaKey: true })
      await tick()
      expect(document.activeElement).toBe(box())
    }
    bridge.handle('talk.reopen', () => ok(talk())).handle('talk.drop', () => ok(talk({ state: 'dropped', live: false })))
    await summon()
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-float .db-tk-parked')!)
    await tick()
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    expect(document.querySelector('.db-tk-float')).toBeNull()
    expect(document.activeElement).toBe(before)
    await summon()
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-float .db-tk-parked')!)
    await tick()
    await pressKey(screen.getByRole('button', { name: '算了' }))
    expect(document.activeElement).toBe(before)
    bridge.handle('talk.note', () => ok({ talkId: 'tlk_9' }))
    await say(talk({ state: 'dropped', live: false }))
    await summon()
    type('一句想法')
    command({ altKey: true })
    await tick()
    expect(document.activeElement).toBe(before)
  })
})

describe('换日子、过零点', () => {
  const later = (now: { value: number }, ms: number): void => {
    act(() => {
      now.value += ms
      window.dispatchEvent(new Event('focus'))
    })
  }

  it('⌘[ ⌘] 翻日子：还是同一个输入框，光标和字都在', async () => {
    await home()
    const input = box()
    input.focus()
    type('翻日子前打的')
    for (const key of ['[', ']']) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key, code: key === '[' ? 'BracketLeft' : 'BracketRight', metaKey: true })
      await tick()
      expect(box()).toBe(input)
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe('翻日子前打的')
    }
  })

  it('翻走时焦点在记录里：那一处没了，回到输入框', async () => {
    await home([written({ fresh: false })])
    document.querySelector<HTMLElement>('.db-tk-rec .db-tk-words')!.focus()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: '[', code: 'BracketLeft', metaKey: true })
    await tick()
    expect(document.activeElement).toBe(box())
  })

  it('框里打着字过零点：换了天，光标和字都还在', async () => {
    const now = { value: DAY_END }
    await home([], { now: () => now.value })
    const input = box()
    input.focus()
    type('零点前打的')
    later(now, 90_000)
    await tick()
    expect(document.querySelector('h1')?.parentElement?.textContent).toContain('11 月 12 日')
    expect(document.activeElement).toBe(input)
    type(`${input.value}，接着打`)
    expect(box().value).toBe('零点前打的，接着打')
  })

  it('正商量着一段过零点：那一段和半句跟到新的一天，不闪没；放下以后才合成页首那一行', async () => {
    const now = { value: DAY_END }
    const started = talk({ startedAt: DAY_END })
    const { bridge, controller } = await home([started], { now: () => now.value })
    await openParked(bridge, started)
    type('过零点的半句')
    const segment = document.querySelector('.db-tk-seg')!
    const expired = talk({ startedAt: DAY_END, expired: true })
    const day = Promise.withResolvers<undefined>()
    bridge.handle('talk.list', () => ok([expired])).handle('talk.day', async ({ date }) => {
      await day.promise
      return ok({
        date, isToday: true, manual: [], late: [], stale: [{ talkId: 'tlk_1', date: TODAY, title: '改图', count: 1 }], wrap: { ready: false, items: [], done: [] },
      })
    })
    later(now, 90_000)
    expect(controller.state.today).toBe('2026-11-12')
    // 新的一天的记录还没读到，那一段也在
    expect(document.querySelector('.db-tk-seg')).toBe(segment)
    day.resolve(undefined)
    await tick(150)
    expect(document.querySelector('.db-tk-seg')).toBe(segment)
    expect(box().value).toBe('过零点的半句')
    expect(document.querySelector('.db-tk-stale')).toBeNull()
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    expect(document.querySelector('.db-tk-stale')?.textContent).toContain('改图')
    expect(document.querySelector('.db-tk-rec')).toBeNull()
    expect(screen.queryByText('还有 1 段没确认 ›')).toBeNull()
  })

  it('时刻写着 00:00，标题也是新的一天', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      let now = DAY_END + 30_000
      await mountMain(mainBridge().handle('talk.list', () => ok([])), { name: 'home' }, { now: () => now })
      act(() => {
        now += 30_000
        vi.advanceTimersByTime(30_000)
      })
      expect(document.querySelector('.db-home-row time')?.textContent).toBe('00:00')
      expect(document.querySelector('h1')?.parentElement?.textContent).toContain('11 月 12 日')
    } finally {
      vi.useRealTimers()
    }
  })

  it('翻篇的段从列表里放走之前先重读索引：它写入的块不会变成「AI」', async () => {
    const { bridge } = await home([written({ fresh: false })])
    bridge.handle('talk.list', () => ok([])).handle('talk.index', () => ok({ objectIds: ['blk_1'], days: [{ date: TODAY, count: 1 }] }))
    act(() => {
      bridge.emit('data.changed', { kinds: ['tasks'] })
    })
    await tick(150)
    expect(agentStore.getState().talks).toEqual([])
    expect(agentStore.getState().index.objectIds.has('blk_1')).toBe(true)
  })
})

describe('两个窗口之间的半句', () => {
  it('展开着的那一段没有了：告诉另一个窗口这边不开着了，不记着下次还展开它', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    type('还有半句要改')
    const told: unknown[] = []
    const other = new BroadcastChannel('daybook.talk')
    other.onmessage = (event) => {
      told.push(event.data)
    }
    try {
      bridge.handle('talk.list', () => ok([])).handle('talk.get', () => fail('daybook/not-found'))
      act(() => {
        bridge.emit('data.changed', { kinds: ['all'] })
      })
      await tick(150)
      expect(box().value).toBe('还有半句要改')
      expect(told).toContainEqual({ folded: 'tlk_1' })
      expect(globalThis.localStorage.getItem('daybook.talkOpen')).toBe('null')
    } finally {
      other.close()
    }
  })

  it('小窗重新载入：它原来展开的那段不算开着了，在这边点「不要了」半句接到新的框里', async () => {
    const { bridge } = await home([talk()])
    bridge.handle('talk.drop', () => ok(talk({ state: 'dropped', live: false })))
    const other = new BroadcastChannel('daybook.talk')
    try {
      other.postMessage({ opened: 'tlk_1' })
      other.postMessage({ key: 'tlk_1', text: '小窗里的半句' })
      other.postMessage({ started: null })
      await tick(150)
      fireEvent.click(screen.getByRole('button', { name: '不要了' }))
      await tick()
      expect(box().value).toBe('小窗里的半句')
    } finally {
      other.close()
    }
  })
})

describe('记录和预览里的小处', () => {
  it('你说的话是正文色、正文的字号：外面那一层没有别的样式把它改小改灰', async () => {
    const { bridge } = await home([talk()])
    await openParked(bridge)
    const words = document.querySelector('.db-tk-line[data-role="user"] .db-tk-said')!.firstElementChild!
    const style = document.createElement('style')
    style.textContent = css('talk.css')
    document.head.append(style)
    const hit = [...style.sheet!.cssRules].filter(rule => 'selectorText' in rule && words.matches(rule.selectorText as string)).map(rule => rule.cssText)
    style.remove()
    expect(hit.filter(text => /color:|font-size:/.test(text))).toEqual([])
  })

  it('折起的记录点写入，重查发现不一样：在那一条下面说出来，看过了再点才写', async () => {
    const { bridge } = await home([talk()])
    const differs = talk({ previews: [version([item()], { differs: [{ n: 1, reason: 'overlap' }] })] })
    bridge.handle('talk.write', () => {
      bridge.emit('talk.event', { talk: differs })
      return ok({ wrote: [], left: [1], differs: true })
    })
    const write = (): void => {
      fireEvent.click(screen.getByRole('button', { name: '写入 1 条，含周四' }))
    }
    pass(1000)
    write()
    await tick()
    expect(document.querySelector('.db-tk-rec .db-tk-row')?.textContent).toContain('和刚才不一样：现在和别的安排重叠了')
    write()
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(1)
    pass(1000)
    write()
    await tick()
    expect(bridge.callsTo('talk.write')).toHaveLength(2)
  })

  it('只问不写的一段放下时有半句：记录里也写着', async () => {
    const answered = talk({ previews: [], live: false, messages: [{ id: 'm1', role: 'user', at: NOW, text: '现在该做什么' }, { id: 'm2', role: 'agent', at: NOW, text: '先跑实验。' }], question: { kind: 'model', text: '要排上吗？', options: [] } })
    const { bridge } = await home([answered])
    await openParked(bridge, answered)
    type('再问半句')
    fireEvent.keyDown(box(), { key: 'Escape' })
    await tick()
    expect(document.querySelector('.db-tk-rec')?.textContent).toContain('有半句没发')
  })

  it('点「第 2、4 条没写」：没写的几条一起提出来', async () => {
    const { bridge } = await home([written({ fresh: false, notWritten: [2, 4] })])
    bridge.handle('talk.reopen', ({ n }) => ok(talk({ previews: [version([item({ n: 2 }), ...(n === 4 ? [item({ n: 4, title: '看稿' })] : [])])], notWritten: n === 4 ? [] : [4] })))
    fireEvent.click(screen.getByRole('button', { name: '第 2、4 条没写' }))
    await tick()
    expect(bridge.callsTo('talk.reopen')).toEqual([{ talkId: 'tlk_1', n: 2 }, { talkId: 'tlk_1', n: 4 }])
    expect([...document.querySelectorAll('.db-tk-item')].map(one => one.getAttribute('data-n'))).toEqual(['2', '4'])
  })

  it('换项目的菜单：项目读到之前里面是空的，读到了停在现在这个上，↑ ↓ 走；想法记在哪也一样', async () => {
    const [a, b] = [project({ id: 'prj_a', name: '生活' }), project({ id: 'prj_b', name: '综述论文' })]
    const shown = talk({ previews: [version([item({ project: { id: 'prj_b', name: '综述论文', color: 1 } }), { n: 2, kind: 'note', title: '', body: '一句想法', project: null, target: { kind: 'inbox', id: null, title: '' } }])] })
    const projects = Promise.withResolvers<undefined>()
    const { bridge } = await home([shown])
    await openParked(bridge, shown)
    bridge.handle('projects.list', async () => {
      await projects.promise
      return ok([a, b])
    })
    const trigger = document.querySelector<HTMLElement>('.db-tk-item .db-tk-project')!
    trigger.focus()
    fireEvent.click(trigger, { detail: 0 })
    await tick()
    expect(within(screen.getByRole('menu')).queryAllByRole('menuitemradio')).toEqual([])
    projects.resolve(undefined)
    await tick()
    const on = (): string | null | undefined => document.activeElement?.textContent
    const arrow = (key: string): void => {
      fireEvent.keyDown(document.activeElement!, { key })
    }
    expect(on()).toBe('综述论文')
    arrow('ArrowDown')
    expect(on()).toBe('无项目')
    arrow('ArrowDown')
    expect(on()).toBe('生活')
    arrow('ArrowUp')
    arrow('ArrowUp')
    expect(on()).toBe('综述论文')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-item[data-n="2"] button[aria-haspopup="menu"]')!, { detail: 0 })
    await tick()
    expect(on()).toBe('收件箱')
    arrow('ArrowDown')
    expect(on()).toBe('生活')
  })

  it('排到好几个别的日子：日历上方只列两天，再写共几天，「收起」一直在；放不下折行，不裁掉', async () => {
    const dates = ['2026-11-13', '2026-11-16', '2026-11-18', '2026-11-20', '2026-11-23', '2026-11-25']
    const many = talk({ previews: [version(dates.map((date, index) => item({ n: index + 1, startAt: at(date, '10:00'), endAt: at(date, '11:00') })))] })
    const { bridge } = await home([many])
    await openParked(bridge, many)
    const lead = document.querySelector('.db-tk-lead')!
    expect([...lead.querySelectorAll('button')].map(one => one.textContent)).toEqual(['第 4 条在 11-20 周五', '第 5 条在 11-23 周一', '收起'])
    expect(lead.textContent).toContain('等 3 天')
    const rule = /\.db-tk-lead \{([^}]*)\}/.exec(css('pages/talk-grid.css'))?.[1] ?? ''
    expect(rule).toContain('flex-wrap: wrap')
    expect(rule).not.toContain('overflow: hidden')
  })

  it('规则文件夹没了：「再试」旁边能去设置里看', async () => {
    const broken = talk({ previews: [], live: false, problem: { kind: 'failed', error: { code: 'daybook/rules/unavailable' } } })
    const { bridge, controller, say } = await home()
    type('说一句')
    command()
    await tick()
    await say(broken)
    expect(bridge.callsTo('talk.send')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '去设置里看' }))
    await tick()
    expect(controller.state.page).toEqual({ name: 'settings' })
  })
})

describe('一天一个对话', () => {
  const chatButton = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('.db-tk-newchat')
  const chat = async ({ bridge }: Shown, value: { started: boolean; back: boolean }): Promise<void> => {
    act(() => {
      bridge.emit('talk.event', { chat: value })
    })
    await tick()
  }

  it('还没聊过没有「新对话」；聊过以后在输入框最左边，点了换成「接着刚才的」，说过话就都收起', async () => {
    const shown = await home()
    const actions: Array<string | undefined> = []
    shown.bridge.handle('talk.chat', ({ action }) => {
      actions.push(action)
      return ok(action === 'new' ? { started: false, back: true } : { started: true, back: false })
    })
    expect(chatButton()).toBeNull()
    await chat(shown, { started: true, back: false })
    expect(document.querySelector('.db-tk-composer-foot')?.firstElementChild).toBe(chatButton())
    expect(chatButton()?.getAttribute('aria-label')).toBe('新对话')
    fireEvent.click(chatButton()!)
    await tick()
    expect(actions.filter(action => action !== undefined)).toEqual(['new'])
    expect(chatButton()).toBeNull()
    expect(box().placeholder).toBe('新对话，说点什么')
    expect(document.activeElement).toBe(box())
    fireEvent.click(screen.getByRole('button', { name: '接着刚才的' }))
    await tick()
    expect(actions.filter(action => action !== undefined)).toEqual(['new', 'back'])
    expect(chatButton()).not.toBeNull()
    await chat(shown, { started: false, back: false })
    expect(screen.queryByRole('button', { name: '接着刚才的' })).toBeNull()
  })

  it('点「新对话」：没确认的预览还开着；一问一答的折起来，记录一条不少；它在回话时不能点', async () => {
    const live = talk()
    const shown = await home([live])
    shown.bridge.handle('talk.chat', () => ok({ started: false, back: true })).handle('talk.reopen', () => ok(live))
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-rec .db-tk-rec-main')!)
    await tick()
    await chat(shown, { started: true, back: false })
    fireEvent.click(chatButton()!)
    await tick()
    expect(document.querySelector('.db-tk-preview[data-live]')).not.toBeNull()

    const asked = talk({ previews: [], live: false, messages: [{ id: 'm1', role: 'user', at: NOW, text: '我现在该做什么' }, { id: 'm2', role: 'agent', at: NOW, text: '先改图。' }] })
    await shown.say(asked)
    await chat(shown, { started: true, back: false })
    fireEvent.click(chatButton()!)
    await tick()
    expect(document.querySelectorAll('.db-tk-rec[data-talk="tlk_1"]')).toHaveLength(1)
    expect(box().closest('.db-tk-composer')?.getAttribute('data-talk')).toBeNull()

    await shown.say({ ...asked, busy: { since: NOW, step: 'thinking' } })
    await chat(shown, { started: true, back: false })
    expect(chatButton()?.disabled).toBe(true)
  })

  it('框里写了一半点「新对话」：字跟到新的框里；浮窗里点了还开着', async () => {
    const asked = talk({ previews: [], live: false, messages: [{ id: 'm1', role: 'user', at: NOW, text: '我现在该做什么' }, { id: 'm2', role: 'agent', at: NOW, text: '先改图。' }] })
    const shown = await home()
    shown.bridge.handle('talk.chat', ({ action }) => ok(action === 'new' ? { started: false, back: true } : { started: true, back: false }))
    type('我现在该做什么')
    command()
    await shown.say(asked)
    await chat(shown, { started: true, back: false })
    type('下周的组会帮我准备一下提纲')
    fireEvent.click(chatButton()!)
    await tick()
    expect(box().value).toBe('下周的组会帮我准备一下提纲')
    expect(box().closest('.db-tk-composer')?.getAttribute('data-talk')).toBeNull()

    act(() => {
      shown.controller.navigate({ name: 'week' })
    })
    await tick()
    fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ', metaKey: true })
    await tick()
    type('明天有什么安排')
    command()
    await shown.say({ ...asked, id: 'tlk_1' })
    await chat(shown, { started: true, back: false })
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-float .db-tk-newchat')!)
    await tick()
    // 光标回不回到框里要看真实窗口：测试里重画比聚焦晚
    expect(document.querySelector('.db-tk-float .db-tk-back')).not.toBeNull()
  })

  it('主窗口里没有「先放着」「说另一件」', async () => {
    const live = talk()
    const shown = await home([live])
    shown.bridge.handle('talk.reopen', () => ok(live))
    fireEvent.click(document.querySelector<HTMLElement>('.db-tk-rec .db-tk-rec-main')!)
    await tick()
    expect(document.querySelector('.db-tk-acts')?.textContent).toMatch(/算了/)
    expect(document.querySelector('.db-home-box')?.textContent).not.toMatch(/先放着|说另一件/)
  })
})
