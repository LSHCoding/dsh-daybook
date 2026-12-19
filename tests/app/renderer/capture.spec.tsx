// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { DRAFT_DEBOUNCE_MS, DRAFT_MAX_WAIT_MS, DraftSaver, mergeLateDraft, SAVED_FLASH_MS } from '../../../src/app/renderer/capture/controller.ts'
import { captureHeight, captureLines, SLASH_MENU_EXTRA_HEIGHT } from '../../../src/app/renderer/capture/CaptureApp.tsx'
import type { TargetLabel } from '../../../src/shared/types.ts'
import {
  captureState, disposeControllers, entry, FakeBridge, fail, installDomStubs, mountCapture, ok, prefs, settle, status, targetOption,
  trapUnhandled,
} from './helpers.tsx'
import { editorReadOnly, editorText, editorViewOf, replaceEditorText, typeChars } from './editor-helpers.ts'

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
  checkUnhandled()
})

const RUNNING: TargetLabel = { target: { kind: 'session', id: 'wss_1' }, title: '实现最小对照', projectName: null, rule: 'running-session' }

function captureBridge(state = captureState()): FakeBridge {
  return new FakeBridge('capture')
    .handle('app.status', () => ok(status()))
    .handle('prefs.get', () => ok(prefs()))
    .handle('capture.state', () => ok(state))
    .handle('capture.saveDraft', () => ok({}))
    .handle('capture.targets', ({ query }) => ok([
      targetOption('task', '实现最小对照', '方案验证'),
      targetOption('project', '周会纪要'),
    ].filter(option => option.title.includes(query))))
}

/** 输入区：Markdown 编辑框的编辑区（V0.1.5 起不再是 textarea）。 */
function input(): HTMLElement {
  return screen.getByRole('textbox', { name: '记录内容' })
}

function value(): string {
  return editorText(input())
}

function type(text: string): void {
  replaceEditorText(input(), text)
}

function pressSave(): void {
  fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter', metaKey: true })
}

