// Host 核心的小服务（src/services.ts）：连接转接、host.log（design-spec 5.1、14、D34）、默认模型的可用性与显示名。

import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppConnection, AppLink } from '../../src/link.ts'
import type { GenDefaultModel, GenLlm } from '../../src/llm/types.ts'
import { createHostLogger, HOST_LOG_FILE_NAME, HostLogFile, LinkRelay, ModelInfoTracker } from '../../src/services.ts'
import type { AppState, AppToHostNotifications } from '../../src/shared/protocol.ts'
import { trapUnexpectedErrors } from '../web/fixtures.ts'

trapUnexpectedErrors()

const temps: string[] = []

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'daybook-services-'))
  temps.push(dir)
  return dir
}

// ───────────────────────────── LinkRelay ─────────────────────────────

function fakeLink() {
  let current: AppConnection | null = null
  const connectionListeners = new Set<(connection: AppConnection | null) => void>()
  const notificationListeners = new Map<string, Set<(params: unknown, connection: AppConnection) => void>>()
  const link: AppLink = {
    current: () => current,
    onConnection: (listener) => {
      connectionListeners.add(listener)
      return () => {
        connectionListeners.delete(listener)
      }
    },
    on: (method, listener) => {
      const set = notificationListeners.get(method) ?? new Set()
      notificationListeners.set(method, set)
      const entry = listener as (params: unknown, connection: AppConnection) => void
      set.add(entry)
      return () => {
        set.delete(entry)
      }
    },
  }
  return {
    link,
    connect: (connection: AppConnection | null) => {
      current = connection
      for (const listener of [...connectionListeners]) listener(connection)
    },
    emit: <M extends keyof AppToHostNotifications>(method: M, params: AppToHostNotifications[M], connection: AppConnection) => {
      for (const listener of [...notificationListeners.get(method) ?? []]) listener(params, connection)
    },
    listenerCount: () => connectionListeners.size + [...notificationListeners.values()].reduce((sum, set) => sum + set.size, 0),
  }
}

const CONNECTION = { id: 7 } as AppConnection
const APP_STATE: AppState = { shortcuts: [], hosts: [], busy: false, updateAvailable: true }

describe('LinkRelay', () => {
  it('没接上时 current() 为 null；接上后转给目标，断开转接后又是 null', () => {
    const relay = new LinkRelay()
    expect(relay.current()).toBeNull()
    const target = fakeLink()
    relay.attach(target.link)
    target.connect(CONNECTION)
    expect(relay.current()).toBe(CONNECTION)
    relay.detach()
    expect(relay.current()).toBeNull()
    expect(target.listenerCount()).toBe(0)
  })

  it('接上之前登记的监听者也能收到连接变化和通知；取消订阅后不再收到；监听者的异常不漏出去', () => {
    const relay = new LinkRelay()
    const seen: unknown[] = []
    relay.onConnection(() => {
      throw new Error('listener failed')
    })
    const offConnection = relay.onConnection((connection) => {
      seen.push(['connection', connection?.id ?? null])
    })
    relay.on('app.state', () => {
      throw new Error('listener failed')
    })
    const offState = relay.on('app.state', (params, connection) => {
      seen.push(['app.state', params.updateAvailable, connection.id])
    })
    const target = fakeLink()
    relay.attach(target.link)
    target.connect(CONNECTION)
    target.emit('app.state', APP_STATE, CONNECTION)
    target.emit('bye', { reason: 'user-quit' }, CONNECTION)
    offConnection()
    offState()
    target.connect(null)
    target.emit('app.state', APP_STATE, CONNECTION)
    expect(seen).toEqual([['connection', 7], ['app.state', true, 7]])
  })

  it('换一个目标时撤掉旧目标上的订阅', () => {
    const relay = new LinkRelay()
    const first = fakeLink()
    const second = fakeLink()
    relay.attach(first.link)
    expect(first.listenerCount()).toBeGreaterThan(0)
    relay.attach(second.link)
    expect(first.listenerCount()).toBe(0)
    second.connect(CONNECTION)
    expect(relay.current()).toBe(CONNECTION)
  })
})

// ───────────────────────────── host.log ─────────────────────────────

