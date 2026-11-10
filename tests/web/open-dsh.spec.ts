// dsh.open（design-spec 4.1 第 8 点、6、10.3 第 8 步；testing-plan 第 3 节 tests/web：导航请求的插件页、会话）。

import { describe, expect, it } from 'vitest'
import type { AppConnection } from '../../src/link.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import { createDshOpenHandler, DESKTOP_OPEN_URL, planOpenDsh, type OpenDshDeps } from '../../src/web/open-dsh.ts'
import { StatusStore } from '../../src/web/status-store.ts'
import { manualClock, statusPieces } from './fixtures.ts'

const URL_WITH_TOKEN = 'http://127.0.0.1:5173/?token=secret-token'

function setup(options: { desktop?: boolean; pageOnline?: boolean; webUrl?: () => string | null } = {}) {
  const time = manualClock(50_000_000)
  const store = new StatusStore(statusPieces(), { now: time.now })
  if (options.pageOnline === true) store.touchClient('page-1', true, 'en')
  let webUrlCalls = 0
  const deps: OpenDshDeps = {
    store,
    desktop: options.desktop ?? false,
    webUrl: () => {
      webUrlCalls += 1
      return (options.webUrl ?? (() => URL_WITH_TOKEN))()
    },
  }
  return { store, time, deps, webUrlCalls: () => webUrlCalls }
}

const connection = {} as AppConnection

describe('planOpenDsh', () => {
  it('桌面版：总是 dsh://open；插件页记下导航请求，有在线页面时 navigated 为真', () => {
    const offline = setup({ desktop: true })
    expect(planOpenDsh({ target: 'plugin-page' }, offline.deps)).toEqual({ open: DESKTOP_OPEN_URL, navigated: false })
    expect(offline.store.snapshot().navigate?.target).toEqual({ kind: 'plugin-page' })
    const online = setup({ desktop: true, pageOnline: true })
    expect(planOpenDsh({ target: 'session', sessionId: 'session-42' }, online.deps)).toEqual({ open: DESKTOP_OPEN_URL, navigated: true })
    expect(online.store.snapshot(undefined, 'page-1').navigate?.target).toEqual({ kind: 'session', sessionId: 'session-42' })
    expect(online.webUrlCalls()).toBe(0)
  })

  it('dsh web 有页面在线：不开新标签页，由页面切过去', () => {
    const { deps, store, webUrlCalls } = setup({ pageOnline: true })
    expect(planOpenDsh({ target: 'session', sessionId: 'session-42' }, deps)).toEqual({ open: null, navigated: true })
    // 导航请求只发给最近报告可见的页面。
    expect(store.snapshot(undefined, 'page-1').navigate?.target).toEqual({ kind: 'session', sessionId: 'session-42' })
    expect(store.snapshot(undefined, 'page-2').navigate).toBeNull()
    expect(webUrlCalls()).toBe(0)
  })

  it('dsh web 没有页面在线：给带口令的地址，页面加载后从长轮询拿到导航请求', () => {
    const { deps, store } = setup()
    expect(planOpenDsh({ target: 'plugin-page' }, deps)).toEqual({ open: URL_WITH_TOKEN, navigated: false })
    expect(store.snapshot().navigate?.target).toEqual({ kind: 'plugin-page' })
  })

  it('取地址出错或取不到时 open 为 null，不让请求失败', () => {
    const throwing = setup({
      webUrl: () => {
        throw new Error('webApp is reloading')
      },
    })
    expect(planOpenDsh({ target: 'plugin-page' }, throwing.deps)).toEqual({ open: null, navigated: false })
    const missing = setup({ webUrl: () => null })
    expect(planOpenDsh({ target: 'app' }, missing.deps)).toEqual({ open: null, navigated: false })
  })

  it('target 为 app 时不记导航请求', () => {
    const web = setup()
    expect(planOpenDsh({ target: 'app' }, web.deps)).toEqual({ open: URL_WITH_TOKEN, navigated: false })
    expect(web.store.snapshot().navigate).toBeNull()
    const desktop = setup({ desktop: true, pageOnline: true })
    expect(planOpenDsh({ target: 'app' }, desktop.deps)).toEqual({ open: DESKTOP_OPEN_URL, navigated: true })
    expect(desktop.store.snapshot().navigate).toBeNull()
  })
})

describe('createDshOpenHandler', () => {
  it('校验参数：会话目标必须带合法的会话 ID，目标只认三种；多出的字段忽略', async () => {
    const { deps } = setup()
    const handler = createDshOpenHandler(deps)
    const bad = [
      { target: 'session' },
      { target: 'session', sessionId: '' },
      { target: 'session', sessionId: '../etc/passwd' },
      { target: 'session', sessionId: 'a b' },
      { target: 'window' },
      null,
      'app',
    ]
    for (const params of bad) {
      const error: unknown = await handler(params as never, connection).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(DaybookError)
      expect((error as DaybookError).code).toBe('daybook/invalid-params')
    }
    await expect(handler({ target: 'plugin-page', extra: 1 } as never, connection)).resolves.toEqual({ open: URL_WITH_TOKEN, navigated: false })
    await expect(handler({ target: 'session', sessionId: 'session-1.a:b_c' }, connection)).resolves.toEqual({ open: URL_WITH_TOKEN, navigated: false })
  })
})
