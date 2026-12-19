// 配置页长轮询的状态仓库（design-spec 4.4、4.5；testing-plan 第 3 节 tests/web：长轮询、导航请求）。
// 用例改编自 dsh-promptx 的 tests/web/status-store.spec.ts。

import { describe, expect, it, vi } from 'vitest'
import { STATUS_POLL_TIMEOUT_MS, type PanelStatus } from '../../src/shared/panel.ts'
import { PAGE_ONLINE_WITHIN_MS, StatusStore } from '../../src/web/status-store.ts'
import { manualClock as clock, statusPieces as pieces, trapUnexpectedErrors } from './fixtures.ts'

trapUnexpectedErrors({ fakeTimers: true })

/** 页面的规则（src/client/api.ts 的 createNavigationHandler）：序号比处理过的大、且请求不超过 60 秒才切页。 */
function shouldNavigate(status: PanelStatus, handled: number): boolean {
  return status.navigate !== null && status.navigate.seq > handled && status.navigate.ageMs < 60_000
}

describe('StatusStore：快照与 patch', () => {
  it('序号从当前的毫秒时间开始，没有导航请求，其余字段原样给出', () => {
    const time = clock(1_731_000_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    const status = store.snapshot()
    expect(status.seq).toBe(1_731_000_000_000)
    expect(status.navigate).toBeNull()
    expect(status).toMatchObject(pieces())
  })

  it('值真的变了才加序号', () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const seq = store.seq
    expect(store.patch({ runtime: { state: 'missing', version: '44.10.2', dir: '/home/me/.dsh/daybook/runtime' } })).toBe(false)
    expect(store.patch({})).toBe(false)
    expect(store.patch({ launcherPath: null })).toBe(false)
    expect(store.seq).toBe(seq)
    expect(store.patch({ runtime: { state: 'downloading', version: '44.10.2', dir: '/x', received: 1, total: 10 } })).toBe(true)
    expect(store.seq).toBe(seq + 1)
    expect(store.snapshot().runtime).toMatchObject({ state: 'downloading', received: 1 })
    expect(store.patch({ companion: { state: 'connected', outdated: null, appState: null }, platform: 'darwin' })).toBe(true)
    expect(store.seq).toBe(seq + 2)
  })

  it('快照和内部状态、patch 进来的对象互不影响', () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const config = { materialBudget: 30_000, runtimeSource: 'mirror' as const }
    store.patch({ config })
    config.materialBudget = 1
    const snapshot = store.snapshot()
    snapshot.config.runtimeSource = 'official'
    expect(store.snapshot().config).toEqual({ materialBudget: 30_000, runtimeSource: 'mirror' })
  })
})

