// 界面测试用的假预加载桥和数据样例。假桥记录每个请求，按方法名交给测试里写的处理函数；
// 没有处理函数的请求返回 daybook/not-found，方便发现漏写的处理（各页面对读不到的数据都有空状态）。
// 数据样例在 fixtures.ts，这里一并转出，测试只需从一处导入。

import { vi } from 'vitest'
import { act, render, type RenderResult } from '@testing-library/react'
import type { AppEvent, AppEvents, AppMethod, AppParams, AppResult, DaybookBridge, IpcResult } from '../../../src/shared/app-api.ts'
import { createApi } from '../../../src/app/renderer/api.ts'
import { MainController, type MainOptions } from '../../../src/app/renderer/main/controller.ts'
import { MainApp } from '../../../src/app/renderer/main/MainApp.tsx'
import { CaptureController } from '../../../src/app/renderer/capture/controller.ts'
import { CaptureApp } from '../../../src/app/renderer/capture/CaptureApp.tsx'
import { NOW, prefs, status, TZ } from './fixtures.ts'

export * from './fixtures.ts'

type Handler<M extends AppMethod> = (params: AppParams<M>) => IpcResult<AppResult<M>> | Promise<IpcResult<AppResult<M>>>
type HandlerTable = { [M in AppMethod]?: Handler<M> }

export interface Call {
  method: AppMethod
  params: unknown
}

export function ok<T>(value: T): IpcResult<T> {
  return { ok: true, value }
}

export function fail(code: string, detail?: string): IpcResult<never> {
  return { ok: false, error: detail === undefined ? { code } : { code, detail } }
}

export class FakeBridge implements DaybookBridge {
  readonly view: 'main' | 'capture'
  readonly platform: string
  readonly calls: Call[] = []
  readonly handlers: HandlerTable = {}
  readonly listeners = new Map<AppEvent, Set<(payload: never) => void>>()
  readonly window = {
    hideCapture: vi.fn<() => void>(),
    resizeCapture: vi.fn<(height: number) => void>(),
    openMain: vi.fn<(page?: unknown) => void>(),
  }

  constructor(view: 'main' | 'capture' = 'main', platform = 'darwin') {
    this.view = view
    this.platform = platform
  }

  handle<M extends AppMethod>(method: M, handler: Handler<M>): this {
    ;(this.handlers as Record<string, unknown>)[method] = handler
    return this
  }

  call<M extends AppMethod>(method: M, params: AppParams<M>): Promise<IpcResult<AppResult<M>>> {
    this.calls.push({ method, params })
    const handler: Handler<M> | undefined = this.handlers[method]
    if (handler === undefined) return Promise.resolve(fail('daybook/not-found', `no handler for ${method}`))
    return Promise.resolve(handler(params))
  }

  callsTo<M extends AppMethod>(method: M): Array<AppParams<M>> {
    return this.calls.filter(item => item.method === method).map(item => item.params as AppParams<M>)
  }

  on<E extends AppEvent>(event: E, listener: (payload: AppEvents[E]) => void): () => void {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    const stored = listener as (payload: never) => void
    set.add(stored)
    return () => {
      set.delete(stored)
    }
  }

  emit<E extends AppEvent>(event: E, payload: AppEvents[E]): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (value: AppEvents[E]) => void)(payload)
  }
}

/** 等所有已经排队的 Promise 回调跑完（不推进假计时器）。 */
export async function settle(rounds = 30): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await Promise.resolve()
  })
}

/**
 * 不经 act 触发一次输入，输入处理完马上调用 afterInput（紧跟着到的回包），再等真实的事件循环跑完。
 * fireEvent 包着 act，事件返回前 effect 全部跑完，测不出「第一次输入之后、effect 跑之前」的窗口。
 */
export async function inputOutsideAct(field: HTMLInputElement | HTMLTextAreaElement, value: string, afterInput: () => void): Promise<void> {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = false
  try {
    // React 改写了元素自己的 value：用原型上的 setter 才算一次真实输入。
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
    afterInput()
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
  } finally {
    // 恢复进入时的值，不固定写成 true：这些 spec 里它原本是 undefined，写成 true 之后同一文件后面的用例都报「not wrapped in act」，真正的 act 问题会被盖住。
    if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT
    else env.IS_REACT_ACT_ENVIRONMENT = previous
  }
  await settle()
}

/** jsdom 没有 scrollIntoView 和 matchMedia：补上空实现，界面代码里本来就有判断，这里只是避免日志噪音。 */
export function installDomStubs(): void {
  const proto = Element.prototype as Partial<Pick<Element, 'scrollIntoView'>>
  proto.scrollIntoView ??= () => {}
}

/**
 * 让没人处理的 Promise 拒绝和异常直接让测试失败。返回的函数在 afterEach 里调用：先解除监听，再把收集到的问题抛出来。
 */
export function trapUnhandled(): () => void {
  const errors: unknown[] = []
  const onError = (error: unknown) => {
    errors.push(error)
  }
  process.on('unhandledRejection', onError)
  process.on('uncaughtException', onError)
  return () => {
    process.off('unhandledRejection', onError)
    process.off('uncaughtException', onError)
    if (errors.length > 0) throw new Error(`unhandled: ${errors.map(String).join('; ')}`)
  }
}

/** 主窗口启动时会读的方法都给一个默认回答。 */
export function mainBridge(): FakeBridge {
  return new FakeBridge('main')
    .handle('app.status', () => ok(status()))
    .handle('prefs.get', () => ok(prefs()))
    .handle('sessions.current', () => ok(null))
    .handle('sessions.range', () => ok([]))
    .handle('sessions.pendingReconcile', () => ok(null))
    .handle('entries.inbox', () => ok([]))
    .handle('ui.context', () => ok({}))
    .handle('projects.list', () => ok([]))
    .handle('projects.listFolders', () => ok([]))
    .handle('tasks.list', () => ok([]))
    .handle('tasks.forProjectView', () => ok([]))
    .handle('blocks.range', () => ok({ blocks: [], dueTasks: [] }))
}

export interface MountedMain {
  bridge: FakeBridge
  controller: MainController
  view: RenderResult
}

const controllers: Array<{ dispose: () => void }> = []

/** afterEach 里调用：释放测试里建的总控（计时器、事件订阅）。 */
export function disposeControllers(): void {
  for (const controller of controllers.splice(0)) controller.dispose()
}

/** extra：测试要换掉的其他选项（例如主窗口是否可见）。 */
export async function mountMain(
  bridge: FakeBridge,
  page?: Parameters<MainController['navigate']>[0],
  extra: Pick<MainOptions, 'visible' | 'now' | 'tz'> = {},
): Promise<MountedMain> {
  const controller = new MainController(createApi(bridge), {
    locale: 'zh', tz: TZ, now: () => NOW, systemDark: () => false, systemLocale: () => 'zh', ...extra,
  })
  controllers.push(controller)
  const view = render(<MainApp controller={controller} />)
  await act(async () => {
    await controller.start()
  })
  if (page !== undefined) {
    act(() => {
      controller.navigate(page)
    })
  }
  await settle()
  return { bridge, controller, view }
}

export interface MountedCapture {
  bridge: FakeBridge
  controller: CaptureController
  view: RenderResult
}

export async function mountCapture(bridge: FakeBridge): Promise<MountedCapture> {
  const controller = new CaptureController(createApi(bridge), { locale: 'zh', systemDark: () => false, systemLocale: () => 'zh' })
  controllers.push(controller)
  const view = render(<CaptureApp controller={controller} />)
  await act(async () => {
    await controller.start()
  })
  await settle()
  return { bridge, controller, view }
}
