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
  // jsdom 没有排版：Markdown 编辑框（CodeMirror）量尺寸时调用的 Range.getClientRects、getBoundingClientRect 不存在，
  // 补上返回空矩形的版本（照 dsh-promptx 的测试 helpers）。
  const range = Range.prototype as Partial<Pick<Range, 'getClientRects' | 'getBoundingClientRect'>>
  range.getClientRects ??= () => Object.assign([], { item: () => null })
  range.getBoundingClientRect ??= () => new DOMRect()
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
    // V0.1.9 起没有上次的页面时打开「今天」（home）；原来的用例都从周视图开始，这里给它们一个上次停在周视图的偏好
    .handle('prefs.get', () => ok(prefs({ lastPage: { name: 'week' } })))
    .handle('talk.list', () => ok([]))
    .handle('talk.chat', () => ok({ started: false, back: false }))
    .handle('talk.index', () => ok({ objectIds: [], days: [] }))
    .handle('rules.info', () => ok({ dir: '/home/u/.dsh/daybook/rules', isDefault: true, problem: null, files: [] }))
    .handle('talk.day', ({ date }) => ok({ date, isToday: true, manual: [], late: [], stale: [], wrap: { ready: false, items: [], done: [] } }))
    .handle('sessions.current', () => ok(null))
    .handle('sessions.range', () => ok([]))
    .handle('sessions.pendingReconcile', () => ok(null))
    .handle('entries.inbox', () => ok([]))
    .handle('entries.inboxCount', () => ok(0))
    .handle('ui.context', () => ok({}))
    .handle('projects.list', () => ok([]))
    .handle('projects.listFolders', () => ok([]))
    .handle('tasks.list', () => ok([]))
    .handle('tasks.forProjectView', () => ok([]))
    .handle('blocks.range', () => ok({ blocks: [], dueTasks: [] }))
    .handle('focus.month', () => ok([]))
}

export interface MountedMain {
  bridge: FakeBridge
  controller: MainController
  view: RenderResult
}

/**
 * 换上一份空的内存本地存储并返回。坑：Node 25 自带的 globalThis.localStorage 在没给 --localstorage-file 时没有 setItem，
 * 还盖住了 jsdom 的那个，界面代码读写时只会走 catch。每次挂载都换新的，用例之间不互相影响（待办栏开合、说明气泡的标记）。
 */
export function resetLocalStorage(): Storage {
  const items = new Map<string, string>()
  const storage: Storage = {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value)
    },
    removeItem: (key) => {
      items.delete(key)
    },
    clear: () => {
      items.clear()
    },
    key: index => [...items.keys()][index] ?? null,
    get length() {
      return items.size
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  return storage
}

/** 和 controller.ts 的 TODO_OPEN_KEY 一致。 */
export const TODO_OPEN_KEY = 'daybook.todoOpen'

const controllers: Array<{ dispose: () => void }> = []

/** afterEach 里调用：释放测试里建的总控（计时器、事件订阅）。 */
export function disposeControllers(): void {
  for (const controller of controllers.splice(0)) controller.dispose()
}

/**
 * extra：测试要换掉的其他选项（例如主窗口是否可见）。todoOpen 是本机存储里记的待办栏开合（V0.1.3 起默认显示、跨重启记住）：
 * 本地存储会在同一个文件的用例之间留下来，所以每次挂载前都先定好；不给时按「收起」，和 V0.1.3 之前的用例写法一致，
 * 测默认值的用例传 null（没记过），测「重启后沿用」的用例传 'keep'（沿用上一次挂载留下的存储）。
 */
export async function mountMain(
  bridge: FakeBridge,
  page?: Parameters<MainController['navigate']>[0],
  extra: Pick<MainOptions, 'visible' | 'now' | 'tz'> & { todoOpen?: '0' | '1' | null | 'keep' } = {},
): Promise<MountedMain> {
  const { todoOpen = '0', ...options } = extra
  if (todoOpen !== 'keep') {
    const storage = resetLocalStorage()
    if (todoOpen !== null) storage.setItem(TODO_OPEN_KEY, todoOpen)
  }
  const controller = new MainController(createApi(bridge), {
    locale: 'zh', tz: TZ, now: () => NOW, systemDark: () => false, systemLocale: () => 'zh', ...options,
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
