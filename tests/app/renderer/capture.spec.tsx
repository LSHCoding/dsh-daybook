// @vitest-environment jsdom
// V0.1.9：小窗换成和主窗口同一个输入框（agent/Composer.tsx，textarea），归属是框上的一枚标签；
// 「只记下」（⌥⌘↩）和 dsh 没开时的「存成想法」仍走 capture.save。Markdown 编辑框、底栏「保存到」、保存按钮随之去掉，
// 相关断言改成按标签和新按键验；草稿、幂等键、默认归属变化、保存失败这些行为不变。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { BACK_MS, DRAFT_DEBOUNCE_MS, DRAFT_MAX_WAIT_MS, DraftSaver, mergeLateDraft, SAVED_FLASH_MS } from '../../../src/app/renderer/capture/controller.ts'
import { CAPTURE_METHODS } from '../../../src/shared/app-api.ts'
import type { Talk } from '../../../src/shared/talk.ts'
import type { HostView, TargetLabel } from '../../../src/shared/types.ts'
import {
  captureState, disposeControllers, entry, FakeBridge, fail, installDomStubs, mountCapture, ok, prefs, settle, status, targetOption,
  trapUnhandled,
} from './helpers.tsx'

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
  vi.unstubAllGlobals()
  vi.useRealTimers()
  checkUnhandled()
})

const RUNNING: TargetLabel = { target: { kind: 'session', id: 'wss_1' }, title: '实现最小对照', projectName: null, rule: 'running-session' }
const RUNNING_TAG = '实现最小对照 · 进行中的专注'
const PAGE: TargetLabel = { target: { kind: 'task', id: 'tsk_9' }, title: '写引言', projectName: null, rule: 'page-context' }

const HOST: HostView = {
  id: 'h1', profile: 'web', hostVersion: '0.1.9', connectedAt: 0, outdated: null, modelAvailable: true, modelName: 'm', agentAvailable: true, pagesOnline: 1,
}
const ONLINE = status({ connection: 'connected', hosts: [HOST], activeHostId: HOST.id })

function captureBridge(state = captureState(), platform = 'darwin'): FakeBridge {
  return new FakeBridge('capture', platform)
    .handle('app.status', () => ok(status()))
    // 第一次使用的说明看过了；没看过的另测
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('capture.state', () => ok(state))
    .handle('capture.saveDraft', () => ok({}))
    .handle('capture.targets', ({ query }) => ok([
      targetOption('task', '实现最小对照', '方案验证'),
      targetOption('project', '周会纪要'),
    ].filter(option => option.title.includes(query))))
    .handle('sessions.current', () => ok(null))
    .handle('talk.list', () => ok([]))
    .handle('talk.chat', () => ok({ started: false, back: false }))
    .handle('talk.index', () => ok({ objectIds: [], days: [] }))
}

/** 输入区：和主窗口同一个输入框。 */
function input(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^(说点什么|Say something)$/ })
}

function value(): string {
  return input().value
}

function type(text: string): void {
  fireEvent.change(input(), { target: { value: text } })
}

/** 只记下：⌥⌘↩。 */
function pressSave(): void {
  fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter', metaKey: true, altKey: true })
}

/** 框上的归属标签；收件箱没有标签。 */
function tag(): string | null {
  return document.querySelector('.db-ag-point')?.textContent ?? null
}

async function chooseInPicker(query: string): Promise<void> {
  fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
  await settle()
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: query } })
  await settle()
  fireEvent.keyDown(search, { key: 'Enter' })
  await settle()
}

async function shown(bridge: FakeBridge): Promise<void> {
  act(() => {
    bridge.emit('capture.shown', {})
  })
  await settle()
}

function talk(overrides: Partial<Talk> = {}): Talk {
  return {
    id: 'tlk_1', kind: 'say', date: '2026-01-07', startedAt: Date.now(), state: 'talking',
    messages: [{ id: 'msg_1', role: 'user', at: Date.now(), text: '三点改引言' }],
    previews: [], live: false, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [], problem: null,
    fresh: false, context: null, ...overrides,
  }
}

