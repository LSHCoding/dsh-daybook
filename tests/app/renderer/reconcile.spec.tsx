// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ReconcileInfo } from '../../../src/shared/types.ts'
import {
  at, currentSession, disposeControllers, installDomStubs, mainBridge, mountMain, NOW, ok, session, settle, trapUnhandled,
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

// 8:00 开始计时，8:50 最后活动，之后休眠到 10:00（现在）。
const SESSION = session({
  id: 'wss_gap',
  status: 'running',
  startedAt: at('2026-11-11', '08:00'),
  endedAt: null,
  lastActivityAt: at('2026-11-11', '08:50'),
  reconcilePending: true,
  pauseCount: 0,
  intervals: [{ startAt: at('2026-11-11', '08:00'), endAt: null }],
})

const INFO: ReconcileInfo = {
  session: SESSION,
  taskTitle: '实现最小对照',
  lastActivityAt: at('2026-11-11', '08:50'),
  gapMs: NOW - at('2026-11-11', '08:50'),
  reason: 'long-gap',
}

function dialog(): HTMLElement {
  return screen.getByRole('dialog', { name: '核对未结束的会话' })
}

describe('会话核对（R-01 恢复流程、AT-11，design-spec 9.7）', () => {
  it('收到 reconcile.needed 时打开：显示开始、最后活动、空白区间，累计时长截止到最后活动时间', async () => {
    const { bridge } = await mountMain(mainBridge())
    act(() => {
      bridge.emit('reconcile.needed', INFO)
    })
    await settle()
    const facts = within(dialog()).getAllByRole('definition').map(dd => dd.textContent)
    expect(facts).toEqual(['实现最小对照', '11-11 08:00', '11-11 08:50', '1 小时 10 分', '50 分'])
    expect(within(dialog()).getAllByRole('radio').map(radio => radio.closest('label')?.textContent)).toEqual([
      '以最后活动时间结束',
      '继续计时（空白算入）',
      '手动填写结束时间',
      '丢弃空白区间后继续',
    ])
    // 选择之前不改数据：「确定」不可用。
    expect(within(dialog()).getByRole<HTMLButtonElement>('button', { name: '确定' }).disabled).toBe(true)
  })

  it('四个选项各自带上对应的参数', async () => {
    for (const [label, option] of [
      ['以最后活动时间结束', 'end-at-last-activity'],
      ['继续计时（空白算入）', 'continue'],
      ['丢弃空白区间后继续', 'discard-gap'],
    ] as const) {
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(SESSION))
      await mountMain(bridge)
      act(() => {
        bridge.emit('reconcile.needed', INFO)
      })
      await settle()
      fireEvent.click(within(dialog()).getByRole('radio', { name: label }))
      fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option }])
      expect(screen.queryByRole('dialog')).toBeNull()
      cleanup()
      disposeControllers()
    }
  })

  it('手动填写结束时间：要在最后一个区间的开始和现在之间', async () => {
    const bridge = mainBridge().handle('sessions.reconcile', () => ok(SESSION))
    await mountMain(bridge)
    act(() => {
      bridge.emit('reconcile.needed', INFO)
    })
    await settle()
    fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
    const input = within(dialog()).getByLabelText('结束时间') as HTMLInputElement
    expect(input.value).toBe('2026-11-11T08:50')
    fireEvent.change(input, { target: { value: '2026-11-11T07:30' } })
    expect(within(dialog()).getByRole('alert').textContent).toBe('结束时间要在 11-11 08:00 和现在之间')
    expect(within(dialog()).getByRole<HTMLButtonElement>('button', { name: '确定' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '2026-11-11T09:15' } })
    fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
    await settle()
    expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option: 'end-at', endAt: at('2026-11-11', '09:15') }])
  })

  it('可以稍后核对；顶栏显示「需要核对」并能再打开对话框', async () => {
    const bridge = mainBridge()
      .handle('sessions.current', () => ok(currentSession(SESSION)))
      .handle('sessions.pendingReconcile', () => ok(INFO))
    const { controller } = await mountMain(bridge)
    // 启动时就有待核对的会话：主动查一次，对话框直接出现。
    expect(dialog()).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole('button', { name: '稍后核对' }))
    expect(controller.state.reconcile).toBeNull()
    const topbar = document.querySelector<HTMLElement>('.db-topbar')!
    expect(within(topbar).getByText('待核对')).toBeTruthy()
    // 待核对期间顶栏的时长截止到最后活动时间（50 分钟），不把空白算进去。
    expect(topbar.querySelector('.db-session-clock')?.textContent).toBe('50:00')
    expect(within(topbar).queryByRole('button', { name: '暂停' })).toBeNull()
    fireEvent.click(within(topbar).getByRole('button', { name: '需要核对' }))
    await settle()
    expect(dialog()).toBeTruthy()
  })
})
