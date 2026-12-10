// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { run } from '../../../src/app/renderer/api.ts'
import { sessionElapsed } from '../../../src/shared/time-rules.ts'
import type { ReconcileInfo } from '../../../src/shared/types.ts'
import { advance, createEnv, MINUTE } from '../domain/helpers.ts'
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

  it('时钟回拨过：累计时长和选「以最后活动时间结束」的结果一致，回拨前的区间不截短，也不把回拨量算进去', async () => {
    const start = at('2026-11-11', '08:00')
    // 工作 30 分钟、暂停、回拨到 8:10、核对选保留、继续 5 分钟：最后活动时间是回拨之后的 8:15
    const rolledBack = session({
      id: 'wss_back',
      status: 'running',
      startedAt: start,
      endedAt: null,
      lastActivityAt: at('2026-11-11', '08:15'),
      reconcilePending: true,
      pauseCount: 1,
      intervals: [{ startAt: start, endAt: at('2026-11-11', '08:30') }, { startAt: at('2026-11-11', '08:10'), endAt: null }],
    })
    const { bridge } = await mountMain(mainBridge(), undefined, { now: () => at('2026-11-11', '08:20') })
    act(() => {
      bridge.emit('reconcile.needed', { ...INFO, session: rolledBack, lastActivityAt: rolledBack.lastActivityAt, gapMs: 5 * 60_000 })
    })
    await settle()
    expect(within(dialog()).getAllByRole('definition').at(-1)?.textContent).toBe('35 分')
  })

  it('时钟回拨到开始之前：手动结束时间的下限是正在走的那段，不是排在最后的旧区间', async () => {
    const start = at('2026-11-11', '08:00')
    const rolledBack = session({
      id: 'wss_before',
      status: 'running',
      startedAt: start,
      endedAt: null,
      lastActivityAt: at('2026-11-11', '07:50'),
      reconcilePending: true,
      pauseCount: 1,
      intervals: [{ startAt: at('2026-11-11', '07:45'), endAt: null }, { startAt: start, endAt: at('2026-11-11', '08:05') }],
    })
    const bridge = mainBridge().handle('sessions.reconcile', () => ok(rolledBack))
    await mountMain(bridge, undefined, { now: () => at('2026-11-11', '07:55') })
    act(() => {
      bridge.emit('reconcile.needed', { ...INFO, session: rolledBack, lastActivityAt: rolledBack.lastActivityAt, gapMs: 5 * 60_000 })
    })
    await settle()
    fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
    // 校验提示写在 label 里，这里按开头匹配
    const input = within(dialog()).getByLabelText(/^结束时间/) as HTMLInputElement
    fireEvent.change(input, { target: { value: '2026-11-11T07:40' } })
    expect(within(dialog()).getByRole('alert').textContent).toBe('结束时间要在 11-11 07:45 和现在之间')
    fireEvent.change(input, { target: { value: '2026-11-11T07:50' } })
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
    await settle()
    expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_before', option: 'end-at', endAt: at('2026-11-11', '07:50') }])
  })

  describe('系统时钟比最后活动时间早（C35）', () => {
    const CLOCK_BACK = '这个会话期间系统时钟被调过，累计时长可能不准。请选择这段时间怎么算。'
    const BEHIND_OPTIONS = ['以最后活动时间结束', '按现在的时间继续（晚于现在的时长不算）', '手动填写结束时间', '保留已记录的时长，从现在接着算']
    const radios = (): Array<string | null | undefined> => within(dialog()).getAllByRole('radio').map(radio => radio.closest('label')?.textContent)
    /** 最后活动时间比现在（NOW）晚 offset 毫秒。 */
    const ahead = (offset: number, reason: ReconcileInfo['reason']): ReconcileInfo => ({
      ...INFO,
      session: { ...SESSION, lastActivityAt: NOW + offset },
      lastActivityAt: NOW + offset,
      gapMs: 0,
      reason,
    })
    const open = async (info: ReconcileInfo, bridge = mainBridge()): Promise<void> => {
      await mountMain(bridge)
      act(() => {
        bridge.emit('reconcile.needed', info)
      })
      await settle()
    }

    it('原因是 clock-back：说明换成时钟被调过，只显示一次；继续和丢弃两项换成回拨的含义', async () => {
      await open(ahead(2 * 3_600_000, 'clock-back'))
      expect(within(dialog()).getAllByText(CLOCK_BACK)).toHaveLength(1)
      expect(within(dialog()).queryByText('检测到一段很长的空白，可能是电脑休眠或程序被挂起。')).toBeNull()
      expect(radios()).toEqual(BEHIND_OPTIONS)
    })

    it.each([
      ['startup', '小程序上次退出时，这个会话还没有结束。'],
      ['long-gap', '检测到一段很长的空白，可能是电脑休眠或程序被挂起。'],
    ] as const)('原因是 %s 且时钟比最后活动时间早：原说明后面再显示时钟提示，选项同样换掉', async (reason, text) => {
      await open(ahead(2 * 3_600_000, reason))
      expect(within(dialog()).getByText(text)).toBeTruthy()
      expect(within(dialog()).getByText(CLOCK_BACK)).toBeTruthy()
      expect(radios()).toEqual(BEHIND_OPTIONS)
    })

    it('最后活动时间只比现在晚 60 秒以内：按校时处理，不提示，选项不换', async () => {
      await open(ahead(60_000, 'startup'))
      expect(within(dialog()).queryByText(CLOCK_BACK)).toBeNull()
      expect(radios()).toEqual(['以最后活动时间结束', '继续计时（空白算入）', '手动填写结束时间', '丢弃空白区间后继续'])
    })

    it('原因是 clock-back 但时钟已经调回来了（不 behind）：说明还在，选项按普通含义', async () => {
      await open({ ...INFO, reason: 'clock-back' })
      expect(within(dialog()).getByText(CLOCK_BACK)).toBeTruthy()
      expect(radios()).toEqual(['以最后活动时间结束', '继续计时（空白算入）', '手动填写结束时间', '丢弃空白区间后继续'])
    })

    it.each([
      ['按现在的时间继续（晚于现在的时长不算）', 'continue'],
      ['保留已记录的时长，从现在接着算', 'discard-gap'],
    ] as const)('选「%s」发的还是原来的选项值', async (label, option) => {
      const info = ahead(2 * 3_600_000, 'clock-back')
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(info.session))
      await open(info, bridge)
      fireEvent.click(within(dialog()).getByRole('radio', { name: label }))
      fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option }])
    })

    it('对话框开着时系统时钟被调回：窗口获得焦点后选项换成回拨的含义，已选的选项不变', async () => {
      let clock = NOW
      const bridge = mainBridge()
      await mountMain(bridge, undefined, { now: () => clock })
      act(() => {
        bridge.emit('reconcile.needed', INFO)
      })
      await settle()
      fireEvent.click(within(dialog()).getByRole('radio', { name: '继续计时（空白算入）' }))
      clock = at('2026-11-11', '08:10')
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await settle()
      expect(radios()).toEqual(BEHIND_OPTIONS)
      expect(within(dialog()).getByRole<HTMLInputElement>('radio', { name: '按现在的时间继续（晚于现在的时长不算）' }).checked).toBe(true)
    })

    it('暂停中选过保留、再次待核对：默认值是这段的终点，直接确定不截短已记录的时长', async () => {
      const last = at('2026-11-11', '08:11')
      const closedEnd = at('2026-11-11', '08:30') + 40_000
      const info: ReconcileInfo = {
        ...INFO,
        lastActivityAt: last,
        gapMs: NOW - last,
        session: { ...SESSION, status: 'paused', lastActivityAt: last, intervals: [{ startAt: SESSION.startedAt, endAt: closedEnd }] },
      }
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(info.session))
      await open(info, bridge)
      fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
      const input = within(dialog()).getByLabelText(/^结束时间/) as HTMLInputElement
      expect(input.value).toBe('2026-11-11T08:30')
      fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option: 'end-at', endAt: closedEnd }])
    })

    it('对话框开着、窗口一直没失焦：时钟被调回后 30 秒内选项也换成回拨的含义', async () => {
      let clock = NOW
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      try {
        const bridge = mainBridge()
        await mountMain(bridge, undefined, { now: () => clock })
        act(() => {
          bridge.emit('reconcile.needed', INFO)
        })
        await settle()
        expect(radios()).not.toEqual(BEHIND_OPTIONS)
        clock = at('2026-11-11', '08:10')
        act(() => {
          vi.advanceTimersByTime(30_000)
        })
        await settle()
        expect(radios()).toEqual(BEHIND_OPTIONS)
      } finally {
        vi.useRealTimers()
      }
    })

    it('校验用这一刻的时钟：打开对话框后刚过去的一分钟不会被判成晚于现在', async () => {
      let clock = NOW
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(SESSION))
      await mountMain(bridge, undefined, { now: () => clock })
      act(() => {
        bridge.emit('reconcile.needed', INFO)
      })
      await settle()
      fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
      clock = NOW + 65_000
      fireEvent.change(within(dialog()).getByLabelText(/^结束时间/), { target: { value: '2026-11-11T10:01' } })
      expect(within(dialog()).queryByRole('alert')).toBeNull()
    })

    it('选过保留、时钟又调回来：手动结束时间默认是最后活动时间，直接确定不把回拨量算成工作时长', async () => {
      const last = at('2026-11-11', '08:15')
      const info: ReconcileInfo = {
        ...INFO,
        lastActivityAt: last,
        gapMs: NOW - last,
        session: {
          ...SESSION,
          lastActivityAt: last,
          intervals: [{ startAt: SESSION.startedAt, endAt: at('2026-11-11', '08:30') }, { startAt: at('2026-11-11', '08:10'), endAt: null }],
        },
      }
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(info.session))
      await open(info, bridge)
      fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
      const input = within(dialog()).getByLabelText(/^结束时间/) as HTMLInputElement
      // 取已关闭那段的终点（08:30）的话，08:10–08:30 这段回拨量会被记成工作时长
      expect(input.value).toBe('2026-11-11T08:15')
      fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option: 'end-at', endAt: last }])
    })

    it('回拨到会话开始前再合盖：手填默认取最后活动时间，回拨量不计入工作时长', async () => {
      const day = '2026-11-11'
      const env = createEnv({ now: at(day, '10:00') })
      try {
        const taskId = env.s.tasks.create({ title: '回拨后的任务' }).id
        const { id } = env.s.sessions.start({ taskId })
        advance(env, 30 * MINUTE)
        env.clock.now = at(day, '09:00')
        env.s.sessions.heartbeat()
        env.s.sessions.reconcile({ id, option: 'discard-gap' })
        for (let elapsed = 0; elapsed < 5 * MINUTE; elapsed += 30_000) advance(env, 30_000)
        env.clock.now = at(day, '13:00')
        env.s.sessions.heartbeat()
        const info = env.s.sessions.pendingReconcile()
        if (info === null) throw new Error('会话应当等待核对')
        expect(info.session.startedAt).toBe(at(day, '10:00'))
        expect(info.lastActivityAt).toBe(at(day, '09:05'))
        expect(info.session.intervals).toContainEqual({ startAt: at(day, '09:00'), endAt: null })

        const bridge = mainBridge().handle('sessions.reconcile', params => ok(env.s.sessions.reconcile(params)))
        await mountMain(bridge, undefined, { now: () => env.clock.now })
        act(() => {
          bridge.emit('reconcile.needed', info)
        })
        await settle()
        fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
        const input = within(dialog()).getByLabelText(/^结束时间/) as HTMLInputElement
        const defaultValue = input.value
        fireEvent.click(within(dialog()).getByRole('button', { name: '确定' }))
        await settle()
        expect({
          defaultValue,
          confirms: bridge.callsTo('sessions.reconcile'),
          elapsed: sessionElapsed(env.s.sessions.detail({ id }).session, env.clock.now),
        }).toEqual({
          defaultValue: `${day}T09:05`,
          confirms: [{ id, option: 'end-at', endAt: at(day, '09:05') }],
          elapsed: 35 * MINUTE,
        })
      } finally {
        env.close()
      }
    })

    it('回拨时手动结束时间的默认值晚于现在：提示改填，确定不可用，不预填会截短时长的时间', async () => {
      const closedEnd = NOW + 30 * 60_000
      const info: ReconcileInfo = {
        ...ahead(10 * 60_000, 'clock-back'),
        session: {
          ...SESSION,
          status: 'paused',
          lastActivityAt: NOW + 10 * 60_000,
          intervals: [{ startAt: SESSION.startedAt, endAt: closedEnd }],
        },
      }
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(info.session))
      await open(info, bridge)
      fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
      const input = within(dialog()).getByLabelText(/^结束时间/) as HTMLInputElement
      // 默认值是这段已关闭区间的终点（10:30），晚于现在（10:00）
      expect(input.value).toBe('2026-11-11T10:30')
      expect(within(dialog()).getByRole('alert').textContent).toBe('结束时间要在 11-11 08:00 和现在之间')
      const confirm = within(dialog()).getByRole<HTMLButtonElement>('button', { name: '确定' })
      expect(confirm.disabled).toBe(true)
      fireEvent.click(confirm)
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([])
      // 改成现在之前的时间才能确定
      fireEvent.change(input, { target: { value: '2026-11-11T09:30' } })
      expect(confirm.disabled).toBe(false)
      fireEvent.click(confirm)
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: 'wss_gap', option: 'end-at', endAt: at('2026-11-11', '09:30') }])
    })

    it('最后一段的开始晚于现在：手填没有合法取值，显示说明，确定保持不可用', async () => {
      const info: ReconcileInfo = {
        ...ahead(2 * 3_600_000, 'clock-back'),
        session: {
          ...SESSION,
          lastActivityAt: NOW + 2 * 3_600_000,
          intervals: [{ startAt: SESSION.startedAt, endAt: at('2026-11-11', '09:00') }, { startAt: NOW + 3_600_000, endAt: null }],
        },
      }
      const bridge = mainBridge().handle('sessions.reconcile', () => ok(info.session))
      await open(info, bridge)
      fireEvent.click(within(dialog()).getByRole('radio', { name: '手动填写结束时间' }))
      expect(within(dialog()).getByRole('alert').textContent).toBe('最后一段的开始时间晚于现在，这里没有可填的结束时间。请选择其他选项。')
      expect(within(dialog()).queryByLabelText(/^结束时间/)).toBeNull()
      const confirm = within(dialog()).getByRole<HTMLButtonElement>('button', { name: '确定' })
      expect(confirm.disabled).toBe(true)
      fireEvent.click(confirm)
      await settle()
      expect(bridge.callsTo('sessions.reconcile')).toEqual([])
      // 改选其他选项后可以确定
      fireEvent.click(within(dialog()).getByRole('radio', { name: '保留已记录的时长，从现在接着算' }))
      expect(within(dialog()).queryByRole('alert')).toBeNull()
      expect(confirm.disabled).toBe(false)
    })
  })

  it.each([
    { tz: 'Asia/Shanghai', start: SESSION.startedAt + 20_000, last: SESSION.startedAt + 40_000, text: '2026-11-11T08:00' },
    { tz: 'America/New_York', start: Date.UTC(2026, 10, 1, 5, 30), last: Date.UTC(2026, 10, 1, 6, 40), text: '2026-11-01T01:40' },
  ])('手动结束不改默认值时保留精确的最后活动时间（$tz）', async ({ tz, start, last, text }) => {
    const current = session({
      ...SESSION, startedAt: start, lastActivityAt: last, intervals: [{ startAt: start, endAt: null }],
    })
    const now = last + 3_600_000
    const bridge = mainBridge().handle('sessions.reconcile', () => ok(current))
    await mountMain(bridge, undefined, { tz, now: () => now })
    act(() => {
      bridge.emit('reconcile.needed', { ...INFO, session: current, lastActivityAt: last, gapMs: now - last })
    })
    await settle()
    const form = within(dialog())
    fireEvent.click(form.getByRole('radio', { name: '手动填写结束时间' }))
    expect(form.getByLabelText<HTMLInputElement>(/^结束时间/).value).toBe(text)
    expect(form.queryByRole('alert')).toBeNull()
    fireEvent.click(form.getByRole('button', { name: '确定' }))
    await settle()
    expect(bridge.callsTo('sessions.reconcile')).toEqual([{ id: current.id, option: 'end-at', endAt: last }])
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

  it('可以稍后核对；侧栏会话卡显示「去核对」并能再打开对话框', async () => {
    const bridge = mainBridge()
      .handle('sessions.current', () => ok(currentSession(SESSION)))
      .handle('sessions.pendingReconcile', () => ok(INFO))
    const { controller } = await mountMain(bridge)
    // 启动时就有待核对的会话：主动查一次，对话框直接出现。
    expect(dialog()).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole('button', { name: '稍后核对' }))
    expect(controller.state.reconcile).toBeNull()
    const card = screen.getByRole('region', { name: '当前会话：实现最小对照' })
    expect(card.dataset.state).toBe('reconcile')
    expect(within(card).getByText('08:50 后没有活动')).toBeTruthy()
    // 待核对期间会话卡的时长停在最后活动时间（50 分钟），不把空白算进去，也不走。
    expect(card.querySelector('.db-session-clock')?.textContent).toBe('已计 50 分')
    expect(within(card).queryByRole('button', { name: '暂停' })).toBeNull()
    expect(within(card).queryByRole('button', { name: '结束' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: '去核对' }))
    await settle()
    expect(dialog()).toBeTruthy()
  })
})