describe('快速记录小窗（R-02、5.6）', () => {
  it('归属是框上的标签：正在专注的任务、收件箱（不放标签）；只调白名单里的方法', async () => {
    const { bridge } = await mountCapture(captureBridge(captureState({ target: RUNNING })))
    expect(tag()).toBe(RUNNING_TAG)
    expect(document.activeElement).toBe(input())
    // 小窗只调用 CAPTURE_METHODS 里的方法（审查加固 5）。
    for (const call of bridge.calls) expect(CAPTURE_METHODS).toContain(call.method)
    cleanup()
    disposeControllers()
    await mountCapture(captureBridge())
    expect(tag()).toBeNull()
  })

  it.each([
    ['收件箱', captureState().target],
    ['另一个运行中的会话', RUNNING],
  ] as const)('重启前选的归属失效时，草稿不会改存到%s', async (_fallback, defaultTarget) => {
    const archived = { kind: 'task', id: 'tsk_archived' } as const
    const inbox = captureState().target
    const bridge = captureBridge(captureState({
      draft: { text: '还没保存的过程记录', target: archived, clientRequestId: 'old-draft' },
      target: defaultTarget,
    })).handle('capture.save', ({ target }) => (
      target?.kind === 'task' && target.id === archived.id
        ? fail('daybook/entry/target-invalid')
        : ok({ entry: entry(), label: inbox })
    ))
    const { controller } = await mountCapture(bridge)
    expect(value()).toBe('还没保存的过程记录')
    expect(tag()).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('请重新选一个')

    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([{
      text: '还没保存的过程记录', target: archived, clientRequestId: 'old-draft',
    }])
    expect(value()).toBe('还没保存的过程记录')

    act(() => {
      controller.choose(inbox)
    })
    expect(tag()).toBeNull()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save').at(-1)?.target).toEqual({ kind: 'inbox' })
    expect(value()).toBe('')
  })

  it('重启后恢复草稿正文和明确选过的归属', async () => {
    const label: TargetLabel = { target: { kind: 'project', id: 'prj_1' }, title: '周会纪要', projectName: null, rule: 'explicit' }
    await mountCapture(captureBridge(captureState({ draft: { text: '半句话', target: label.target, clientRequestId: 'req-9' }, target: label })))
    expect(value()).toBe('半句话')
    expect(tag()).toBe('周会纪要')
  })

  it('草稿只由主进程恢复：浏览器里留下的新框半句不冒出来', async () => {
    const kept = new Map([['daybook.talkDrafts', JSON.stringify({ new: '早就清掉的内容' })]])
    vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) })
    await mountCapture(captureBridge())
    expect(value()).toBe('')
  })

  it('草稿写盘失败时保留输入并说明原因，下次写成功后清掉提示', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const bridge = captureBridge().handle('capture.saveDraft', ({ text }) => (
      text === '这次失败' ? fail('daybook/db/write-failed') : ok({})
    ))
    await mountCapture(bridge)
    type('这次失败')
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS)
    await settle()
    expect(value()).toBe('这次失败')
    expect(screen.getByRole('alert').textContent).toContain('草稿未保存')

    type('这次失败，继续写')
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS)
    await settle()
    expect(value()).toBe('这次失败，继续写')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('旧草稿的失败回包不冒充现在这份输入的写入结果', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const firstWrite = Promise.withResolvers<undefined>()
    const bridge = captureBridge().handle('capture.saveDraft', async ({ text }) => {
      if (text === '上一句') {
        await firstWrite.promise
        return fail('daybook/db/write-failed')
      }
      return ok({})
    })
    await mountCapture(bridge)
    type('上一句')
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS)
    await settle()
    type('上一句，接着写')
    firstWrite.resolve(undefined)
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(value()).toBe('上一句，接着写')
  })

  it('⌘K 打开选择器，键盘搜索、上下选择、回车确定；标签换成选的那个', async () => {
    const { bridge } = await mountCapture(captureBridge())
    fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    const picker = screen.getByRole('group', { name: '选择归属' })
    const search = within(picker).getByRole('combobox')
    expect(document.activeElement).toBe(search)
    expect(within(picker).getAllByRole('option').map(option => option.textContent)).toEqual(['实现最小对照方案验证', '周会纪要项目', '收件箱稍后再归类'])
    fireEvent.change(search, { target: { value: '周会' } })
    await settle()
    expect(bridge.callsTo('capture.targets').at(-1)).toEqual({ query: '周会' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(within(picker).getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    fireEvent.keyDown(search, { key: 'Enter' })
    await settle()
    expect(screen.queryByRole('group', { name: '选择归属' })).toBeNull()
    expect(tag()).toBe('周会纪要')
    expect(document.activeElement).toBe(input())
  })

  it('选择器打开时 Esc 先关选择器，小窗不隐藏', async () => {
    const { bridge } = await mountCapture(captureBridge())
    fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
  })

  it('只记下：带幂等键和默认归属，取消未发出的草稿，成功后立刻隐藏、不显示「已保存到 …」', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const saved = entry({ taskId: 'tsk_7', body: '评价标准改成误差 < 5%' })
    const bridge = captureBridge(captureState({ target: RUNNING }))
      .handle('capture.save', () => ok({ entry: saved, label: RUNNING }))
    await mountCapture(bridge)
    type('评价标准改成误差 < 5%')
    pressSave()
    await settle()
    // 按默认归属保存时带上显示的那个（输入期间它变了，主进程拒绝，不悄悄换地方）
    expect(bridge.callsTo('capture.save')).toEqual([{ text: '评价标准改成误差 < 5%', target: null, clientRequestId: 'req-1', shownDefault: RUNNING.target }])
    expect(screen.queryByText('已保存到 实现最小对照')).toBeNull()
    expect(bridge.window.hideCapture).toHaveBeenCalledTimes(1)
    expect(value()).toBe('')
    // 按下保存前已经取消了防抖：之后不再有草稿写入（design-spec 7.6）。
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS + 50)
    })
    expect(bridge.callsTo('capture.saveDraft')).toEqual([])
  })

  it('去掉标签：只记下存进收件箱', async () => {
    const bridge = captureBridge(captureState({ target: PAGE })).handle('capture.save', () => ok({ entry: entry(), label: captureState().target }))
    await mountCapture(bridge)
    expect(tag()).toBe('写引言（当前页面）')
    fireEvent.click(screen.getByRole('button', { name: '去掉「写引言（当前页面）」' }))
    type('和这页无关的一句')
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')[0]?.target).toEqual({ kind: 'inbox' })
  })

  it('dsh 没开时只有「存成想法」，⌘↩ 也走只记下这条路', async () => {
    const bridge = captureBridge().handle('capture.save', () => ok({ entry: entry(), label: captureState().target }))
    await mountCapture(bridge)
    expect(screen.queryByRole('button', { name: /只记下/ })).toBeNull()
    type('断网时记一句')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
    expect(bridge.callsTo('talk.send')).toEqual([])
  })

  it('能说给 Agent 时：⌘↩ 说给它并带上标签指的任务，不走保存；「只记下」走保存', async () => {
    const bridge = captureBridge(captureState({ target: PAGE }))
      .handle('app.status', () => ok(ONLINE))
      .handle('talk.send', () => ok({ talkId: 'tlk_1' }))
      .handle('capture.save', () => ok({ entry: entry(), label: PAGE }))
    await mountCapture(bridge)
    type('三点改引言')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('talk.send')).toEqual([{ talkId: null, text: '三点改引言', context: { taskId: 'tsk_9' } }])
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it.each([['没看过', false], ['旧版答应过复盘、规划的那份', true]])('第一次使用的说明%s：先就地说明，取消、收起都不发，话留着；答应了记下并发送', async (_name, before) => {
    const bridge = captureBridge()
      .handle('app.status', () => ok(ONLINE))
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: before, agentNoticeAcknowledged: false })))
      .handle('prefs.ackAiNotice', () => ok({}))
      .handle('talk.send', () => ok({ talkId: 'tlk_1' }))
    const { controller } = await mountCapture(bridge)
    const say = async (): Promise<void> => {
      fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
      await settle()
    }
    type('三点改引言')
    await say()
    const notice = screen.getByRole('region', { name: '第一次使用 AI 功能' })
    expect(notice.textContent).toContain('web · m')
    fireEvent.click(within(notice).getByRole('button', { name: '取消' }))
    await settle()
    expect(screen.queryByRole('region', { name: '第一次使用 AI 功能' })).toBeNull()
    await say()
    await act(async () => {
      await controller.hide()
    })
    expect(screen.queryByRole('region', { name: '第一次使用 AI 功能' })).toBeNull()
    expect(value()).toBe('三点改引言')
    expect(bridge.callsTo('talk.send')).toEqual([])
    await say()
    expect(document.activeElement?.textContent).toBe('知道了，继续')
    fireEvent.click(screen.getByRole('button', { name: '知道了，继续' }))
    await settle()
    expect(bridge.callsTo('prefs.ackAiNotice')).toHaveLength(1)
    expect(bridge.callsTo('talk.send')).toHaveLength(1)
    for (const call of bridge.calls) expect(CAPTURE_METHODS).toContain(call.method)
  })

  it('等回话时收起：1 分钟内呼出接着显示那一段，过了就是空框', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const bridge = captureBridge().handle('app.status', () => ok(ONLINE)).handle('talk.send', () => ok({ talkId: 'tlk_1' }))
    const { controller } = await mountCapture(bridge)
    type('三点改引言')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
    await settle()
    act(() => {
      bridge.emit('talk.event', { talk: talk({ busy: { since: Date.now(), step: 'thinking' } }) })
    })
    await act(async () => {
      await controller.hide()
    })
    vi.setSystemTime(Date.now() + BACK_MS - 1000)
    await shown(bridge)
    expect(document.querySelector('.db-tk-seg')).not.toBeNull()
    await act(async () => {
      await controller.hide()
    })
    vi.setSystemTime(Date.now() + BACK_MS + 1000)
    await shown(bridge)
    expect(document.querySelector('.db-tk-seg')).toBeNull()
    expect(value()).toBe('')
    // 还没说完：空框上面一行「上一段」
    expect(document.querySelector('.db-tk-last')?.textContent).toContain('上一段：三点改引言')
  })

  it('「看看」接着聊上一段：归属标签不跟进那一段', async () => {
    const waiting = talk({ live: true, previews: [{ version: 1, items: [{ n: 1, kind: 'task', title: '改引言', project: null }], removed: [], delta: null, overlaps: [], late: [], missing: [], remarks: [] }] })
    const bridge = captureBridge(captureState({ target: PAGE }))
      .handle('app.status', () => ok(ONLINE))
      .handle('talk.list', () => ok([waiting]))
      .handle('talk.reopen', () => ok(waiting))
      .handle('projects.list', () => ok([]))
      .handle('tasks.list', () => ok([]))
    await mountCapture(bridge)
    expect(tag()).toBe('写引言（当前页面）')
    fireEvent.click(screen.getByRole('button', { name: '看看' }))
    await settle()
    expect(bridge.callsTo('talk.reopen')).toEqual([{ talkId: 'tlk_1' }])
    expect(document.querySelector('.db-tk-seg')).not.toBeNull()
    expect(tag()).toBeNull()
  })

  it('启动时偏好晚到：标签换成偏好里的语言', async () => {
    const bridge = captureBridge(captureState({ target: PAGE })).handle('prefs.get', () => ok(prefs({ locale: 'en' })))
    await mountCapture(bridge)
    expect(tag()).toBe('写引言 (current page)')
  })

  it.each(['Esc', '重新呼出或拿回焦点'])('保存后 %s 取消上一轮自动收起', async (action) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const bridge = captureBridge(captureState({ hideAfterSave: false })).handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('一条记录')
    pressSave()
    await settle()
    expect(screen.getByRole('button', { name: '查看' })).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(SAVED_FLASH_MS - 100)
    })
    if (action === 'Esc') {
      fireEvent.keyDown(input(), { key: 'Escape' })
      await settle()
    } else {
      await act(async () => {
        bridge.emit('capture.shown', {})
      })
    }
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(bridge.window.hideCapture).toHaveBeenCalledTimes(action === 'Esc' ? 1 : 0)
    expect(screen.queryByRole('button', { name: '查看' })).toBeNull()
  })

  it('重新呼出后才收到上轮保存结果时，不收起刚打开的小窗', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = captureBridge().handle('capture.save', async () => {
      await pending
      return ok({ entry: entry(), label: RUNNING })
    })
    await mountCapture(bridge)
    type('回复还未到')
    pressSave()
    await settle()
    await act(async () => {
      bridge.emit('capture.shown', {})
      release()
    })
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(SAVED_FLASH_MS)
    })
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
    expect(value()).toBe('')
  })

  it('每次写草稿都带这一条的保存键；保存后换成主进程给的新键（主进程按键拒绝保存之后晚到的草稿，7.6）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let state = captureState({ target: RUNNING })
    const bridge = captureBridge()
      .handle('capture.state', () => ok(state))
      .handle('capture.save', () => {
        state = captureState({ target: RUNNING, draft: { text: '', target: null, clientRequestId: 'req-2' } })
        return ok({ entry: entry(), label: RUNNING })
      })
    await mountCapture(bridge)
    type('第一条')
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 10)
    })
    pressSave()
    await settle()
    type('第二条')
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 10)
    })
    expect(bridge.callsTo('capture.saveDraft').map(call => [call.text, call.clientRequestId])).toEqual([['第一条', 'req-1'], ['第二条', 'req-2']])
    expect(bridge.callsTo('capture.save').map(call => call.clientRequestId)).toEqual(['req-1'])
  })

  it('保存成功后点「查看」跳到记录所在的任务', async () => {
    const saved = entry({ taskId: 'tsk_7' })
    const { bridge } = await mountCapture(captureBridge(captureState({ hideAfterSave: false })).handle('capture.save', () => ok({ entry: saved, label: RUNNING })))
    type('一条记录')
    pressSave()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(bridge.window.openMain).toHaveBeenCalledWith({ name: 'task', id: 'tsk_7' })
  })

  it('设置为保持显示时，保存后清空输入、留在原地', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const bridge = captureBridge(captureState({ hideAfterSave: false }))
      .handle('capture.save', () => ok({ entry: entry(), label: captureState().target }))
    await mountCapture(bridge)
    type('留在原地')
    pressSave()
    await settle()
    expect(screen.getByRole('status', { name: '已保存到 收件箱' })).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(SAVED_FLASH_MS)
    })
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '查看' })).toBeNull()
    expect(value()).toBe('')
  })

  it('选择器选定的归属随保存一起发出', async () => {
    const bridge = captureBridge().handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('会上的记录')
    await chooseInPicker('周会')
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')[0]?.target).toMatchObject({ kind: 'project' })
  })

  it('空框按 ⌥⌘↩、⌘↩ 什么都不做；输入删空后草稿照常写出，重启后不会冒出已删的文字', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const bridge = captureBridge(captureState({ draft: { text: '旧的半句', target: null, clientRequestId: 'req-1' } }))
    await mountCapture(bridge)
    expect(value()).toBe('旧的半句')
    type('')
    pressSave()
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 10)
    })
    expect(bridge.callsTo('capture.saveDraft')).toEqual([{ text: '', target: null, clientRequestId: expect.any(String) as unknown }])
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it('归属在输入期间失效：不落到收件箱，提示重新选择，并按最新情况重算默认归属', async () => {
    let reads = 0
    const bridge = captureBridge()
      .handle('capture.state', () => {
        reads += 1
        // 第一次读时会话还在运行；保存失败后再读，会话已经被删掉，默认归属回到收件箱。
        return ok(captureState(reads === 1 ? { target: RUNNING } : {}))
      })
      .handle('capture.save', () => fail('daybook/entry/target-invalid'))
    await mountCapture(bridge)
    expect(tag()).toBe(RUNNING_TAG)
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('保存失败：归属目标已失效，请重新选择')
    expect(value()).toBe('不能丢的内容')
    expect(reads).toBe(2)
    expect(tag()).toBeNull()
  })

  it('默认归属在输入期间变了（会话结束了）：不保存、不落到收件箱，说明原因并换掉标签，再按一次才按新的保存', async () => {
    let reads = 0
    let saves = 0
    const bridge = captureBridge()
      .handle('capture.state', () => {
        reads += 1
        return ok(captureState(reads === 1 ? { target: RUNNING } : {}))
      })
      .handle('capture.save', () => {
        saves += 1
        return saves === 1 ? fail('daybook/entry/target-changed') : ok({ entry: entry(), label: captureState().target })
      })
    await mountCapture(bridge)
    expect(tag()).toBe(RUNNING_TAG)
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('要保存到的位置变了')
    expect(value()).toBe('不能丢的内容')
    expect(tag()).toBeNull()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save').map(call => call.shownDefault)).toEqual([RUNNING.target, { kind: 'inbox' }])
  })

  it('保存失败：保留输入，显示可读的原因，可以重试', async () => {
    let attempts = 0
    const bridge = captureBridge().handle('capture.save', () => {
      attempts += 1
      return attempts === 1 ? fail('daybook/db/write-failed') : ok({ entry: entry(), label: RUNNING })
    })
    await mountCapture(bridge)
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(value()).toBe('不能丢的内容')
    expect(screen.getByRole('alert').textContent).toContain('保存失败')
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(2)
    expect(bridge.callsTo('capture.save')[1]?.clientRequestId).toBe('req-1')
  })

  it('同一个幂等键被用过：保留输入，换新键再保存', async () => {
    let attempts = 0
    const bridge = captureBridge().handle('capture.save', () => {
      attempts += 1
      return attempts === 1 ? fail('daybook/entry/request-reused') : ok({ entry: entry(), label: RUNNING })
    })
    await mountCapture(bridge)
    type('内容')
    pressSave()
    await settle()
    expect(value()).toBe('内容')
    pressSave()
    await settle()
    const keys = bridge.callsTo('capture.save').map(call => call.clientRequestId)
    expect(keys[0]).toBe('req-1')
    expect(keys[1]).not.toBe('req-1')
  })

  it('重复按保存不会重复提交（保存中忽略）', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = captureBridge().handle('capture.save', async () => {
      await pending
      return ok({ entry: entry(), label: RUNNING })
    })
    await mountCapture(bridge)
    type('一次')
    pressSave()
    pressSave()
    await settle()
    expect(screen.getByText('正在保存…')).toBeTruthy()
    release()
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
  })

  it('保存期间又打的字留在框里，不跟着清掉，也不重复保存已经存过的部分', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = captureBridge().handle('capture.save', async () => {
      await pending
      return ok({ entry: entry(), label: captureState().target })
    })
    await mountCapture(bridge)
    type('first')
    pressSave()
    await settle()
    type('first\nand more')
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS + 50)
    })
    // 保存中不写草稿：用的还是旧键
    expect(bridge.callsTo('capture.saveDraft')).toEqual([])
    release()
    await settle()
    expect(value()).toBe('and more')
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
  })

  it('Esc 隐藏小窗并先写出草稿；输入法组字中的 Esc 不隐藏（A-02）', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    type('写了一半')
    fireEvent.keyDown(input(), { key: 'Escape', isComposing: true })
    fireEvent.keyDown(input(), { key: 'Escape', keyCode: 229 })
    await settle()
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
    fireEvent.keyDown(input(), { key: 'Escape' })
    await settle()
    expect(bridge.window.hideCapture).toHaveBeenCalledTimes(1)
    expect(bridge.callsTo('capture.saveDraft')).toEqual([{ text: '写了一半', target: null, clientRequestId: expect.any(String) as unknown }])
    expect(value()).toBe('写了一半')
  })

  it('组字中按 ⌥⌘↩ 也不保存；↩ 只换行', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    type('选词中')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true, altKey: true, isComposing: true })
    expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(true)
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it('Windows、Linux 上用 Ctrl+Alt+Enter 只记下', async () => {
    const bridge = captureBridge(captureState(), 'win32').handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('Windows 上的记录')
    fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true, altKey: true })
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
  })

  it('再次呼出时刷新归属并把焦点放回输入区', async () => {
    let label: TargetLabel = captureState().target
    const bridge = captureBridge().handle('capture.state', () => ok(captureState({ target: label })))
    await mountCapture(bridge)
    expect(tag()).toBeNull()
    type('保留的输入')
    ;(document.activeElement as HTMLElement | null)?.blur()
    label = RUNNING
    await shown(bridge)
    expect(tag()).toBe(RUNNING_TAG)
    expect(document.activeElement).toBe(input())
    expect(value()).toBe('保留的输入')
  })

  it('再次呼出时重读偏好：主窗口把语言从固定中文改成跟随 dsh 后，小窗按 dsh 的语言显示', async () => {
    let current = prefs({ locale: 'zh' })
    const bridge = captureBridge()
      .handle('app.status', () => ok(status({ appearance: { locale: 'en', theme: 'light' } })))
      .handle('prefs.get', () => ok(current))
    await mountCapture(bridge)
    expect(screen.getByRole('textbox', { name: '说点什么' })).toBeTruthy()
    current = prefs({ locale: 'dsh' })
    await shown(bridge)
    expect(screen.getByRole('textbox', { name: 'Say something' })).toBeTruthy()
  })

  it('窗口高度跟着内容走，最高 560', async () => {
    let height = 200
    const spy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height)
    const bridge = captureBridge()
    await mountCapture(bridge)
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(200)
    height = 900
    // 内容变了（出现提示）时重新量
    await chooseInPicker('周会')
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(560)
    spy.mockRestore()
  })

  it('窗口被拖得比内容高：多出来的给输入区，报给主进程的还是内容的高度', async () => {
    const high = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'TEXTAREA' ? 44 : 130 })
    const tall = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    const bridge = captureBridge()
    await mountCapture(bridge)
    const box = document.querySelector<HTMLElement>('.db-tk-cap-in')!
    expect(['--db-cap-more', '--db-cap-text'].map(name => box.style.getPropertyValue(name))).toEqual(['270px', '314px'])
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(130)
    high.mockRestore()
    tall.mockRestore()
  })
})