describe('HostLogFile', () => {
  it('不建 <dsh>/daybook：数据目录还不在时先攒着，数据目录出现后建 logs/ 并写出（0600）', async () => {
    const dsh = await tempDir()
    const home = join(dsh, 'daybook')
    const logs = join(home, 'logs')
    const file = new HostLogFile({ dir: logs, now: () => new Date('2026-11-10T08:00:00Z'), pid: 4242 })
    file.write('INFO', 'companion connected (connection 1)')
    await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
    await mkdir(home, { mode: 0o700 })
    file.write('WARN', 'companion: failed (daybook/install/failed)')
    const text = await readFile(join(logs, HOST_LOG_FILE_NAME), 'utf8')
    expect(text).toBe([
      '2026-11-10T08:00:00.000Z 4242 INFO companion connected (connection 1)',
      '2026-11-10T08:00:00.000Z 4242 WARN companion: failed (daybook/install/failed)',
      '',
    ].join('\n'))
    if (process.platform !== 'win32') {
      expect((await stat(logs)).mode & 0o777).toBe(0o700)
      expect((await stat(join(logs, HOST_LOG_FILE_NAME))).mode & 0o777).toBe(0o600)
    }
  })

  it('一条一行：换行和控制字符换成空格，超长截断', async () => {
    const dir = await tempDir()
    const file = new HostLogFile({ dir, now: () => new Date(0), pid: 1 })
    file.write('ERROR', 'line one\nFAKE 1 INFO forged\r\tend')
    file.write('INFO', 'x'.repeat(5_000))
    const lines = (await readFile(join(dir, HOST_LOG_FILE_NAME), 'utf8')).split('\n')
    expect(lines[0]).toBe('1970-01-01T00:00:00.000Z 1 ERROR line one FAKE 1 INFO forged  end')
    expect(lines[1]?.length).toBeLessThan(2_100)
    expect(lines).toHaveLength(3)
  })

  it('超过上限时轮换，连同当前文件保留 3 份；已有文件的权限收紧', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, HOST_LOG_FILE_NAME), 'old\n', { mode: 0o644 })
    const file = new HostLogFile({ dir, maxBytes: 200, now: () => new Date(0), pid: 1 })
    for (let i = 0; i < 40; i++) file.write('INFO', `entry ${i} ${'.'.repeat(20)}`)
    const names = (await readdir(dir)).sort()
    expect(names).toEqual([HOST_LOG_FILE_NAME, `${HOST_LOG_FILE_NAME}.1`, `${HOST_LOG_FILE_NAME}.2`])
    for (const name of names) expect((await stat(join(dir, name))).size).toBeLessThanOrEqual(200)
    expect(await readFile(join(dir, HOST_LOG_FILE_NAME), 'utf8')).toContain('entry 39')
    if (process.platform !== 'win32') {
      for (const name of names) expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600)
    }
  })

  it('两个 Host 写同一个文件：另一个进程刚轮换过时，不按自己记的旧大小再轮换一次', async () => {
    const dir = await tempDir()
    // 每行正好 40 字节（24 字节时间 + 「 1 INFO 」8 字节 + 7 个字符 + 换行），上限 200 字节就是 5 行。
    const a = new HostLogFile({ dir, maxBytes: 200, now: () => new Date(0), pid: 1 })
    const b = new HostLogFile({ dir, maxBytes: 200, now: () => new Date(0), pid: 2 })
    for (let i = 0; i < 4; i++) b.write('INFO', `b-line${i}`)
    a.write('INFO', 'a-line0')
    a.write('INFO', 'a-line1')
    expect((await readdir(dir)).sort()).toEqual([HOST_LOG_FILE_NAME, `${HOST_LOG_FILE_NAME}.1`])
    b.write('INFO', 'b-line4')
    b.write('INFO', 'b-line5')
    expect((await readdir(dir)).sort()).toEqual([HOST_LOG_FILE_NAME, `${HOST_LOG_FILE_NAME}.1`])
    expect((await readFile(join(dir, HOST_LOG_FILE_NAME), 'utf8')).trim().split('\n').map(line => line.slice(-7)))
      .toEqual(['a-line1', 'b-line4', 'b-line5'])
    expect((await readFile(join(dir, `${HOST_LOG_FILE_NAME}.1`), 'utf8')).trim().split('\n')).toHaveLength(5)
  })

  it('按天轮换（需求 6.1）：文件最后一次写在前几天时先轮换；别的 Host 今天已经写过就不再轮换', async () => {
    const dir = await tempDir()
    const path = join(dir, HOST_LOG_FILE_NAME)
    await writeFile(path, 'old line\n', { mode: 0o600 })
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3_600_000)
    await utimes(path, twoDaysAgo, twoDaysAgo)
    const a = new HostLogFile({ dir, now: () => new Date(0), pid: 1 })
    a.write('INFO', 'a-today')
    expect(await readFile(join(dir, `${HOST_LOG_FILE_NAME}.1`), 'utf8')).toBe('old line\n')
    // 另一个 Host 进程今天第一次写：文件今天已经写过（a 轮换过了），不再轮换
    const b = new HostLogFile({ dir, now: () => new Date(0), pid: 2 })
    b.write('INFO', 'b-today')
    expect((await readdir(dir)).sort()).toEqual([HOST_LOG_FILE_NAME, `${HOST_LOG_FILE_NAME}.1`])
    expect((await readFile(path, 'utf8')).trim().split('\n').map(line => line.slice(-7))).toEqual(['a-today', 'b-today'])
  })

  it('close 之后不再写', async () => {
    const dir = await tempDir()
    const file = new HostLogFile({ dir })
    file.write('INFO', 'before')
    file.close()
    file.write('INFO', 'after')
    expect(await readFile(join(dir, HOST_LOG_FILE_NAME), 'utf8')).not.toContain('after')
  })
})

