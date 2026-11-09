// Client 测试共用的数据和工具：一份合法的 PanelStatus、按字典替换占位符的翻译函数、可手动推送的状态 store，
// 以及把未处理的 Promise 拒绝和异常记成测试失败的钩子。改编自 dsh-promptx 的 tests/client/fixtures.ts。

import { afterEach, beforeEach, expect } from 'vitest'
import type { FetchLike, StatusSnapshot, StatusStore } from '../../src/client/api.ts'
import { en, zh, type DaybookLocaleKey, type DaybookTranslate } from '../../src/client/locale.ts'
import type { CompanionView, PanelStatus } from '../../src/shared/panel.ts'
import type { AppState } from '../../src/shared/protocol.ts'

export function makeAppState(overrides: Partial<AppState> = {}): AppState {
  return {
    shortcuts: [
      { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
      { command: 'main', accelerator: 'Control+Alt+M', registered: true },
    ],
    hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }],
    busy: false,
    updateAvailable: false,
    ...overrides,
  }
}

export function makeCompanion(overrides: Partial<CompanionView> = {}): CompanionView {
  return {
    state: 'connected',
    appVersion: '0.1.0',
    appBuild: '1a2b3c4d5e6f',
    outdated: null,
    appState: makeAppState(),
    pid: 4242,
    ...overrides,
  }
}

export function makeStatus(overrides: Partial<PanelStatus> = {}): PanelStatus {
  return {
    seq: 1,
    profile: 'daybook-dev',
    config: { materialBudget: 24_000, runtimeSource: 'auto' },
    runtime: { state: 'ready', version: '44.10.2', dir: '/Users/me/.dsh/daybook/runtime' },
    companion: makeCompanion(),
    navigate: null,
    platform: 'darwin',
    dataDir: '/Users/me/.dsh/daybook',
    launcherPath: '/Users/me/.dsh/daybook/Daybook.app',
    permissionWarning: false,
    model: { available: true, name: 'DeepSeek V4' },
    ...overrides,
  }
}

/** 和 dsh 的 `t` 一样按 `{name}` 替换占位符；缺参数时保留原样，测试里一眼能看出漏传了什么。 */
export function createTranslator(dict: Record<DaybookLocaleKey, string>): DaybookTranslate {
  return (key, params) => dict[key].replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params?.[name]
    return typeof value === 'string' || typeof value === 'number' ? String(value) : match
  })
}

export const tZh = createTranslator(zh)
export const tEn = createTranslator(en)

export interface FakeStore extends StatusStore {
  set: (next: StatusSnapshot) => void
}

export function createFakeStore(initial: StatusSnapshot): FakeStore {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next) => {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** 可以从外面决定结果的 Promise。 */
export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** 被中止时以 AbortError 拒绝（和浏览器的 fetch 一样）；没有中止信号就永远挂着。 */
function untilAborted<T>(signal: AbortSignal | null | undefined): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    if (signal === null || signal === undefined) return
    if (signal.aborted) {
      reject(abortError())
      return
    }
    signal.addEventListener('abort', () => {
      reject(abortError())
    }, { once: true })
  })
}

/**
 * 卡住的连接（代理、电脑睡眠后唤醒）：respond 返回 null 的请求一直不回复，直到被中止。
 * respond 返回 'headers-only' 时回复头立刻到达、回复体卡在半路，同样只有中止才会结束。
 */
export function stallingFetch(respond: (input: string, init: RequestInit) => Response | 'headers-only' | null = () => null): {
  fetch: FetchLike
  calls: Array<{ input: string; init: RequestInit }>
} {
  const calls: Array<{ input: string; init: RequestInit }> = []
  const fetch: FetchLike = (input, init) => {
    calls.push({ input, init })
    const response = respond(input, init)
    if (response === null) return untilAborted<Response>(init.signal)
    if (response !== 'headers-only') return Promise.resolve(response)
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('{"ok":'))
        untilAborted<never>(init.signal).catch((error: unknown) => {
          controller.error(error)
        })
      },
    })
    return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
  }
  return { fetch, calls }
}

/** 每个测试期间出现的未处理拒绝和异常都记下来，测试结束时断言为空（AGENTS.md：不能有悬空的 Promise）。 */
export function installRejectionTraps(): void {
  const unexpected: unknown[] = []
  const trap = (error: unknown): void => {
    unexpected.push(error)
  }
  beforeEach(() => {
    unexpected.length = 0
    process.on('unhandledRejection', trap)
    process.on('uncaughtException', trap)
  })
  afterEach(() => {
    process.off('unhandledRejection', trap)
    process.off('uncaughtException', trap)
    expect(unexpected).toEqual([])
  })
}

/** 让页面的可见性变成指定值；返回恢复函数。jsdom 的 visibilityState 是只读的，用 defineProperty 盖一层。 */
export function setVisibility(state: DocumentVisibilityState): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  return () => {
    Reflect.deleteProperty(document, 'visibilityState')
  }
}
