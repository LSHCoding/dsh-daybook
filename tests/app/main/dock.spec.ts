// Dock 的串行状态机（design-spec 9.1、D9，审查 API G-4）：show 要等 Promise；hide 推迟到距上次 show 1.1 秒以后，执行前再确认主窗口隐藏。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DockController } from '../../../src/app/main/dock.ts'
import { MemoryLogger } from './infra/helpers.ts'

interface Setup {
  dock: DockController
  calls: string[]
  main: { visible: boolean }
  clock: { now: number }
  finishShow: () => void
}

function setup(options: { slowShow?: boolean } = {}): Setup {
  const calls: string[] = []
  const main = { visible: false }
  const clock = { now: 10_000 }
  let finishShow: () => void = () => {}
  const dock = new DockController({
    dock: {
      show: () => {
        calls.push('show')
        if (options.slowShow !== true) return Promise.resolve()
        return new Promise<void>((resolve) => {
          finishShow = () => {
            calls.push('show-done')
            resolve()
          }
        })
      },
      hide: () => calls.push('hide'),
    },
    mainVisible: () => main.visible,
    now: () => clock.now,
    logger: new MemoryLogger(),
  })
  return {
    dock,
    calls,
    main,
    clock,
    finishShow: () => {
      finishShow()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('DockController', () => {
  it('启动时没有主窗口：立即收起 Dock 图标', async () => {
    const { dock, calls } = setup()
    dock.hideNow()
    await vi.runAllTimersAsync()
    expect(calls).toEqual(['hide'])
    expect(dock.shown).toBe(false)
  })

  it('显示主窗口要等 dock.show() 完成；已经显示时不重复调用', async () => {
    const { dock, calls, finishShow } = setup({ slowShow: true })
    dock.hideNow()
    await vi.runAllTimersAsync()
    let shown = false
    const first = dock.ensureShown().then(() => {
      shown = true
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(shown).toBe(false)
    finishShow()
    await first
    expect(shown).toBe(true)
    await dock.ensureShown()
    expect(calls).toEqual(['hide', 'show', 'show-done'])
  })

  it('普通窗口隐藏时，Dock 推迟到距上次 show 1.1 秒以后收起', async () => {
    const { dock, calls, clock } = setup()
    dock.hideNow()
    await vi.runAllTimersAsync()
    await dock.ensureShown()
    dock.scheduleHide()
    clock.now += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toEqual(['hide', 'show'])
    clock.now += 100
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toEqual(['hide', 'show', 'hide'])
    expect(dock.shown).toBe(false)
  })

  it('等待期间主窗口又显示了：执行前再确认，不收起', async () => {
    const { dock, calls, main, clock } = setup()
    dock.hideNow()
    await vi.runAllTimersAsync()
    await dock.ensureShown()
    dock.scheduleHide()
    main.visible = true
    clock.now += 2_000
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toEqual(['hide', 'show'])
    expect(dock.shown).toBe(true)
  })

  it('显示请求取消还没执行的隐藏', async () => {
    const { dock, calls, clock } = setup()
    dock.hideNow()
    await vi.runAllTimersAsync()
    await dock.ensureShown()
    dock.scheduleHide()
    await dock.ensureShown()
    clock.now += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toEqual(['hide', 'show'])
  })

  it('上次 show 很久以前：主窗口一隐藏就收起', async () => {
    const { dock, calls, clock } = setup()
    dock.hideNow()
    await vi.runAllTimersAsync()
    await dock.ensureShown()
    clock.now += 60_000
    dock.scheduleHide()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual(['hide', 'show', 'hide'])
  })

  it('浮窗立即收起 Dock，离开浮窗模式后普通主窗口恢复 Dock', async () => {
    const { dock, calls, main } = setup()
    main.visible = true
    dock.setFloating(true)
    expect(calls).toEqual(['hide'])
    await dock.ensureShown()
    expect(dock.shown).toBe(false)
    dock.setFloating(false)
    await dock.ensureShown()
    expect(calls).toEqual(['hide', 'show'])
    expect(dock.shown).toBe(true)
  })

  it('等 Dock 显示期间打开了浮窗，显示完成后恢复浮窗所用的状态', async () => {
    const { dock, calls, finishShow } = setup({ slowShow: true })
    dock.hideNow()
    await vi.runAllTimersAsync()
    const showing = dock.ensureShown()
    await vi.advanceTimersByTimeAsync(0)
    dock.setFloating(true)
    finishShow()
    await showing
    expect(calls).toEqual(['hide', 'show', 'show-done', 'hide'])
    expect(dock.shown).toBe(false)
  })

  it('dispose 之后不再动 Dock', async () => {
    const { dock, calls, clock } = setup()
    await dock.ensureShown()
    dock.scheduleHide()
    dock.dispose()
    clock.now += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toEqual([])
  })
})