describe('快速记录小窗（R-02、5.6）', () => {
  it('顶部显示「将保存到：…」：运行中的会话、收件箱', async () => {
    const { bridge } = await mountCapture(captureBridge(captureState({ target: RUNNING })))
    expect(screen.getByRole('button', { name: '将保存到：实现最小对照 · 进行中的会话' })).toBeTruthy()
    expect(document.activeElement).toBe(input())
    // 小窗只调用 CAPTURE_METHODS 里的方法（审查加固 5）。
    expect(new Set(bridge.calls.map(call => call.method))).toEqual(new Set(['app.status', 'prefs.get', 'capture.state']))
    cleanup()
    disposeControllers()
    await mountCapture(captureBridge())
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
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
    expect(screen.getByRole('button', { name: '原来的保存位置已失效，请重选' })).toBeTruthy()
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
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save').at(-1)?.target).toEqual({ kind: 'inbox' })
    expect(value()).toBe('')
  })

  it('重启后恢复草稿正文和明确选过的归属', async () => {
    const label: TargetLabel = { target: { kind: 'project', id: 'prj_1' }, title: '周会纪要', projectName: null, rule: 'explicit' }
    await mountCapture(captureBridge(captureState({ draft: { text: '半句话', target: label.target, clientRequestId: 'req-9' }, target: label })))
    expect(value()).toBe('半句话')
    expect(screen.getByRole('button', { name: '将保存到：周会纪要' })).toBeTruthy()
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

  it('⌘K 打开选择器，键盘搜索、上下选择、回车确定；只影响这一条', async () => {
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
    expect(within(picker).getAllByRole('option').map(option => option.textContent)).toEqual(['周会纪要项目', '收件箱稍后再归类'])
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(within(picker).getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    fireEvent.keyDown(search, { key: 'Enter' })
    await settle()
    expect(screen.queryByRole('group', { name: '选择归属' })).toBeNull()
    expect(screen.getByRole('button', { name: '将保存到：周会纪要' })).toBeTruthy()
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

  it('⌘↩ 保存：带幂等键和明确的归属，取消未发出的草稿，成功后立刻隐藏、不显示「已保存到 …」', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const saved = entry({ taskId: 'tsk_7', body: '评价标准改成误差 < 5%' })
    const bridge = captureBridge(captureState({ target: RUNNING }))
      .handle('capture.save', () => ok({ entry: saved, label: RUNNING }))
    const { bridge: b } = await mountCapture(bridge)
    type('评价标准改成误差 < 5%')
    pressSave()
    await settle()
    // 按默认归属保存时带上显示的那个（输入期间它变了，主进程拒绝，不悄悄换地方）
    expect(b.callsTo('capture.save')).toEqual([{ text: '评价标准改成误差 < 5%', target: null, clientRequestId: 'req-1', shownDefault: RUNNING.target }])
    // 保存成功后马上隐藏，不等提示消失。
    expect(screen.queryByText('已保存到 实现最小对照')).toBeNull()
    expect(b.window.hideCapture).toHaveBeenCalledTimes(1)
    expect(value()).toBe('')
    // 按下保存前已经取消了防抖：之后不再有草稿写入（design-spec 7.6）。
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS + 50)
    })
    expect(b.callsTo('capture.saveDraft')).toEqual([])
    await act(async () => {
      vi.advanceTimersByTime(SAVED_FLASH_MS)
    })
    expect(b.window.hideCapture).toHaveBeenCalledTimes(1)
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
      .handle('capture.save', () => ok({ entry: entry(), label: { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' } }))
    await mountCapture(bridge)
    type('留在原地')
    pressSave()
    await settle()
    await act(async () => {
      vi.advanceTimersByTime(SAVED_FLASH_MS)
    })
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    expect(value()).toBe('')
  })

  it('选择器选定的归属随保存一起发出', async () => {
    const bridge = captureBridge().handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('会上的记录')
    fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    const search = screen.getByRole('combobox')
    fireEvent.change(search, { target: { value: '周会' } })
    await settle()
    fireEvent.keyDown(search, { key: 'Enter' })
    await settle()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')[0]?.target).toMatchObject({ kind: 'project' })
  })

  it('空内容保存：提示「内容为空」，不调用保存', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    type('   ')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('内容为空')
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it('输入删空后按保存：提示「内容为空」，删空的草稿照常写出，重启后不会冒出已删的文字', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const bridge = captureBridge(captureState({ draft: { text: '旧的半句', target: null, clientRequestId: 'req-1' } }))
    await mountCapture(bridge)
    expect(value()).toBe('旧的半句')
    type('')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('内容为空')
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
    expect(screen.getByRole('button', { name: '将保存到：实现最小对照 · 进行中的会话' })).toBeTruthy()
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('保存失败：归属目标已失效，请重新选择')
    expect(value()).toBe('不能丢的内容')
    expect(reads).toBe(2)
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
  })

  it('默认归属在输入期间变了（会话结束了）：不保存、不落到收件箱，说明原因并重新显示「将保存到」，再按一次才按新的保存', async () => {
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
    expect(screen.getByRole('button', { name: '将保存到：实现最小对照 · 进行中的会话' })).toBeTruthy()
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('保存失败：要保存到的位置变了，请看一眼「将保存到」再保存')
    expect(value()).toBe('不能丢的内容')
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save').map(call => call.shownDefault)).toEqual([RUNNING.target, { kind: 'inbox' }])
  })

  it('保存失败：保留输入，显示可读的原因，可以重试', async () => {
    let attempts = 0
    const bridge = captureBridge().handle('capture.save', () => {
      attempts += 1
      return attempts === 1 ? fail('daybook/entry/target-invalid') : ok({ entry: entry(), label: RUNNING })
    })
    await mountCapture(bridge)
    type('不能丢的内容')
    pressSave()
    await settle()
    expect(value()).toBe('不能丢的内容')
    expect(screen.getByRole('alert').textContent).toBe('保存失败：归属目标已失效，请重新选择')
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
    release()
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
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

  it('组字中按 ⌘↩ 也不保存', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    type('选词中')
    fireEvent.keyDown(input(), { key: 'Enter', metaKey: true, isComposing: true })
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it('Windows、Linux 上用 Ctrl+Enter 保存', async () => {
    const bridge = new FakeBridge('capture', 'win32')
      .handle('app.status', () => ok(status()))
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState()))
      .handle('capture.saveDraft', () => ok({}))
      .handle('capture.save', () => ok({ entry: entry(), label: RUNNING }))
    await mountCapture(bridge)
    type('Windows 上的记录')
    fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true })
    await settle()
    expect(bridge.callsTo('capture.save')).toHaveLength(1)
    expect(screen.getByText(/Ctrl\+Enter 保存/)).toBeTruthy()
  })

  it('再次呼出时刷新归属并把焦点放回输入区', async () => {
    let label: TargetLabel = { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' }
    const bridge = new FakeBridge('capture')
      .handle('app.status', () => ok(status()))
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState({ target: label })))
      .handle('capture.saveDraft', () => ok({}))
    await mountCapture(bridge)
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    type('保留的输入')
    ;(document.activeElement as HTMLElement | null)?.blur()
    label = RUNNING
    act(() => {
      bridge.emit('capture.shown', {})
    })
    await settle()
    expect(screen.getByRole('button', { name: '将保存到：实现最小对照 · 进行中的会话' })).toBeTruthy()
    expect(document.activeElement).toBe(input())
    expect(value()).toBe('保留的输入')
  })

  it('再次呼出时重读偏好：主窗口把语言从固定中文改成跟随 dsh 后，小窗按 dsh 的语言显示', async () => {
    let current = prefs({ locale: 'zh' })
    const bridge = new FakeBridge('capture')
      .handle('app.status', () => ok(status({ appearance: { locale: 'en', theme: 'light' } })))
      .handle('prefs.get', () => ok(current))
      .handle('capture.state', () => ok(captureState()))
    await mountCapture(bridge)
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    current = prefs({ locale: 'dsh' })
    act(() => {
      bridge.emit('capture.shown', {})
    })
    await settle()
    expect(screen.getByRole('button', { name: 'Will save to: Inbox' })).toBeTruthy()
  })

  it('输入区高度在 4 到 10 行之间伸缩，并请主进程调整小窗高度', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    const first = bridge.window.resizeCapture.mock.calls.at(-1)?.[0]
    expect(first).toBe(captureHeight(4, false))
    type(Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行`).join('\n'))
    await settle()
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(captureHeight(10, false))
    expect(captureLines('a\nb', 0)).toBe(4)
    expect(captureLines('', 6 * 22)).toBe(6)
  })

  it('提示行单独占一行，高度算进小窗高度；「保存到」一直留着', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter', metaKey: true })
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('内容为空')
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
    // jsdom 量不出高度时按一行提示（18 + 8）算。
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(captureHeight(4, false, 26))
    expect(captureHeight(4, false, 26)).toBe(captureHeight(4, false) + 26)
    // 空内容时主按钮本来就不可用。
    expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true)
    type('有内容了')
    expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(false)
  })

  it('保存位置失效：目标按钮直接点开选择器重选，主按钮不可用', async () => {
    const archived = { kind: 'task', id: 'tsk_archived' } as const
    await mountCapture(captureBridge(captureState({ draft: { text: '内容', target: archived, clientRequestId: 'k1' } })))
    const button = screen.getByRole('button', { name: '原来的保存位置已失效，请重选' })
    expect(button.hasAttribute('data-invalid')).toBe(true)
    expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(button)
    await settle()
    expect(screen.getByRole('group', { name: '选择归属' })).toBeTruthy()
  })

  it('选择器：服务端结果里的收件箱项先滤掉，只在底部出现一次', async () => {
    const bridge = captureBridge().handle('capture.targets', () => ok([
      targetOption('task', '实现最小对照', '方案验证'),
      { target: { kind: 'inbox' }, title: '', projectName: null, projectId: null, projectColor: null },
    ]))
    await mountCapture(bridge)
    fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    const picker = screen.getByRole('group', { name: '选择归属' })
    expect(within(picker).getAllByRole('option').map(option => option.textContent)).toEqual(['实现最小对照方案验证', '收件箱稍后再归类'])
  })

  it('保存中：只读、主按钮写「保存中…」、目标按钮不可点', async () => {
    let finish: () => void = () => {}
    const bridge = captureBridge().handle('capture.save', () => new Promise((resolve) => {
      finish = () => {
        resolve(ok({ entry: entry(), label: captureState().target }))
      }
    }))
    await mountCapture(bridge)
    type('一条记录')
    pressSave()
    await settle()
    expect(editorReadOnly(input())).toBe(true)
    expect(screen.getByRole('status').textContent).toBe('正在保存…')
    expect(screen.getByRole('button', { name: '保存中…' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: '将保存到：收件箱' }).hasAttribute('disabled')).toBe(true)
    await act(async () => {
      finish()
      await settle()
    })
  })

  it('「打开主窗口」按钮', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    fireEvent.click(screen.getByRole('button', { name: '打开主窗口' }))
    expect(bridge.window.openMain).toHaveBeenCalledWith()
  })
})

describe('小窗的 Markdown 编辑框（V0.1.5）', () => {
  it('保存的是 Markdown 原文；编辑框里显示成格式，#标签带颜色', async () => {
    const source = '**结论**：先做 #读书 计划\n- 第一条'
    const bridge = captureBridge(captureState({ draft: { text: source, target: null, clientRequestId: 'req-md' } }))
      .handle('capture.save', () => ok({ entry: entry({ body: source }), label: captureState().target }))
    await mountCapture(bridge)
    expect(value()).toBe(source)
    expect(input().querySelector('.db-tag')?.textContent).toBe('#读书')
    expect(input().querySelector('.db-md-strong')).not.toBeNull()
    pressSave()
    await settle()
    expect(bridge.callsTo('capture.save')[0]).toMatchObject({ text: source })
  })

  it('编辑框里的 Enter 只换行或续列表，不保存；输入法选词的 Enter（keyCode 229、isComposing）不改内容也不保存', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    type('- 第一条')
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    expect(value()).toBe('- 第一条')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(value()).toBe('- 第一条\n- ')
    await settle()
    expect(bridge.callsTo('capture.save')).toEqual([])
  })

  it('保存失败、退出只读后焦点回到编辑框，可以直接接着改（只读时编辑区带 tabindex="-1"，仍可聚焦）', async () => {
    let finish: () => void = () => {}
    const bridge = captureBridge().handle('capture.save', () => new Promise((resolve) => {
      finish = () => {
        resolve(fail('daybook/db/write-failed'))
      }
    }))
    await mountCapture(bridge)
    type('要改一下的内容')
    expect(document.activeElement).toBe(input())
    pressSave()
    await settle()
    expect(editorReadOnly(input())).toBe(true)
    expect(input().getAttribute('tabindex')).toBe('-1')
    // 模拟 Chromium 的 focus fixup：编辑区变成不可编辑时焦点被挪到 body（jsdom 不会自己这么做）。
    act(() => {
      input().blur()
    })
    expect(document.activeElement).toBe(document.body)
    await act(async () => {
      finish()
      await settle()
    })
    expect(screen.getByRole('alert').textContent).toContain('保存失败')
    expect(editorReadOnly(input())).toBe(false)
    expect(input().hasAttribute('tabindex')).toBe(false)
    expect(document.activeElement).toBe(input())
    expect(value()).toBe('要改一下的内容')
  })

  it('行首斜杠菜单开着时小窗临时拉高，关掉后恢复', async () => {
    const bridge = captureBridge()
    await mountCapture(bridge)
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(captureHeight(4, false))
    const view = editorViewOf(input())
    typeChars(view, '/')
    await settle()
    expect(document.querySelector('.db-slash-menu')).not.toBeNull()
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(captureHeight(4, false, 0, true))
    expect(captureHeight(4, false, 0, true)).toBe(captureHeight(4, false) + SLASH_MENU_EXTRA_HEIGHT)
    fireEvent.keyDown(input(), { key: 'Escape' })
    await settle()
    expect(document.querySelector('.db-slash-menu')).toBeNull()
    expect(bridge.window.resizeCapture.mock.calls.at(-1)?.[0]).toBe(captureHeight(4, false))
    expect(bridge.window.hideCapture).not.toHaveBeenCalled()
  })

  it('普通文字行上的 Tab 不被编辑框吃掉（焦点能移到底栏）；列表项上 Tab 缩进', async () => {
    await mountCapture(captureBridge())
    type('一行字')
    expect(fireEvent.keyDown(input(), { key: 'Tab' })).toBe(true)
    expect(value()).toBe('一行字')
    type('- 子项')
    expect(fireEvent.keyDown(input(), { key: 'Tab' })).toBe(false)
    expect(value()).toBe('    - 子项')
  })

  it('空时显示带快捷键的占位，开始输入就收起', async () => {
    await mountCapture(captureBridge())
    expect(document.querySelector('.db-capture-placeholder')?.textContent).toContain('⌘↩ 保存')
    type('写了')
    expect(document.querySelector('.db-capture-placeholder')).toBeNull()
  })
})

describe('小窗状态读不到时不丢草稿（A-01、R-02），保存中不再接受输入（7.6）', () => {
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
    expect(screen.getByText('暂时无法确定保存位置')).toBeTruthy()
    expect(value()).toBe('')
    act(() => {
      bridge.emit('capture.shown', {})
    })
    await settle()
    expect(reads()).toBe(2)
    expect(value()).toBe('重启前没保存的半句')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: '将保存到：收件箱' })).toBeTruthy()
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
    act(() => {
      bridge.emit('capture.shown', {})
    })
    await settle()
    expect(value()).toBe('重启前没保存的半句\n读到之前写的')
    expect(screen.getByRole('status').textContent).toBe('已恢复上次没保存的内容，放在了前面，请看过再保存')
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
    fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', metaKey: true })
    await settle()
    const search = screen.getByRole('combobox')
    fireEvent.change(search, { target: { value: '周会' } })
    await settle()
    fireEvent.keyDown(search, { key: 'Enter' })
    await settle()
    act(() => {
      bridge.emit('capture.shown', {})
    })
    await settle()
    expect(screen.getByRole('button', { name: '将保存到：周会纪要' })).toBeTruthy()
  })

  it('保存期间输入区只读、不接受输入；保存成功后不会再写出晚到的草稿', async () => {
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
    type('first')
    pressSave()
    await settle()
    expect(editorReadOnly(input())).toBe(true)
    // 只读的编辑区收不到输入；控制器那边保存中也不接受，输入区保持原样。
    type('first and more')
    expect(value()).toBe('first')
    release()
    await settle()
    expect(value()).toBe('')
    expect(editorReadOnly(input())).toBe(false)
    await act(async () => {
      vi.advanceTimersByTime(DRAFT_MAX_WAIT_MS + 50)
    })
    expect(bridge.callsTo('capture.saveDraft')).toEqual([])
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