describe('createHostLogger', () => {
  it('同一份调用交给 dsh 的日志和文件；debug 只进 dsh 的日志；按 printf 风格展开', () => {
    const base: unknown[][] = []
    const lines: Array<[string, string]> = []
    const record = (level: string) => (...args: unknown[]): void => {
      base.push([level, ...args])
    }
    const logger = createHostLogger(
      { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') },
      { write: (level, message) => lines.push([level, message]) },
    )
    logger.debug('tool %s ok in %d ms', 'daybook_scope', 12)
    logger.info('companion connected (connection %d)', 3)
    logger.warn('route %s failed: %s', 'config', 'daybook/settings/unavailable')
    logger.error('restart stopped')
    expect(base).toEqual([
      ['debug', 'tool %s ok in %d ms', 'daybook_scope', 12],
      ['info', 'companion connected (connection %d)', 3],
      ['warn', 'route %s failed: %s', 'config', 'daybook/settings/unavailable'],
      ['error', 'restart stopped'],
    ])
    expect(lines).toEqual([
      ['INFO', 'companion connected (connection 3)'],
      ['WARN', 'route config failed: daybook/settings/unavailable'],
      ['ERROR', 'restart stopped'],
    ])
  })

  it('任何一边出错都不抛给调用方', () => {
    const fail = (): void => {
      throw new Error('logger broke')
    }
    const logger = createHostLogger({ debug: fail, info: fail, warn: fail, error: fail }, { write: fail })
    expect(() => {
      logger.info('x')
      logger.warn('y')
    }).not.toThrow()
    expect(() => {
      createHostLogger({ debug: fail, info: fail, warn: fail, error: fail }, null).error('z')
    }).not.toThrow()
  })
})

// ───────────────────────────── 默认模型 ─────────────────────────────

function llmWith(resolve: (provider: string, model: string) => Promise<unknown>): GenLlm {
  return {
    stream: () => (async function* () {})(),
    resolveModelInfo: resolve,
  }
}

const SELECTION: GenDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) }

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
}

describe('ModelInfoTracker', () => {
  it('服务都在、选择完整时取显示名后变为可用；变化时通知', async () => {
    let llm: GenLlm | undefined = llmWith(async () => ({ name: 'DeepSeek Flash' }))
    const tracker = new ModelInfoTracker({ getLlm: () => llm, getDefaultModel: () => SELECTION, logger: { warn: () => undefined } })
    let changes = 0
    tracker.onChange(() => {
      changes += 1
    })
    expect(tracker.get()).toEqual({ available: false, name: null })
    tracker.refresh()
    await settle()
    expect(tracker.get()).toEqual({ available: true, name: 'DeepSeek Flash' })
    expect(changes).toBe(1)
    tracker.refresh()
    await settle()
    expect(changes).toBe(1)
    llm = undefined
    tracker.refresh()
    expect(tracker.get()).toEqual({ available: false, name: null })
    expect(changes).toBe(2)
  })

  it('取不到显示名时用模型 ID；选择不完整、读选择出错时不可用', async () => {
    const fallback = new ModelInfoTracker({
      getLlm: () => llmWith(async () => {
        throw new Error('adapter failed')
      }),
      getDefaultModel: () => SELECTION,
      logger: { warn: () => undefined },
    })
    fallback.refresh()
    await settle()
    expect(fallback.get()).toEqual({ available: true, name: 'deepseek-flash' })
    for (const getDefaultModel of [
      () => undefined,
      () => ({ currentSelection: () => ({ provider: ' ', model: 'm' }) }),
      () => ({
        currentSelection: () => {
          throw new Error('no selection')
        },
      }),
    ] as Array<() => GenDefaultModel | undefined>) {
      const tracker = new ModelInfoTracker({ getLlm: () => llmWith(async () => ({ name: 'x' })), getDefaultModel, logger: { warn: () => undefined } })
      tracker.refresh()
      await settle()
      expect(tracker.get()).toEqual({ available: false, name: null })
    }
  })

  it('后来的刷新盖过还没回来的旧查询；dispose 之后不再变化', async () => {
    const pending: Array<(info: unknown) => void> = []
    const tracker = new ModelInfoTracker({
      getLlm: () => llmWith(() => new Promise((resolve) => {
        pending.push(resolve)
      })),
      getDefaultModel: () => SELECTION,
      logger: { warn: () => undefined },
    })
    tracker.refresh()
    tracker.refresh()
    pending[1]?.({ name: 'Newer' })
    await settle()
    expect(tracker.get()).toEqual({ available: true, name: 'Newer' })
    pending[0]?.({ name: 'Older' })
    await settle()
    expect(tracker.get()).toEqual({ available: true, name: 'Newer' })
    tracker.refresh()
    tracker.dispose()
    pending[2]?.({ name: 'After dispose' })
    await settle()
    expect(tracker.get()).toEqual({ available: true, name: 'Newer' })
  })
})
