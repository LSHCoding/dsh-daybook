// 预加载脚本（design-spec 8.2，审查加固 5）：主窗口是完整的方法表，快速记录小窗只有 CAPTURE_METHODS；事件只收白名单；
// 窗口身份来自主进程给的 --daybook-view；小窗报告输入框拿到焦点。用假的 electron 模块加载真实的预加载脚本。
// 做法改编自 dsh-promptx 的 tests/app/main/preload.spec.ts（同一维护者，MIT）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../../../src/app/main/channels.ts'
import { CAPTURE_METHODS, type DaybookBridge } from '../../../src/shared/app-api.ts'
import { trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

type ElectronListener = (event: unknown, ...args: unknown[]) => void

const electron = vi.hoisted(() => {
  const state = {
    exposed: new Map<string, unknown>(),
    listeners: new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>(),
    invoke: (_channel: string, ..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined),
    sent: [] as unknown[][],
  }
  return {
    state,
    module: {
      contextBridge: {
        exposeInMainWorld: (key: string, api: unknown) => {
          state.exposed.set(key, api)
        },
      },
      ipcRenderer: {
        invoke: (channel: string, ...args: unknown[]) => state.invoke(channel, ...args),
        send: (channel: string, ...args: unknown[]) => {
          state.sent.push([channel, ...args])
        },
        on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
          const list = state.listeners.get(channel) ?? []
          list.push(listener)
          state.listeners.set(channel, list)
        },
      },
    },
  }
})

vi.mock('electron', () => electron.module)

const originalArgv = process.argv
type DomListener = (event: { target?: unknown }) => void
let domListeners: Map<string, DomListener[]>
let activeElement: unknown = null
const rootAttributes = new Map<string, string>()

async function loadPreload(view: 'main' | 'capture' | null): Promise<DaybookBridge> {
  vi.resetModules()
  electron.state.exposed.clear()
  electron.state.listeners.clear()
  electron.state.sent.length = 0
  process.argv = view === null ? [...originalArgv] : [...originalArgv, `--daybook-view=${view}`]
  domListeners = new Map()
  activeElement = null
  rootAttributes.clear()
  vi.stubGlobal('addEventListener', (type: string, listener: DomListener) => {
    const list = domListeners.get(type) ?? []
    list.push(listener)
    domListeners.set(type, list)
  })
  vi.stubGlobal('document', {
    get activeElement() {
      return activeElement
    },
    documentElement: { setAttribute: (name: string, value: string) => { rootAttributes.set(name, value) } },
  })
  await import('../../../src/app/preload/index.ts')
  const bridge = electron.state.exposed.get('daybook')
  if (bridge === undefined) throw new Error('preload did not expose window.daybook')
  return bridge as DaybookBridge
}

function pushEvent(name: unknown, payload: unknown): void {
  const listeners: ElectronListener[] = electron.state.listeners.get(IPC.event) ?? []
  for (const listener of listeners) listener({ sender: 'ipc event object' }, name, payload)
}

function dom(type: string, event: { target?: unknown }): void {
  for (const listener of domListeners.get(type) ?? []) listener(event)
}

beforeEach(() => {
  electron.state.invoke = (channel, ...args) => Promise.resolve({ ok: true, value: { channel, args } })
})

afterEach(() => {
  process.argv = originalArgv
  vi.unstubAllGlobals()
})

