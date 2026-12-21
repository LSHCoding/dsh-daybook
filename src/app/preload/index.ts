// 预加载脚本（构建为 lib/app/preload.cjs）：用 contextBridge 把 window.daybook（shared/app-api.ts 的 DaybookBridge）交给渲染进程。
// 改编自 dsh-promptx 的 src/app/preload/index.ts（同一维护者，MIT）。
//
// - 运行时只 require 'electron'：Electron 沙箱里的预加载脚本只能 require 它（scripts/build-app.mjs 在构建时检查）。
//   这里 import 的 shared/app-api.ts、main/channels.ts 只有常量和纯函数，构建时内联进来。
// - 只暴露白名单（design-spec 8.2，审查加固 5）：主窗口是完整的方法表，快速记录小窗只有 CAPTURE_METHODS；on() 只接收 AppEvents 里的事件。
//   是哪个窗口由主进程经 webPreferences.additionalArguments（--daybook-view=）告诉这里，页面改不了；读不到时按权限最小的小窗处理。
//   主进程那边还会核对来源窗口和参数，这里只是第一道。
// - 不把 ipcRenderer 或 Electron 的事件对象交给页面：页面拿到 event.sender 就能给任意通道发消息。
// - 小窗里另挂一个 DOM 的 focusin 监听：输入框拿到焦点时告诉主进程（冒烟模式量「显示请求 → 输入框获得焦点」的耗时，
//   testing-plan 第 6 节）。放在这里而不是界面里，任何版本的界面都量得到。

import { contextBridge, ipcRenderer } from 'electron'
import {
  isAppEvent, isAppMethod, isCaptureMethod,
  type AppEvent, type AppEvents, type AppMethod, type AppParams, type AppResult, type DaybookBridge, type IpcResult,
} from '../../shared/app-api.ts'
import type { UiPage } from '../../shared/types.ts'
import { IPC, VIEW_ARG_PREFIX } from '../main/channels.ts'

type Listener = (payload: unknown) => void

/** 预加载脚本用到的一点 DOM（tsconfig.app.json 不带 DOM 类型）。 */
interface DomGlobals {
  addEventListener?: (type: string, listener: (event: { target?: unknown }) => void, capture?: boolean) => void
  document?: { activeElement?: unknown; documentElement?: { setAttribute: (name: string, value: string) => void } }
  location?: { search?: string }
}

const dom = globalThis as unknown as DomGlobals

function readView(): 'main' | 'capture' {
  const arg = process.argv.find(item => item.startsWith(VIEW_ARG_PREFIX))
  if (arg !== undefined) return arg === `${VIEW_ARG_PREFIX}main` ? 'main' : 'capture'
  // 主进程总会传 --daybook-view；万一读不到（例如以后的 Electron 不再给沙箱预加载 argv），退到页面地址的 view 参数，
  // 再不行就按小窗处理（权限最小）。
  const search = dom.location?.search ?? ''
  return /(?:^\?|&)view=main(?:&|$)/.test(search) ? 'main' : 'capture'
}

const view = readView()
const listeners = new Map<string, Set<Listener>>()

function allowed(method: unknown): method is AppMethod {
  return view === 'main' ? isAppMethod(method) : isCaptureMethod(method)
}

ipcRenderer.on(IPC.event, (_event, name: unknown, payload: unknown) => {
  if (!isAppEvent(name)) return
  const set = listeners.get(name)
  if (set === undefined) return
  for (const listener of [...set]) {
    try {
      listener(payload)
    } catch {
      // 一个订阅者出错不影响其他订阅者；错误本身由页面自己的错误处理负责。
    }
  }
})

async function call<M extends AppMethod>(method: M, params: AppParams<M>): Promise<IpcResult<AppResult<M>>> {
  if (!allowed(method)) return { ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } }
  try {
    const result: unknown = await ipcRenderer.invoke(IPC.call, method, params)
    return result as IpcResult<AppResult<M>>
  } catch {
    // 主进程拒绝了来源、窗口正在关闭：不把异常抛给页面。
    return { ok: false, error: { code: 'daybook/internal', detail: 'ipc' } }
  }
}

function on<E extends AppEvent>(event: E, listener: (payload: AppEvents[E]) => void): () => void {
  if (!isAppEvent(event)) return () => {}
  let set = listeners.get(event)
  if (set === undefined) {
    set = new Set()
    listeners.set(event, set)
  }
  const subscribers = set
  const wrapped: Listener = (payload) => {
    listener(payload as AppEvents[E])
  }
  subscribers.add(wrapped)
  return () => {
    subscribers.delete(wrapped)
  }
}

const bridge: DaybookBridge = {
  call,
  on,
  window: {
    hideCapture() {
      ipcRenderer.send(IPC.hideCapture)
    },
    resizeCapture(height: number) {
      if (typeof height === 'number' && Number.isFinite(height)) ipcRenderer.send(IPC.resizeCapture, height)
    },
    openMain(page?: UiPage) {
      ipcRenderer.send(IPC.openMain, page ?? null)
    },
  },
  view,
  platform: process.platform,
}

contextBridge.exposeInMainWorld('daybook', bridge)

// 样式按 html[data-platform] 取红绿灯 / 系统按钮的留白：在界面第一次绘制前就写好，不等渲染进程拿到状态后再写（spec 3.2）。
dom.addEventListener?.('DOMContentLoaded', () => {
  dom.document?.documentElement?.setAttribute('data-platform', process.platform)
})

/**
 * 小窗的输入区现在是 CodeMirror（contenteditable 的 div.cm-content），不再是 textarea：
 * 只认 TEXTAREA 的话焦点信号永远不发，冒烟的 captureShowMs 恒为 null。
 */
function isInputArea(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false
  const element = node as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown }
  if (element.tagName === 'TEXTAREA' || element.isContentEditable === true) return true
  return typeof element.closest === 'function' && (element.closest as (selector: string) => unknown).call(node, '.cm-content') !== null
}

if (view === 'capture' && dom.addEventListener !== undefined) {
  const report = (): void => {
    ipcRenderer.send(IPC.captureFocused)
  }
  dom.addEventListener('focusin', (event) => {
    if (isInputArea(event.target)) report()
  }, true)
  // 输入框原本就是焦点所在（上次隐藏前就在它上面）时，再次显示不会触发 focusin，只有窗口的 focus。
  dom.addEventListener('focus', () => {
    if (isInputArea(dom.document?.activeElement)) report()
  })
}