describe('「这个会话需要先核对」的错误（daybook/session/reconcile-pending）', () => {
  it('操作被拒时显示可读原因，并提供「去核对」打开核对对话框', async () => {
    const running = session({ id: 'wss_run', status: 'running', endedAt: null, intervals: [{ startAt: at('2026-11-11', '09:00'), endAt: null }] })
    let pending = false
    const bridge = mainBridge()
      .handle('sessions.current', () => ok(currentSession(running)))
      // 界面上的会话还显示为运行中，主进程这时已经发现长空白、把它置为待核对。
      .handle('sessions.pause', () => {
        pending = true
        return { ok: false, error: { code: 'daybook/session/reconcile-pending' } }
      })
      .handle('sessions.pendingReconcile', () => ok(pending ? INFO : null))
    await mountMain(bridge)
    const card = screen.getByRole('region', { name: '当前会话：实现最小对照' })
    fireEvent.click(within(card).getByRole('button', { name: '暂停' }))
    await settle()
    const toast = screen.getByRole('alert')
    expect(toast.textContent).toContain('这个会话需要先核对')
    fireEvent.click(within(toast).getByRole('button', { name: '去核对' }))
    await settle()
    expect(dialog()).toBeTruthy()
    expect(screen.queryByText('这个会话需要先核对')).toBeNull()
  })

  it('开始新会话时当前会话待核对：不去结束它，而是先核对', async () => {
    const bridge = mainBridge()
      .handle('sessions.current', () => ok(currentSession(SESSION)))
      .handle('sessions.start', () => ({ ok: false, error: { code: 'daybook/session/already-open' } }))
      .handle('sessions.pendingReconcile', () => ok(INFO))
    const { controller } = await mountMain(bridge)
    // 启动时弹出的核对对话框先放一放。
    fireEvent.click(within(dialog()).getByRole('button', { name: '稍后核对' }))
    act(() => {
      run(controller.startSession('tsk_other'))
    })
    await settle()
    const confirm = screen.getByRole('dialog', { name: '有一个待核对的会话' })
    expect(confirm.textContent).toContain('「实现最小对照」的会话还没有核对')
    fireEvent.click(within(confirm).getByRole('button', { name: '去核对' }))
    await settle()
    expect(dialog()).toBeTruthy()
    expect(bridge.callsTo('sessions.end')).toEqual([])
  })
})
