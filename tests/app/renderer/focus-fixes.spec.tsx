// @vitest-environment jsdom
// 专注与会话的几处回归（2026-12-20 审查）：结束会话后记一条的归属失效、⇧⌘S 在专注页和会话卡上、
// 常用事项「添加」的焦点、暂停会话的核对文案、修正记录里的核对说明。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ReconcileInfo } from '../../../src/shared/types.ts'
import { replaceEditorText } from './editor-helpers.ts'
import {
  at, currentSession, disposeControllers, entry, fail, installDomStubs, mainBridge, mountMain, ok, session, settle, targetOption,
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
  checkUnhandled()
})

const SHIFT_CMD_S = { key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }
const ITEM = { id: 'fci_read', title: '读论文' }
const IDLE_STATS = { today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }

function focusBridge(items = [ITEM]) {
  return mainBridge()
    .handle('focus.listItems', () => ok(items))
    .handle('focus.overview', () => ok(IDLE_STATS))
    .handle('focus.history', () => ok({ items: [], next: null }))
}

describe('结束会话后记一条：归属失效', () => {
  it('任务在计时中被归档：保存报「归属目标已失效」后放开选择器，改存到别处能存下来', async () => {
    const project = { ...targetOption('project', '生活'), target: { kind: 'project' as const, id: 'prj_life' } }
    let calls = 0
    const bridge = mainBridge()
      .handle('capture.targets', () => ok([project]))
      .handle('entries.create', () => {
        calls += 1
        return calls === 1 ? fail('daybook/entry/target-invalid') : ok(entry())
      })
    const { bridge: opened } = await mountMain(bridge)
    act(() => {
      opened.emit('ui.notice', { kind: 'session-ended', sessionId: 'wss_1' })
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '会话已结束，要记一条吗？' })
    // 结束会话后的提示默认只读，没有选择器
    expect(within(dialog).queryByRole('combobox', { name: /^将保存到/ })).toBeNull()
    replaceEditorText(within(dialog).getByRole('textbox', { name: '记一条' }), '收尾的一句')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('归属目标已失效')
    // 失效之后能改保存位置
    fireEvent.click(within(dialog).getByRole('combobox', { name: /^将保存到/ }))
    await settle()
    fireEvent.click(screen.getByRole('option', { name: /生活/ }))
    await settle()
    expect(within(dialog).getByRole('combobox', { name: '将保存到：生活' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.create').at(-1)).toMatchObject({ body: '收尾的一句', target: { kind: 'project', id: 'prj_life' } })
    expect(screen.queryByRole('dialog', { name: '会话已结束，要记一条吗？' })).toBeNull()
  })
})

describe('结束专注后的窗口只有「保存」', () => {
  it('没写想法也能点保存：直接关掉，不存空的', async () => {
    const { bridge } = await mountMain(mainBridge())
    act(() => {
      bridge.emit('ui.notice', { kind: 'session-ended', sessionId: 'wss_1' })
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '会话已结束，要记一条吗？' })
    expect(within(dialog).queryByRole('button', { name: '取消' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('entries.create')).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('⇧⌘S 和按钮上标的快捷键一致', () => {
  it('专注页空闲：按计时台选的常用事项开始', async () => {
    const bridge = focusBridge().handle('sessions.start', () => ok(session({ id: 'wss_k', taskId: null, status: 'running', endedAt: null })))
    await mountMain(bridge, { name: 'focus' })
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{}])
    fireEvent.click(screen.getByRole('button', { name: '读论文' }))
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([{}, { focusItemId: ITEM.id }])
  })

  it('没有会话时，别的页面不会凭空开始专注', async () => {
    const bridge = mainBridge().handle('sessions.start', () => ok(session({ taskId: null })))
    await mountMain(bridge, { name: 'inbox' })
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.start')).toEqual([])
  })

  it('专注页和日历页的会话卡：运行中按下暂停，暂停中按下继续', async () => {
    let value = session({ id: 'wss_run', taskId: null, status: 'running', endedAt: null, pauseCount: 0 })
    const bridge = focusBridge()
      .handle('sessions.current', () => ok(currentSession(value, '')))
      .handle('sessions.pause', () => {
        value = { ...value, status: 'paused' }
        return ok(value)
      })
      .handle('sessions.resume', () => {
        value = { ...value, status: 'running' }
        return ok(value)
      })
    const { controller } = await mountMain(bridge, { name: 'focus' })
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.pause')).toEqual([{ id: 'wss_run' }])
    // 换到日历页，侧栏会话卡上的按钮标着同一个快捷键
    act(() => {
      controller.navigate({ name: 'inbox' })
    })
    await settle()
    const card = screen.getByRole('region', { name: /^当前会话/ })
    expect(within(card).getByRole('button', { name: '继续' }).getAttribute('aria-keyshortcuts')).toBe('Shift+Meta+S')
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.resume')).toEqual([{ id: 'wss_run' }])
  })

  it('待核对的会话：打开核对对话框，不暂停也不继续', async () => {
    const pending = session({ id: 'wss_gap', taskId: null, status: 'running', endedAt: null, reconcilePending: true, pauseCount: 0 })
    const bridge = focusBridge()
      .handle('sessions.current', () => ok(currentSession(pending, '')))
    await mountMain(bridge, { name: 'inbox' })
    // 挂载时没有待核对对话框；之后主进程才报告待核对的信息
    bridge.handle('sessions.pendingReconcile', () => ok({
      session: pending, taskTitle: null, lastActivityAt: pending.lastActivityAt, gapMs: 60_000, reason: 'long-gap',
    }))
    fireEvent.keyDown(window, SHIFT_CMD_S)
    await settle()
    expect(bridge.callsTo('sessions.pause')).toEqual([])
    expect(bridge.callsTo('sessions.resume')).toEqual([])
    expect(screen.getByRole('dialog', { name: '核对未结束的会话' })).toBeTruthy()
  })
})

describe('专注页常用事项：添加', () => {
  async function open() {
    const bridge = focusBridge([])
    let count = 0
    bridge.handle('focus.createItem', ({ title }) => {
      count += 1
      return ok({ id: `fci_${count}`, title })
    })
    await mountMain(bridge, { name: 'focus' })
    return bridge
  }

  it('点「添加」后输入框直接拿到焦点，键入后回车加入，焦点回到「添加」；连续做几次都一样', async () => {
    const bridge = await open()
    for (let round = 1; round <= 3; round++) {
      fireEvent.click(screen.getByRole('button', { name: '添加常用事项' }))
      await settle()
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: '添加常用事项' })
      expect(document.activeElement).toBe(input)
      fireEvent.change(input, { target: { value: `事项${round}` } })
      fireEvent.submit(input.closest('form')!)
      await settle()
      expect(bridge.callsTo('focus.createItem')).toHaveLength(round)
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '添加常用事项' }))
    }
  })

  it('Esc 放弃，焦点回到「添加」', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: '添加常用事项' }))
    await settle()
    const input = screen.getByRole('textbox', { name: '添加常用事项' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('textbox', { name: '添加常用事项' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '添加常用事项' }))
  })
})

