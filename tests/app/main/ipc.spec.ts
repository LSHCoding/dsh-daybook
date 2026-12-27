// 渲染进程 IPC 的来源核对、按窗口的方法白名单、参数形状检查与错误形状（design-spec 8.2、13，审查加固 5）。
import { describe, expect, it } from 'vitest'
import { IPC, type WindowKind } from '../../../src/app/main/channels.ts'
import { Dispatcher, isPlainObject, type MethodHandler } from '../../../src/app/main/dispatcher.ts'
import { registerIpc, UntrustedSenderError } from '../../../src/app/main/ipc.ts'
import type { AppMethod } from '../../../src/shared/app-api.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { FakeIpc } from './infra/fake-platform.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

const MAIN = { id: 'main webContents' }
const CAPTURE = { id: 'capture webContents' }

function setup(handlers: Partial<Record<AppMethod, MethodHandler>> = {}) {
  const logger = new MemoryLogger()
  const dispatcher = new Dispatcher({ handler: method => handlers[method], logger, now: () => 0 })
  const ipc = new FakeIpc()
  const calls: string[] = []
  const rejected: string[] = []
  const ready: WindowKind[] = []
  registerIpc(ipc, {
    classify: (sender): WindowKind | null => {
      if (sender === MAIN) return 'main'
      if (sender === CAPTURE) return 'capture'
      return null
    },
    dispatcher,
    rendererCalled: source => ready.push(source),
    hideCapture: () => calls.push('hideCapture'),
    resizeCapture: height => calls.push(`resize:${height}`),
    openMain: (page, source) => calls.push(`openMain:${source}:${page === null ? 'null' : page.name}`),
    captureFocused: () => calls.push('captureFocused'),
    onRejected: (channel, why) => rejected.push(`${channel}:${why}`),
  })
  return { ipc, calls, rejected, logger, ready }
}

describe('Dispatcher（经 IPC）', () => {
  it('快速记录小窗只能调用 CAPTURE_METHODS；主窗口可以调用全部方法', async () => {
    const { ipc } = setup({ 'projects.create': () => ['p'], 'capture.state': () => 'state' })
    await expect(ipc.invoke(IPC.call, CAPTURE, 'projects.create', {})).resolves.toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } })
    await expect(ipc.invoke(IPC.call, CAPTURE, 'capture.state', {})).resolves.toEqual({ ok: true, value: 'state' })
    await expect(ipc.invoke(IPC.call, MAIN, 'projects.create', {})).resolves.toEqual({ ok: true, value: ['p'] })
    await expect(ipc.invoke(IPC.call, MAIN, 'constructor', {})).resolves.toMatchObject({ ok: false, error: { detail: 'method' } })
    await expect(ipc.invoke(IPC.call, MAIN, 42, {})).resolves.toMatchObject({ ok: false })
  })

  it('不是自己的窗口发来的调用一律拒绝', async () => {
    const { ipc, rejected, ready } = setup({ 'projects.list': () => [] })
    await expect(ipc.invoke(IPC.call, { id: 'someone else' }, 'projects.list', {})).rejects.toBeInstanceOf(UntrustedSenderError)
    expect(rejected).toEqual([`${IPC.call}:sender`])
    expect(ready).toEqual([])
  })

  it('来源核对通过的调用（哪怕方法被拒绝）都报告「这个窗口的界面就绪了」，在分发之前；窗口操作的 send 不算', async () => {
    const order: string[] = []
    let seen: WindowKind[] = []
    // 处理函数执行时，这次调用的就绪报告已经发出（界面就绪时先补送排着的事件，再回这次调用的结果）。
    const { ipc, ready } = setup({ 'capture.state': () => order.push(`handler after ${seen.length}`) })
    seen = ready
    ipc.send(IPC.resizeCapture, CAPTURE, 120)
    ipc.send(IPC.captureFocused, CAPTURE)
    expect(ready).toEqual([])
    await ipc.invoke(IPC.call, CAPTURE, 'projects.list', {})
    expect(ready).toEqual(['capture'])
    await ipc.invoke(IPC.call, CAPTURE, 'capture.state', {})
    await ipc.invoke(IPC.call, MAIN, 'app.status', {})
    expect(ready).toEqual(['capture', 'capture', 'main'])
    expect(order).toEqual(['handler after 2'])
  })

  it('参数必须是普通对象；没有参数时当作空对象', async () => {
    const seen: unknown[] = []
    const { ipc } = setup({ 'prefs.get': (params) => {
      seen.push(params)
      return 'ok'
    } })
    for (const bad of [null, [], 'x', 3, new Date()]) {
      await expect(ipc.invoke(IPC.call, MAIN, 'prefs.get', bad)).resolves.toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: '(root)' } })
    }
    await expect(ipc.invoke(IPC.call, MAIN, 'prefs.get', undefined)).resolves.toEqual({ ok: true, value: 'ok' })
    await expect(ipc.invoke(IPC.call, MAIN, 'prefs.get', Object.create(null))).resolves.toEqual({ ok: true, value: 'ok' })
    expect(seen).toHaveLength(2)
    expect(isPlainObject({ a: 1 })).toBe(true)
  })

  it('失败以 ErrorInfo 返回：业务错误原样，Host 请求失败取它带回的错误，其他异常归为 internal；没实现的方法如实说明', async () => {
    const { ipc, logger } = setup({
      'tasks.create': () => {
        throw new DaybookError('daybook/task/title-required')
      },
      'app.openDsh': () => Promise.reject(new RpcError(-32010, { code: 'daybook/host/offline' })),
      'projects.get': () => {
        throw new TypeError('boom\nsecond line')
      },
    })
    await expect(ipc.invoke(IPC.call, MAIN, 'tasks.create', {})).resolves.toEqual({ ok: false, error: { code: 'daybook/task/title-required' } })
    await expect(ipc.invoke(IPC.call, MAIN, 'app.openDsh', {})).resolves.toEqual({ ok: false, error: { code: 'daybook/host/offline' } })
    await expect(ipc.invoke(IPC.call, MAIN, 'projects.get', {})).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'boom' } })
    await expect(ipc.invoke(IPC.call, MAIN, 'reviews.list', {})).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'not implemented: reviews.list' } })
    // 日志只有方法名和错误码。
    expect(logger.dump()).not.toContain('boom')
  })
})