describe('小窗空框里的几处', () => {
  it('没发出去：话回到框里，下面写着原因', async () => {
    const bridge = captureBridge().handle('app.status', () => ok(ONLINE)).handle('talk.send', () => fail('daybook/db/write-failed'))
    await mountCapture(bridge)
    type('下午四点开会')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true })
    await settle()
    expect(value()).toBe('下午四点开会')
    expect(screen.getByRole('alert').textContent).toContain('保存失败')
    // 接着打字，说明收起
    type('下午四点开会，在三楼')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('留在原地的「只记下」：存好以后光标在框里', async () => {
    const bridge = captureBridge(captureState({ hideAfterSave: false })).handle('app.status', () => ok(ONLINE)).handle('capture.save', () => ok({ entry: entry(), label: captureState().target }))
    await mountCapture(bridge)
    type('一句想法')
    const button = screen.getByRole('button', { name: /^只记下/ })
    button.focus()
    fireEvent.click(button, { detail: 0 })
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
    expect(document.activeElement).toBe(input())
  })

  it('重新分高度以后，原来停在最后一行的还停在最后一行；自己往上翻过的不动', async () => {
    const heights = [
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(308),
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(246),
    ]
    const bridge = captureBridge()
    await mountCapture(bridge)
    const again = async (): Promise<void> => {
      document.querySelector('.db-tk-cap-in')!.append(document.createElement('i'))
      await settle()
    }
    input().scrollTop = 62
    await again()
    expect(input().scrollTop).toBe(308)
    input().scrollTop = 20
    await again()
    expect(input().scrollTop).toBe(20)
    for (const spy of heights) spy.mockRestore()
  })
})

