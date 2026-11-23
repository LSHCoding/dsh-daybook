// 退出流程（design-spec 5.7、5.8、5.2）：用户退出先问会话、关机不问、重启自己 relaunch、删除运行时写标记；收尾的顺序。
import { describe, expect, it } from 'vitest'
import { planQuit, QuitFlow, type OpenSessionInfo, type QuitSteps, type SessionChoice } from '../../../src/app/main/quit.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

interface Setup {
  flow: QuitFlow
  calls: string[]
  answer: (choice: SessionChoice) => void
}

function setup(options: {
  session?: OpenSessionInfo | null
  hosts?: number
  update?: boolean
  endFails?: boolean
  closeNever?: boolean
} = {}): Setup {
  const calls: string[] = []
  let answer: (choice: SessionChoice) => void = () => {}
  const steps: QuitSteps = {
    openSession: () => options.session ?? null,
    askAboutSession: (session) => {
      calls.push(`ask:${session.taskTitle}`)
      return new Promise<SessionChoice>((resolve) => {
        answer = resolve
      })
    },
    endSession: (id) => {
      calls.push(`end:${id}`)
      if (options.endFails === true) throw new Error('reconcile pending')
    },
    keepSession: () => calls.push('keep'),
    teardown: () => calls.push('teardown'),
    flushDraft: async () => {},
    saveState: () => calls.push('save-state'),
    markRuntimeDelete: () => calls.push('runtime-marker'),
    hostCount: () => options.hosts ?? 1,
    bye: reason => calls.push(`bye:${reason}`),
    closeServer: () => {
      calls.push('close-server')
      return options.closeNever === true ? new Promise<void>(() => {}) : Promise.resolve()
    },
    stopDiscovery: () => calls.push('discovery'),
    closeDatabase: () => calls.push('database'),
    deleteRuntimeNow: () => calls.push('runtime-delete'),
    updateAvailable: () => options.update === true,
    relaunch: () => calls.push('relaunch'),
    exit: code => calls.push(`exit:${code}`),
  }
  const flow = new QuitFlow({ steps, logger: new MemoryLogger(), closeTimeoutMs: 50 })
  return {
    flow,
    calls,
    answer: (choice) => {
      answer(choice)
    },
  }
}

const RUNNING: OpenSessionInfo = { id: 'wss_1', taskTitle: '实现最小对照', pending: false }

describe('planQuit', () => {
  it('每种请求的 bye 原因、是否询问、是否重启、是否删除运行时', () => {
    expect(planQuit({ kind: 'user' }, false)).toEqual({ bye: 'user-quit', ask: true, keepSession: false, relaunch: false, runtimeDelete: false })
    expect(planQuit({ kind: 'shutdown' }, false)).toEqual({ bye: 'shutdown', ask: false, keepSession: true, relaunch: false, runtimeDelete: false })
    expect(planQuit({ kind: 'restart' }, false)).toMatchObject({ bye: 'restart', ask: false, relaunch: true })
    expect(planQuit({ kind: 'restart' }, true)).toMatchObject({ bye: 'update', relaunch: true })
    expect(planQuit({ kind: 'host', reason: 'restart' }, false)).toMatchObject({ bye: 'restart', relaunch: true, keepSession: true })
    expect(planQuit({ kind: 'host', reason: 'update' }, false)).toMatchObject({ bye: 'update', relaunch: true })
    expect(planQuit({ kind: 'host', reason: 'runtime-delete' }, false))
      .toEqual({ bye: 'shutdown', ask: false, keepSession: true, relaunch: false, runtimeDelete: false })
    expect(planQuit({ kind: 'clear-runtime' }, false))
      .toEqual({ bye: 'runtime-delete', ask: false, keepSession: true, relaunch: false, runtimeDelete: true })
  })
})

