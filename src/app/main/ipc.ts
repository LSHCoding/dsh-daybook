// 主进程的 IPC 通道（design-spec 8.2、13「渲染进程越权」）。改编自 dsh-promptx 的 src/app/main/ipc.ts（同一维护者，MIT）。
// - 每个通道先核对 event.sender 是自己的两个窗口之一（主窗口或快速记录小窗），其他来源一律拒绝；
// - call 交给 dispatcher.ts：方法在该窗口的白名单里、参数是普通对象；
// - 来源核对通过的 call 同时是「这个窗口的界面已经就绪」的信号（rendererCalled）：界面挂载后先订阅事件、再调用方法，
//   所以它能收事件了；did-finish-load 只说明页面加载完，界面脚本启动时出错照样会触发（冒烟报告的 rendererReady 不能用它）；
// - 小窗自己的窗口操作（隐藏、调整高度、报告输入框拿到焦点）只接受小窗发来的；打开主窗口两个窗口都可以发。
//   这些 send 不算就绪：小窗的高度请求在界面订阅事件之前就会发出，焦点报告来自预加载脚本自己。

import type { IpcResult } from '../../shared/app-api.ts'
import type { UiPage } from '../../shared/types.ts'
import { IPC, type WindowKind } from './channels.ts'
import type { Dispatcher } from './dispatcher.ts'
import { parseUiPage } from './prefs.ts'

export interface IpcEventLike {
  sender: unknown
}

/** ipcMain 的子集。 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void
  on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void
}

export type IpcRejection = 'sender' | 'arguments'

export interface IpcWiring {
  /** 消息来自哪个窗口；不是自己的窗口时为 null。 */
  classify: (sender: unknown) => WindowKind | null
  dispatcher: Pick<Dispatcher, 'dispatch'>
  /** 某个窗口的界面经桥调用了方法（来源已核对，在分发之前调用）。 */
  rendererCalled: (source: WindowKind) => void
  hideCapture: () => void
  resizeCapture: (height: number) => void
  openMain: (page: UiPage | null, source: WindowKind) => void
  captureFocused: () => void
  /** 被拒绝时调用（只传通道名和原因），用于记日志。 */
  onRejected: (channel: string, why: IpcRejection) => void
}

/** 来源不对时 invoke 以失败结束（预加载脚本把它换成 { ok: false }）。 */
export class UntrustedSenderError extends Error {
  constructor(channel: string) {
    super(`untrusted sender on ${channel}`)
    this.name = 'UntrustedSenderError'
  }
}

export function registerIpc(ipc: IpcMainLike, wiring: IpcWiring): void {
  ipc.handle(IPC.call, (event, method, params): Promise<IpcResult<unknown>> => {
    const source = wiring.classify(event.sender)
    if (source === null) {
      wiring.onRejected(IPC.call, 'sender')
      throw new UntrustedSenderError(IPC.call)
    }
    wiring.rendererCalled(source)
    return wiring.dispatcher.dispatch(method, params, source)
  })

  /** send 类：来源不对、参数不对都直接忽略。 */
  const listen = (channel: string, allowed: readonly WindowKind[], run: (args: unknown[], source: WindowKind) => boolean): void => {
    ipc.on(channel, (event, ...args) => {
      const source = wiring.classify(event.sender)
      if (source === null || !allowed.includes(source)) {
        wiring.onRejected(channel, 'sender')
        return
      }
      if (!run(args, source)) wiring.onRejected(channel, 'arguments')
    })
  }

  listen(IPC.hideCapture, ['capture'], () => {
    wiring.hideCapture()
    return true
  })

  listen(IPC.resizeCapture, ['capture'], ([height]) => {
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return false
    wiring.resizeCapture(height)
    return true
  })

  listen(IPC.openMain, ['main', 'capture'], ([page], source) => {
    if (page === undefined || page === null) {
      wiring.openMain(null, source)
      return true
    }
    const parsed = parseUiPage(page)
    if (parsed === null) return false
    wiring.openMain(parsed, source)
    return true
  })

  listen(IPC.captureFocused, ['capture'], () => {
    wiring.captureFocused()
    return true
  })
}