describe('Dispatcher 的拒绝', () => {
  it('refuse 给出原因时不调用处理函数、不记日志（例如正在退出）', async () => {
    const logger = new MemoryLogger()
    let called = 0
    let quitting = false
    const dispatcher = new Dispatcher({
      handler: () => () => ++called,
      logger,
      now: () => 0,
      refuse: () => (quitting ? { code: 'daybook/internal', detail: 'quitting' } : null),
    })
    await expect(dispatcher.dispatch('projects.list', {}, 'main')).resolves.toEqual({ ok: true, value: 1 })
    quitting = true
    await expect(dispatcher.dispatch('projects.list', {}, 'main')).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'quitting' } })
    expect(called).toBe(1)
    expect(logger.entries).toEqual([])
  })
})

describe('窗口操作', () => {
  it('隐藏、调整高度、报告焦点只接受小窗；打开主窗口两个窗口都可以', () => {
    const { ipc, calls, rejected } = setup()
    ipc.send(IPC.hideCapture, MAIN)
    ipc.send(IPC.resizeCapture, MAIN, 200)
    ipc.send(IPC.captureFocused, MAIN)
    expect(calls).toEqual([])
    expect(rejected).toEqual([`${IPC.hideCapture}:sender`, `${IPC.resizeCapture}:sender`, `${IPC.captureFocused}:sender`])
    ipc.send(IPC.hideCapture, CAPTURE)
    ipc.send(IPC.resizeCapture, CAPTURE, 298)
    ipc.send(IPC.captureFocused, CAPTURE)
    ipc.send(IPC.openMain, CAPTURE, { name: 'task', id: `tsk_${'0'.repeat(32)}` })
    ipc.send(IPC.openMain, MAIN, null)
    expect(calls).toEqual(['hideCapture', 'resize:298', 'captureFocused', 'openMain:capture:task', 'openMain:main:null'])
  })

  it('参数不对的忽略：高度不是正的有限数、页面不是固定形状', () => {
    const { ipc, calls, rejected } = setup()
    ipc.send(IPC.resizeCapture, CAPTURE, Number.NaN)
    ipc.send(IPC.resizeCapture, CAPTURE, -1)
    ipc.send(IPC.resizeCapture, CAPTURE, '200')
    ipc.send(IPC.openMain, MAIN, { name: 'task', id: 'not-an-id' })
    ipc.send(IPC.openMain, MAIN, { name: 'settings', extra: true })
    expect(calls).toEqual([])
    expect(rejected.every(entry => entry.endsWith(':arguments'))).toBe(true)
    expect(rejected).toHaveLength(5)
  })
})