describe('小窗状态读不到时不丢草稿（A-01、R-02）', () => {
  /** 第一次读 capture.state 失败，之后按 later 回答。 */
  function failingFirst(later: () => ReturnType<typeof captureState>): { bridge: FakeBridge; reads: () => number } {
    let reads = 0
    const bridge = captureBridge().handle('capture.state', () => {
      reads += 1
      return reads === 1 ? fail('daybook/internal') : ok(later())
    })
    return { bridge, reads: () => reads }
  }

  const STORED = captureState({ draft: { text: '重启前没保存的半句', target: null, clientRequestId: 'req-7' } })

  it('启动时读失败：说明是读取失败、不写草稿；再次呼出读到后恢复重启前的草稿，说明清掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { bridge, reads } = failingFirst(() => STORED)
    await mountCapture(bridge)
    expect(screen.getByRole('alert').textContent).toBe('没能读取草稿和保存位置：出现了意外错误。输入会保留，稍后再试')
    expect(value()).toBe('')
    await shown(bridge)
    expect(reads()).toBe(2)
    expect(value()).toBe('重启前没保存的半句')
    expect(screen.queryByRole('alert')).toBeNull()
    // 读到之后照常写草稿。
    type('重启前没保存的半句，接着写')
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 10)
    })
    expect(bridge.callsTo('capture.saveDraft')).toEqual([{ text: '重启前没保存的半句，接着写', target: null, clientRequestId: expect.any(String) as unknown }])
  })

  it('读到之前输入的内容不写草稿；草稿晚到时放在前面合并并提示，两边都不丢', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { bridge } = failingFirst(() => STORED)
    await mountCapture(bridge)
    type('读到之前写的')
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS + 50)
    })
    // 这时写出的草稿会盖掉主进程里重启前的草稿。
    expect(bridge.callsTo('capture.saveDraft')).toEqual([])
    await shown(bridge)
    expect(value()).toBe('重启前没保存的半句\n读到之前写的')
    expect(screen.getByText('已恢复上次没保存的内容，放在了前面，请看过再保存')).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 10)
    })
    expect(bridge.callsTo('capture.saveDraft')).toEqual([{ text: '重启前没保存的半句\n读到之前写的', target: null, clientRequestId: expect.any(String) as unknown }])
  })

  it('读到之前按保存：先补读一次，读不到就不保存、输入保留；读到并合并了草稿时先让用户看过', async () => {
    let state: ReturnType<typeof captureState> | null = null
    const bridge = captureBridge()
      .handle('capture.state', () => (state === null ? fail('daybook/internal') : ok(state)))
      .handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.state')).toHaveLength(2)
    expect(bridge.callsTo('capture.save')).toEqual([])
    expect(value()).toBe('不能丢的内容')
    expect(screen.getByRole('alert').textContent).toContain('没能读取草稿和保存位置')
    state = STORED
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([])
    expect(value()).toBe('重启前没保存的半句\n不能丢的内容')
    expect(screen.queryByRole('alert')).toBeNull()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([{
      text: '重启前没保存的半句\n不能丢的内容', target: null, clientRequestId: 'req-7', shownDefault: { kind: 'inbox' },
    }])
  })

  it('读到之前在选择器里选的归属保留，草稿里的归属不覆盖它', async () => {
    const project: TargetLabel = { target: { kind: 'project', id: 'prj_old' }, title: '旧项目', projectName: null, rule: 'explicit' }
    const { bridge } = failingFirst(() => captureState({ draft: { text: '', target: project.target, clientRequestId: 'req-7' }, target: project }))
    await mountCapture(bridge)
    await chooseInPicker('周会')
    await shown(bridge)
    expect(tag()).toBe('周会纪要')
  })
})