describe('预加载脚本', () => {
  it('只暴露 window.daybook：call、on、window 操作、view、platform，没有 Electron 自己的对象', async () => {
    const bridge = await loadPreload('main')
    expect([...electron.state.exposed.keys()]).toEqual(['daybook'])
    expect(Object.keys(bridge).sort()).toEqual(['call', 'on', 'platform', 'view', 'window'])
    expect(Object.keys(bridge.window).sort()).toEqual(['hideCapture', 'openMain', 'resizeCapture'])
    expect(bridge.view).toBe('main')
    expect(bridge.platform).toBe(process.platform)
  })

  it('主窗口转发完整的方法表', async () => {
    const bridge = await loadPreload('main')
    await expect(bridge.call('projects.list', {})).resolves.toEqual({ ok: true, value: { channel: IPC.call, args: ['projects.list', {}] } })
    await expect(bridge.call('capture.state', {})).resolves.toMatchObject({ ok: true })
  })

  it('快速记录小窗只转发 CAPTURE_METHODS', async () => {
    const bridge = await loadPreload('capture')
    expect(bridge.view).toBe('capture')
    for (const method of CAPTURE_METHODS) await expect(bridge.call(method, {})).resolves.toMatchObject({ ok: true })
    await expect(bridge.call('projects.create', { name: 'x' })).resolves.toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } })
    await expect(bridge.call('data.clear', { confirmWord: 'x', resetPrefs: true, deleteRuntime: true })).resolves.toMatchObject({ ok: false })
  })

  it('没有 --daybook-view 时按权限最小的小窗处理', async () => {
    const bridge = await loadPreload(null)
    expect(bridge.view).toBe('capture')
    await expect(bridge.call('projects.create', { name: 'x' })).resolves.toMatchObject({ ok: false })
  })

  it('主进程拒绝来源或窗口正在关闭：返回失败结果，不把异常抛给页面', async () => {
    const bridge = await loadPreload('main')
    electron.state.invoke = () => Promise.reject(new Error('untrusted sender'))
    await expect(bridge.call('projects.create', { name: 'x' })).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'ipc' } })
  })

  it('事件只收白名单里的；一个订阅者出错不影响别的；可以退订', async () => {
    const bridge = await loadPreload('main')
    const seen: unknown[] = []
    bridge.on('data.changed', () => {
      throw new Error('listener bug')
    })
    const off = bridge.on('data.changed', payload => seen.push(payload))
    bridge.on('nope' as never, () => seen.push('nope'))
    pushEvent('data.changed', { kinds: ['tasks'] })
    pushEvent('nope', {})
    pushEvent('__proto__', {})
    off()
    pushEvent('data.changed', { kinds: ['entries'] })
    expect(seen).toEqual([{ kinds: ['tasks'] }])
  })

  it('窗口操作发到对应的通道', async () => {
    const bridge = await loadPreload('capture')
    bridge.window.hideCapture()
    bridge.window.resizeCapture(298)
    bridge.window.resizeCapture(Number.NaN)
    bridge.window.openMain({ name: 'inbox' })
    bridge.window.openMain()
    expect(electron.state.sent).toEqual([
      [IPC.hideCapture],
      [IPC.resizeCapture, 298],
      [IPC.openMain, { name: 'inbox' }],
      [IPC.openMain, null],
    ])
  })

  it('小窗的输入框拿到焦点时报告主进程（冒烟模式量呼出耗时）；主窗口不报', async () => {
    await loadPreload('capture')
    dom('focusin', { target: { tagName: 'BUTTON' } })
    dom('focusin', { target: { tagName: 'TEXTAREA' } })
    activeElement = { tagName: 'TEXTAREA' }
    dom('focus', {})
    // CodeMirror 的输入区：contenteditable 的 div.cm-content，或它里面的元素。
    dom('focusin', { target: { tagName: 'DIV', isContentEditable: true, closest: () => ({}) } })
    dom('focusin', { target: { tagName: 'SPAN', closest: (selector: string) => (selector === '.cm-content' ? {} : null) } })
    dom('focusin', { target: { tagName: 'DIV', closest: () => null } })
    activeElement = { tagName: 'DIV', isContentEditable: true }
    dom('focus', {})
    expect(electron.state.sent).toEqual(Array.from({ length: 5 }, () => [IPC.captureFocused]))
    await loadPreload('main')
    expect(domListeners.has('focusin')).toBe(false)
    expect(domListeners.has('focus')).toBe(false)
  })

  it('页面加载完成时把平台写到 html[data-platform]，样式按它留出红绿灯和系统按钮的位置', async () => {
    await loadPreload('main')
    dom('DOMContentLoaded', {})
    expect(rootAttributes.get('data-platform')).toBe(process.platform)
  })
})