describe('暂停中的会话待核对', () => {
  const paused = session({
    id: 'wss_paused',
    taskId: null,
    status: 'paused',
    endedAt: null,
    startedAt: at('2026-11-11', '08:00'),
    lastActivityAt: at('2026-11-11', '08:20'),
    reconcilePending: true,
    pauseCount: 1,
    intervals: [{ startAt: at('2026-11-11', '08:00'), endAt: at('2026-11-11', '08:20') }],
  })
  const info: ReconcileInfo = {
    session: paused,
    taskTitle: null,
    lastActivityAt: at('2026-11-11', '08:20'),
    gapMs: 100 * 60_000,
    reason: 'startup',
  }

  it('选项写「保持暂停」，不说接着计时，不重复列「丢弃空白区间」', async () => {
    const { bridge } = await mountMain(mainBridge())
    act(() => {
      bridge.emit('reconcile.needed', info)
    })
    await settle()
    const dialog = screen.getByRole('dialog', { name: '核对未结束的会话' })
    const titles = within(dialog).getAllByRole('radio').map(card => card.querySelector('.db-choice-title')?.textContent)
    expect(titles).toEqual(['以最后活动时间结束', '保持暂停（暂停期间不计时）', '手动填写结束时间'])
    expect(dialog.textContent).not.toContain('接着计时')
    expect(dialog.textContent).toContain('会话仍是暂停')
  })
})

describe('修正记录里的核对说明', () => {
  const RESOLVED = at('2026-11-11', '08:20')
  const base = { oldValue: String(at('2026-11-11', '08:30')), correctedAt: at('2026-11-11', '11:00'), note: '' }
  const done = session({
    id: 'wss_done',
    taskId: null,
    pauseCount: 0,
    startedAt: at('2026-11-11', '08:00'),
    endedAt: RESOLVED,
    corrections: [
      { kind: 'reconcile', newValue: `end-at:${RESOLVED}`, ...base },
      { kind: 'reconcile', newValue: 'continue', ...base },
      { kind: 'reconcile', newValue: 'discard-gap', ...base },
      { kind: 'reconcile', newValue: 'end-at-last-activity', ...base },
      { kind: 'reconcile', newValue: 'something-else', ...base },
    ],
  })

  it('选项翻成可读的说明，手动结束带时间点；认不出的值原样显示', async () => {
    const bridge = focusBridge([])
      .handle('focus.history', () => ok({
        items: [{
          startedAt: done.startedAt, id: done.id, endedAt: done.endedAt, durationMs: 20 * 60_000, status: done.status,
          taskId: null, taskTitle: null, blockId: null, focusTitle: null, reconcilePending: false,
        }],
        next: null,
      }))
      .handle('sessions.detail', () => ok({ session: done, taskTitle: null, projectName: null, entries: [] }))
    await mountMain(bridge, { name: 'focus' })
    fireEvent.click(screen.getByRole('button', { name: /^独立专注 08:00/ }))
    await settle()
    const text = within(screen.getByRole('dialog', { name: /独立专注/ })).getByRole('heading', { name: '修正记录' }).closest('section, div')?.parentElement?.textContent ?? ''
    expect(text).toContain('核对：11-11 08:30 → 手动结束于 11-11 08:20')
    expect(text).toContain('核对：11-11 08:30 → 选择继续')
    expect(text).toContain('核对：11-11 08:30 → 丢弃空白区间')
    expect(text).toContain('核对：11-11 08:30 → 结束于最后活动时间')
    expect(text).toContain('核对：11-11 08:30 → something-else')
    expect(text).not.toContain('end-at:')
  })
})