describe('草稿晚到时的合并（mergeLateDraft）', () => {
  it('输入区空时直接恢复；草稿为空或相同时保留输入；两边都有时草稿在前', () => {
    expect(mergeLateDraft('', '旧')).toEqual({ text: '旧', merged: false })
    expect(mergeLateDraft('新', '  ')).toEqual({ text: '新', merged: false })
    expect(mergeLateDraft('同', '同')).toEqual({ text: '同', merged: false })
    expect(mergeLateDraft('新', '旧')).toEqual({ text: '旧\n新', merged: true })
  })
})

describe('草稿防抖（R-02「最多丢失约 1 秒」，design-spec 7.6）', () => {
  it('退出时等正在写入的草稿，再写掉防抖中的尾句，落盘后才回执', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const firstWrite = Promise.withResolvers<undefined>()
    const lastWrite = Promise.withResolvers<undefined>()
    const ack = 'capture.draftFlushed'
    const bridge = captureBridge().handle('capture.saveDraft', async ({ text }) => {
      await (text === '第一句' ? firstWrite.promise : lastWrite.promise)
      return ok({})
    }).handle(ack, () => ok({}))
    await mountCapture(bridge)

    type('第一句')
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS)
    type('第一句，尾句')
    bridge.emit('capture.flushDraft', {})
    await settle()
    expect(bridge.callsTo('capture.saveDraft').map(draft => draft.text)).toEqual(['第一句'])
    expect(bridge.callsTo(ack)).toEqual([])

    firstWrite.resolve(undefined)
    await settle()
    expect(bridge.callsTo('capture.saveDraft').map(draft => draft.text)).toEqual(['第一句', '第一句，尾句'])
    expect(bridge.callsTo(ack)).toEqual([])

    lastWrite.resolve(undefined)
    await settle()
    expect(bridge.callsTo(ack)).toEqual([{}])
  })

  it('停止输入 300 ms 后写一次草稿', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async () => {})
    const saver = new DraftSaver(write)
    saver.schedule({ text: 'a', target: null, clientRequestId: 'k' })
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS - 1)
    expect(write).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await Promise.resolve()
    expect(write).toHaveBeenCalledWith({ text: 'a', target: null, clientRequestId: 'k' })
  })

  it('一直在输入时最长 800 ms 必写一次', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async () => {})
    const saver = new DraftSaver(write)
    for (let elapsed = 0; elapsed < DRAFT_MAX_WAIT_MS; elapsed += 200) {
      saver.schedule({ text: `t${elapsed}`, target: null, clientRequestId: 'k' })
      vi.advanceTimersByTime(200)
    }
    await Promise.resolve()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith({ text: 't600', target: null, clientRequestId: 'k' })
  })

  it('取消后不再写出；写入失败不抛出', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async () => {
      throw new Error('disk full')
    })
    const saver = new DraftSaver(write)
    saver.schedule({ text: 'a', target: null, clientRequestId: 'k' })
    saver.cancel()
    vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS)
    expect(write).not.toHaveBeenCalled()
    saver.schedule({ text: 'b', target: null, clientRequestId: 'k' })
    await saver.flush()
    expect(write).toHaveBeenCalledTimes(1)
  })
})