describe('QuitFlow', () => {
  it('没有会话时用户退出不问，按 5.7 的顺序收尾', async () => {
    const { flow, calls } = setup()
    await expect(flow.request({ kind: 'user' })).resolves.toBe('quit')
    expect(calls).toEqual(['teardown', 'save-state', 'bye:user-quit', 'close-server', 'discovery', 'database', 'exit:0'])
    expect(flow.finalizing).toBe(true)
  })

  it('有运行中的会话时先问；选「保持」置为待核对后退出', async () => {
    const { flow, calls, answer } = setup({ session: RUNNING })
    const quitting = flow.request({ kind: 'user' })
    await Promise.resolve()
    expect(flow.asking).toBe(true)
    expect(calls).toEqual(['ask:实现最小对照'])
    answer('keep')
    await expect(quitting).resolves.toBe('quit')
    expect(calls.slice(0, 3)).toEqual(['ask:实现最小对照', 'keep', 'teardown'])
    expect(calls).toContain('bye:user-quit')
  })

  it('选「结束会话」先结束再退出；结束失败时照「保持」处理', async () => {
    const ended = setup({ session: RUNNING })
    const first = ended.flow.request({ kind: 'user' })
    await Promise.resolve()
    ended.answer('end')
    await first
    expect(ended.calls.slice(0, 2)).toEqual(['ask:实现最小对照', 'end:wss_1'])
    expect(ended.calls).not.toContain('keep')

    const failing = setup({ session: RUNNING, endFails: true })
    const second = failing.flow.request({ kind: 'user' })
    await Promise.resolve()
    failing.answer('end')
    await second
    expect(failing.calls.slice(0, 3)).toEqual(['ask:实现最小对照', 'end:wss_1', 'keep'])
  })

  it('选「取消」不退出，什么都不收尾；之后还能再退出', async () => {
    const { flow, calls, answer } = setup({ session: RUNNING })
    const quitting = flow.request({ kind: 'user' })
    await Promise.resolve()
    answer('cancel')
    await expect(quitting).resolves.toBe('cancelled')
    expect(calls).toEqual(['ask:实现最小对照'])
    expect(flow.finalizing).toBe(false)
    const again = flow.request({ kind: 'user' })
    await Promise.resolve()
    answer('keep')
    await expect(again).resolves.toBe('quit')
  })

  it('待核对的会话不问，原样留到下次启动', async () => {
    const { flow, calls } = setup({ session: { ...RUNNING, pending: true } })
    await flow.request({ kind: 'user' })
    expect(calls.some(call => call.startsWith('ask:'))).toBe(false)
    expect(calls[0]).toBe('keep')
  })

  it('系统关机不弹询问：会话置为待核对，bye 说 shutdown', async () => {
    const { flow, calls } = setup({ session: RUNNING })
    await flow.request({ kind: 'shutdown' })
    expect(calls).toEqual(['keep', 'teardown', 'save-state', 'bye:shutdown', 'close-server', 'discovery', 'database', 'exit:0'])
  })

  it('问用户的期间关机：立即收尾，之后用户的选择作废', async () => {
    const { flow, calls, answer } = setup({ session: RUNNING })
    const user = flow.request({ kind: 'user' })
    await Promise.resolve()
    await expect(flow.request({ kind: 'shutdown' })).resolves.toBe('quit')
    answer('end')
    await expect(user).resolves.toBe('busy')
    expect(calls.filter(call => call.startsWith('exit:'))).toEqual(['exit:0'])
    expect(calls).not.toContain('end:wss_1')
    expect(calls).toContain('bye:shutdown')
  })

  it('收尾开始后的请求合并为一次；问的期间再点「退出」也只问一次', async () => {
    const { flow, calls, answer } = setup({ session: RUNNING })
    const first = flow.request({ kind: 'user' })
    await Promise.resolve()
    await expect(flow.request({ kind: 'user' })).resolves.toBe('busy')
    answer('keep')
    await first
    await expect(flow.request({ kind: 'host', reason: 'restart' })).resolves.toBe('busy')
    expect(calls.filter(call => call.startsWith('ask:'))).toHaveLength(1)
  })

  it('Host 的 restart 和用户的「重启小窗」：保持会话、bye 之后 relaunch 再退出', async () => {
    const host = setup({ session: RUNNING })
    await host.flow.request({ kind: 'host', reason: 'restart' })
    expect(host.calls).toEqual(['keep', 'teardown', 'save-state', 'bye:restart', 'close-server', 'discovery', 'database', 'relaunch', 'exit:0'])
    const user = setup({ update: true })
    await user.flow.request({ kind: 'restart' })
    expect(user.calls).toContain('bye:update')
    expect(user.calls.indexOf('relaunch')).toBeLessThan(user.calls.indexOf('exit:0'))
  })

  it('全量清除时删除运行时：先写待删标记再 bye；没有 Host 连着时关库之后自己删', async () => {
    const connected = setup({ hosts: 1 })
    await connected.flow.request({ kind: 'clear-runtime' })
    expect(connected.calls.indexOf('runtime-marker')).toBeLessThan(connected.calls.indexOf('bye:runtime-delete'))
    expect(connected.calls).not.toContain('runtime-delete')
    expect(connected.calls).not.toContain('relaunch')

    const alone = setup({ hosts: 0 })
    await alone.flow.request({ kind: 'clear-runtime' })
    expect(alone.calls.indexOf('database')).toBeLessThan(alone.calls.indexOf('runtime-delete'))
    expect(alone.calls.at(-1)).toBe('exit:0')
  })

  it('socket 服务关不掉时不卡住退出', async () => {
    const { flow, calls } = setup({ closeNever: true })
    await flow.request({ kind: 'shutdown' })
    expect(calls.at(-1)).toBe('exit:0')
  })
})