describe('StatusStore：长轮询', () => {
  it('第一次轮询、序号不同（更小或更大）、请求已中止时立即返回', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    await expect(store.waitForChange(null)).resolves.toMatchObject({ seq: store.seq })
    await expect(store.waitForChange(0)).resolves.toMatchObject({ seq: store.seq })
    await expect(store.waitForChange(store.seq - 1)).resolves.toMatchObject({ seq: store.seq })
    // since 比当前序号还大：页面拿的是重启前那个 Host 实例的序号，不能让它白等。
    await expect(store.waitForChange(store.seq + 50)).resolves.toMatchObject({ seq: store.seq })
    await expect(store.waitForChange(store.seq, AbortSignal.abort())).resolves.toMatchObject({ seq: store.seq })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('等到有变化，带着新状态返回', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const since = store.seq
    let answered: PanelStatus | undefined
    const waiting = store.waitForChange(since).then((status) => {
      answered = status
    })
    await vi.advanceTimersByTimeAsync(STATUS_POLL_TIMEOUT_MS - 1)
    expect(answered).toBeUndefined()
    store.patch({ companion: { state: 'connected', outdated: null, appState: null } })
    await waiting
    expect(answered).toMatchObject({ seq: since + 1, companion: { state: 'connected' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('一次变化唤醒所有在等的轮询', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const since = store.seq
    const polls = [store.waitForChange(since), store.waitForChange(since, undefined, 25_000, 'page-a'), store.waitForChange(since)]
    store.patch({ permissionWarning: true })
    const results = await Promise.all(polls)
    expect(results.map(status => status.permissionWarning)).toEqual([true, true, true])
  })

  it('默认最多挂 STATUS_POLL_TIMEOUT_MS，超时后返回没变的状态，不留计时器', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const since = store.seq
    let answered: PanelStatus | undefined
    const waiting = store.waitForChange(since).then((status) => {
      answered = status
    })
    await vi.advanceTimersByTimeAsync(STATUS_POLL_TIMEOUT_MS - 1)
    expect(answered).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(answered?.seq).toBe(since)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('长轮询最长挂起时间留在 dsh 桌面版更新的 10 秒期限以内', () => {
    // 桌面版安装更新前要等所有进行中的请求结束，最多等 10 秒；挂得更久，开着插件时更新就会失败（见 STATUS_POLL_TIMEOUT_MS 的注释）。
    expect(STATUS_POLL_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
  })

  it('请求中止时立即返回，清掉计时器和监听', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
    const waiting = store.waitForChange(store.seq, controller.signal)
    expect(vi.getTimerCount()).toBe(1)
    controller.abort()
    await expect(waiting).resolves.toMatchObject({ seq: store.seq })
    expect(vi.getTimerCount()).toBe(0)
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(store.patch({ permissionWarning: true })).toBe(true)
  })

  it('close 放开所有在等的轮询，之后也不再等', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const waiting = store.waitForChange(store.seq)
    store.close()
    await expect(waiting).resolves.toMatchObject({ seq: store.seq })
    await expect(store.waitForChange(store.seq)).resolves.toMatchObject({ seq: store.seq })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('StatusStore：导航请求（4.5）', () => {
  it('ageMs 在读的时候按 Host 的时钟算：新打开的页面 60 秒内才切', () => {
    const time = clock(5_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    const before = store.seq
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect(store.seq).toBe(before + 1)
    const at59 = store.snapshot(time.now() + 59_000)
    expect(at59.navigate).toEqual({ seq, ageMs: 59_000, target: { kind: 'plugin-page' } })
    expect(shouldNavigate(at59, 0)).toBe(true)
    const at61 = store.snapshot(time.now() + 61_000)
    expect(at61.navigate?.ageMs).toBe(61_000)
    expect(shouldNavigate(at61, 0)).toBe(false)
  })

  it('带上会话目标；同一个请求不切两次，新请求的序号更大', () => {
    const time = clock(5_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.requestNavigate({ kind: 'session', sessionId: 'session-1' })
    let handled = 0
    const first = store.snapshot()
    expect(first.navigate?.target).toEqual({ kind: 'session', sessionId: 'session-1' })
    expect(shouldNavigate(first, handled)).toBe(true)
    handled = first.navigate?.seq ?? 0
    time.advance(1_000)
    store.patch({ permissionWarning: true })
    expect(shouldNavigate(store.snapshot(), handled)).toBe(false)
    time.advance(1_000)
    store.requestNavigate({ kind: 'plugin-page' })
    const second = store.snapshot()
    expect(second.navigate?.seq).toBeGreaterThan(handled)
    expect(second.navigate?.target).toEqual({ kind: 'plugin-page' })
    expect(shouldNavigate(second, handled)).toBe(true)
  })

  it('同一毫秒里的请求序号仍递增，且以时钟为下限（跨过 Host 重启也比页面记着的大）', () => {
    const time = clock(7_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    const a = store.requestNavigate({ kind: 'plugin-page' })
    const b = store.requestNavigate({ kind: 'plugin-page' })
    expect(a).toBe(7_000_000)
    expect(b).toBe(7_000_001)
    time.advance(5_000)
    const restarted = new StatusStore(pieces(), { now: time.now })
    expect(restarted.requestNavigate({ kind: 'plugin-page' })).toBeGreaterThan(b)
    expect(restarted.seq).toBeGreaterThan(store.seq)
  })

  it('唤醒在等的轮询', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const waiting = store.waitForChange(store.seq)
    const seq = store.requestNavigate({ kind: 'session', sessionId: 'session-2' })
    await expect(waiting).resolves.toMatchObject({ navigate: { seq, ageMs: 0, target: { kind: 'session', sessionId: 'session-2' } } })
  })

  it('只发给最近一次报告可见的在线页面，别的页面看到 null；不带 clientId 的轮询照常看到', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('older', true)
    time.advance(1_000)
    store.touchClient('newer', true)
    time.advance(1_000)
    store.touchClient('hidden', false)
    const polls = {
      older: store.waitForChange(store.seq, undefined, 25_000, 'older'),
      newer: store.waitForChange(store.seq, undefined, 25_000, 'newer'),
      hidden: store.waitForChange(store.seq, undefined, 25_000, 'hidden'),
      anonymous: store.waitForChange(store.seq),
    }
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect((await polls.newer).navigate).toEqual({ seq, ageMs: 0, target: { kind: 'plugin-page' } })
    expect((await polls.older).navigate).toBeNull()
    expect((await polls.hidden).navigate).toBeNull()
    expect((await polls.anonymous).navigate).toEqual({ seq, ageMs: 0, target: { kind: 'plugin-page' } })
  })

  it('没有可见的在线页面时所有页面都切', () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('hidden', false)
    store.touchClient('gone', true)
    // gone 早已不在线（超过在线窗口没有轮询或上报）。
    time.advance(PAGE_ONLINE_WITHIN_MS + 1)
    store.touchClient('hidden', false)
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect(store.snapshot(time.now(), 'hidden').navigate?.seq).toBe(seq)
    expect(store.snapshot(time.now(), 'gone').navigate?.seq).toBe(seq)
  })

  it('页面报告隐藏后不再算可见', () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('a', true)
    store.touchClient('b', true)
    time.advance(100)
    store.touchClient('b', false)
    store.requestNavigate({ kind: 'plugin-page' })
    expect(store.snapshot(time.now(), 'a').navigate).not.toBeNull()
    expect(store.snapshot(time.now(), 'b').navigate).toBeNull()
  })

  it('可见的页面关掉（轮询被中止）后不再是目标：新打开的页面从第一次轮询就拿到导航请求', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('old-page', true)
    const closing = new AbortController()
    const poll = store.waitForChange(store.seq, closing.signal, 25_000, 'old-page')
    closing.abort()
    await poll
    time.advance(2_000)
    expect(store.hasAnyClient()).toBe(false)
    const seq = store.requestNavigate({ kind: 'session', sessionId: 'session-77' })
    // 系统浏览器新开的标签页（或桌面版重建的窗口）带着新的 clientId 来轮询。
    const fresh = await store.waitForChange(null, undefined, 25_000, 'new-page')
    expect(fresh.navigate).toEqual({ seq, ageMs: 0, target: { kind: 'session', sessionId: 'session-77' } })
  })

  it('可见的页面关掉后，另一个隐藏但在线的页面接住导航请求', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('visible-page', true)
    store.touchClient('hidden-page', false)
    const closing = new AbortController()
    const closed = store.waitForChange(store.seq, closing.signal, 25_000, 'visible-page')
    const hiddenPoll = store.waitForChange(store.seq, undefined, 25_000, 'hidden-page')
    closing.abort()
    await closed
    time.advance(1_000)
    expect(store.hasAnyClient()).toBe(true)
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect((await hiddenPoll).navigate).toEqual({ seq, ageMs: 0, target: { kind: 'plugin-page' } })
  })

  it('轮询正常结束、之后再也没来的页面（关闭没有传到 Host）：过了在线窗口就不再是目标', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('silent-page', true)
    const poll = store.waitForChange(store.seq, undefined, 25_000, 'silent-page')
    time.advance(25_000)
    await vi.advanceTimersByTimeAsync(25_000)
    await poll
    // 和 dsh.open 判断「有没有页面在线」用同一个窗口：这时它说没有页面在线、给新地址，导航请求也必须发给所有页面。
    time.advance(PAGE_ONLINE_WITHIN_MS + 1)
    expect(store.hasAnyClient()).toBe(false)
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect(store.snapshot(time.now(), 'new-page').navigate?.seq).toBe(seq)
  })

  it('两次轮询之间的空档里，可见的页面仍是目标', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('a', true)
    store.touchClient('b', false)
    const pollA = store.waitForChange(store.seq, undefined, 25_000, 'a')
    const pollB = store.waitForChange(store.seq, undefined, 25_000, 'b')
    // 别的状态变化让两个页面的轮询都返回，它们还没来得及重新发起时来了导航请求。
    store.patch({ permissionWarning: true })
    await Promise.all([pollA, pollB])
    time.advance(300)
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect(store.snapshot(time.now(), 'a').navigate?.seq).toBe(seq)
    expect(store.snapshot(time.now(), 'b').navigate).toBeNull()
  })

  it('轮询被中止后又来轮询的页面重新算在线；中止后只来了上报不算（关页面时浏览器可能还发出一次隐藏的上报）', async () => {
    const time = clock(9_000_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('a', true)
    const first = new AbortController()
    const aborted = store.waitForChange(store.seq, first.signal, 25_000, 'a')
    first.abort()
    await aborted
    store.touchClient('a', false)
    expect(store.onlinePages()).toBe(0)
    store.touchClient('a', true)
    expect(store.onlinePages()).toBe(0)
    // 连接出错后页面隔 1 秒重新轮询：又是在线的可见页面了。
    time.advance(1_000)
    const again = new AbortController()
    const poll = store.waitForChange(store.seq, again.signal, 25_000, 'a')
    expect(store.onlinePages()).toBe(1)
    const seq = store.requestNavigate({ kind: 'plugin-page' })
    expect((await poll).navigate?.seq).toBe(seq)
    expect(store.snapshot(time.now(), 'other').navigate).toBeNull()
  })
})

describe('StatusStore：在线页面与上报的语言', () => {
  it('正在轮询的页面算在线，正常结束后再算一会儿；不带 clientId 的轮询（端到端脚本）不算页面', async () => {
    const time = clock(1_000)
    const store = new StatusStore(pieces(), { now: time.now })
    expect(store.onlinePages()).toBe(0)
    expect(store.hasAnyClient()).toBe(false)
    const polls = [store.waitForChange(store.seq), store.waitForChange(store.seq, undefined, 25_000, 'page')]
    time.advance(60_000)
    expect(store.onlinePages()).toBe(1)
    store.patch({ permissionWarning: true })
    await Promise.all(polls)
    expect(store.hasAnyClient()).toBe(true)
    time.advance(PAGE_ONLINE_WITHIN_MS + 1)
    expect(store.hasAnyClient()).toBe(false)
    await store.waitForChange(null)
    expect(store.hasAnyClient()).toBe(false)
  })

  it('轮询被页面中止（关掉标签页、刷新、插件卸载）时立即不算在线', async () => {
    const time = clock(1_000)
    const store = new StatusStore(pieces(), { now: time.now })
    const controller = new AbortController()
    const poll = store.waitForChange(store.seq, controller.signal, 25_000, 'page')
    expect(store.onlinePages()).toBe(1)
    controller.abort()
    await poll
    expect(store.onlinePages()).toBe(0)
    expect(store.hasAnyClient()).toBe(false)
    // 到达时就已经中止的请求同样处理。
    await store.waitForChange(store.seq, AbortSignal.abort(), 25_000, 'other')
    expect(store.onlinePages()).toBe(0)
  })

  it('按页面数：轮询中的、刚上报过的都算，很久没出现的不算', async () => {
    const time = clock(1_000)
    const store = new StatusStore(pieces(), { now: time.now })
    store.touchClient('a', true, 'zh-CN')
    store.touchClient('b', false, 'en')
    expect(store.onlinePages()).toBe(2)
    time.advance(20_000)
    expect(store.onlinePages()).toBe(0)
    const controller = new AbortController()
    const poll = store.waitForChange(store.seq, controller.signal, 25_000, 'a')
    time.advance(20_000)
    expect(store.onlinePages()).toBe(1)
    controller.abort()
    await poll
  })

  it('上报的语言：最近报告可见的在线页面优先，没有时用最近一次任何页面上报的', () => {
    const time = clock(1_000)
    const store = new StatusStore(pieces(), { now: time.now })
    expect(store.reportedLocale()).toBeNull()
    store.touchClient('zh-page', true, 'zh-CN')
    time.advance(1_000)
    store.touchClient('en-page', true, 'en')
    expect(store.reportedLocale()).toBe('en')
    time.advance(1_000)
    store.touchClient('en-page', false, 'en')
    expect(store.reportedLocale()).toBe('zh-CN')
    // 两个页面都不在线了：留着最近一次上报的语言。
    time.advance(60_000)
    expect(store.reportedLocale()).toBe('en')
  })

  it('页面的轮询开始、结束和上报都通知 onActivity；监听者的异常不影响轮询', async () => {
    const store = new StatusStore(pieces(), { now: clock().now })
    const seen: string[] = []
    store.onActivity(() => {
      throw new Error('listener failed')
    })
    const off = store.onActivity(() => {
      seen.push('activity')
    })
    store.touchClient('a', true, 'en')
    await store.waitForChange(null, undefined, 25_000, 'a')
    expect(seen).toEqual(['activity', 'activity', 'activity'])
    off()
    store.touchClient('a', false)
    expect(seen).toHaveLength(3)
  })

  it('很久没出现的页面记录会被清掉，不会越积越多', () => {
    const time = clock(1_000)
    // 在线窗口放到一天，onlinePages 数的就是留下的记录数。
    const store = new StatusStore(pieces(), { now: time.now, onlineWithinMs: 24 * 60 * 60_000 })
    for (let i = 0; i < 100; i++) store.touchClient(`page-${i}`, true)
    time.advance(11 * 60_000)
    store.touchClient('fresh', false)
    expect(store.onlinePages()).toBe(1)
  })
})
