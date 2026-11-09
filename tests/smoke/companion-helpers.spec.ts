// 冒烟测试辅助函数的单测（跟着 pnpm test 跑，不启动 Electron）：小程序还没实现冒烟模式时，冒烟测试本身跑不通，
// 这里先用普通 Node 进程和本机 socket 把它依赖的进程管理、发现文件、模拟 Host 连接、环境变量和沙箱判断验一遍。

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { encodeFrame, FrameDecoder } from '../../src/shared/ndjson.ts'
import { RPC_ERROR } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import {
  checkDiscovery,
  companionEnv,
  connectHost,
  isPipe,
  killProcess,
  needsNoSandbox,
  nextNotification,
  spawnCompanion,
  waitForDiscovery,
  within,
  type CompanionProcess,
} from './companion-helpers.ts'

const problems: unknown[] = []
const trap = (error: unknown): void => {
  problems.push(error)
}
beforeAll(() => {
  process.on('unhandledRejection', trap)
  process.on('uncaughtException', trap)
})
afterAll(() => {
  process.off('unhandledRejection', trap)
  process.off('uncaughtException', trap)
})

const processes: CompanionProcess[] = []
const dirs: string[] = []
const servers: Server[] = []
const serverSockets: Socket[] = []

afterEach(async () => {
  for (const proc of processes.splice(0)) await killProcess(proc)
  // net.Server.close() 要等所有连接都结束才回调，先把服务端这一侧的连接断开。
  for (const socket of serverSockets.splice(0)) socket.destroy()
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => {
      resolve()
    })
  })))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  expect(problems.splice(0)).toEqual([])
})

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'daybook-smoke-helpers-'))
  dirs.push(dir)
  return dir
}

function node(script: string, ...args: string[]): CompanionProcess {
  // 用和冒烟测试同一份白名单：Windows 上缺了 SystemRoot，子进程初始化 Winsock 会失败。
  const proc = spawnCompanion(process.execPath, ['-e', script, ...args], companionEnv(process.env, process.platform), 'node')
  processes.push(proc)
  return proc
}

const DISCOVERY = {
  version: 1, pid: 42, appVersion: '0.1.0', appBuild: 'abc', protocol: 1,
  endpoint: '/tmp/daybook.sock', dataDir: '/tmp/daybook', startedAt: 1, heartbeatAt: 2,
}

describe('discovery file checks', () => {
  it('accepts a complete discovery file and explains what is wrong with others', () => {
    expect(checkDiscovery(DISCOVERY)).toEqual({ ok: true, discovery: DISCOVERY })
    expect(checkDiscovery(null)).toEqual({ ok: false, reason: 'not a JSON object' })
    expect(checkDiscovery({ ...DISCOVERY, version: 2 })).toEqual({ ok: false, reason: 'version is 2' })
    expect(checkDiscovery({ ...DISCOVERY, pid: '42' })).toEqual({ ok: false, reason: 'pid is not a number' })
    const { dataDir: _dataDir, ...withoutDataDir } = DISCOVERY
    expect(checkDiscovery(withoutDataDir)).toEqual({ ok: false, reason: 'dataDir is not a string' })
  })

  it('tells named pipes from socket paths', () => {
    expect(isPipe('\\\\.\\pipe\\daybook-0123456789abcdef-01234567')).toBe(true)
    expect(isPipe('\\\\?\\pipe\\daybook-x')).toBe(true)
    expect(isPipe('/Users/me/.dsh/daybook/run/companion.sock')).toBe(false)
    expect(isPipe('C:\\Users\\me\\daybook.sock')).toBe(false)
  })

  it('waits for the discovery file written by the process itself', async () => {
    const dir = await newDir()
    const path = join(dir, 'companion.json')
    // 先写一个别的进程的发现文件（上一次运行的残留），过一会儿再写自己的。
    await writeFile(path, JSON.stringify({ ...DISCOVERY, pid: 1 }))
    const script = [
      'const fs = require("node:fs")',
      'setTimeout(() => {',
      '  const body = { version: 1, pid: process.pid, appVersion: "0.1.0", appBuild: "abc", protocol: 1,',
      '    endpoint: "x", dataDir: "y", startedAt: 1, heartbeatAt: 2 }',
      '  fs.writeFileSync(process.argv[1], JSON.stringify(body))',
      '}, 200)',
      'setInterval(() => {}, 1000)',
    ].join('\n')
    const proc = node(script, path)
    const discovery = await waitForDiscovery(path, proc, 10_000)
    expect(discovery.pid).toBe(proc.pid)
  })

  it('fails right away with the exit status and output when the process exits first', async () => {
    const dir = await newDir()
    const proc = node('console.log("booting"); console.error("fatal: no display"); process.exitCode = 3')
    const error = await waitForDiscovery(join(dir, 'companion.json'), proc, 10_000).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('exited with code 3 before it was ready (run/companion.json was never written)')
    expect(message).toContain('[node out] booting')
    expect(message).toContain('[node err] fatal: no display')
  })

  it('reports a discovery file that never matches the contract when time runs out', async () => {
    const dir = await newDir()
    const path = join(dir, 'companion.json')
    await writeFile(path, '{"version":1,')
    const proc = node('setInterval(() => {}, 1000)')
    const error = await waitForDiscovery(path, proc, 300).catch((e: unknown) => e)
    expect((error as Error).message).toContain('timed out after 300 ms (run/companion.json does not match DiscoveryFile: not valid JSON')
  })
})

describe('companion processes', () => {
  it('collects output split across chunks and reports the exit code', async () => {
    // 不在写完后立刻 process.exit：macOS 上写管道是异步的，会丢输出。
    const proc = node('process.stdout.write("hel"); setTimeout(() => { process.stdout.write("lo\\nworld\\n"); process.stderr.write("tail without a newline") }, 50)')
    expect(await proc.exited).toEqual({ code: 0, signal: null })
    expect(proc.running).toBe(false)
    await proc.drain()
    // stdout 和 stderr 是两条管道，到达的先后不固定，只比较行的集合。
    expect(proc.output().split('\n').sort()).toEqual(['[node err] tail without a newline', '[node out] hello', '[node out] world'])
  })

  it('turns a failed spawn into an exit with the error code instead of an uncaught exception', async () => {
    const proc = spawnCompanion(join(await newDir(), 'missing-electron'), [], {}, 'ghost')
    processes.push(proc)
    expect(await proc.exited).toMatchObject({ code: null, error: 'ENOENT' })
    expect(proc.output()).toContain('spawn failed: ENOENT')
  })

  it('names what it was waiting for and attaches the output on timeout', async () => {
    const proc = node('console.log("still starting"); setInterval(() => {}, 1000)')
    await new Promise(resolve => setTimeout(resolve, 300))
    const error = await within(new Promise(() => {}), 50, 'waiting for smoke.report', proc).catch((e: unknown) => e)
    expect((error as Error).message).toMatch(/^waiting for smoke\.report: nothing happened within 50 ms\n--- node output/)
    expect((error as Error).message).toContain('[node out] still starting')
    await expect(within(Promise.resolve(7), 50, 'a value')).resolves.toBe(7)
  })
})

describe('fake Host connection', () => {
  function endpointFor(dir: string): string {
    const id = randomBytes(6).toString('hex')
    return process.platform === 'win32' ? `\\\\.\\pipe\\daybook-smoke-helpers-${id}` : join(dir, `${id}.sock`)
  }

  /** 一个最小的「小程序」：hello 口令对时回复并发 smoke.report，口令错时回 unauthenticated 并断开。 */
  async function fakeCompanion(endpoint: string, token: string): Promise<{ sockets: Socket[] }> {
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket)
      serverSockets.push(socket)
      socket.on('error', () => {})
      const decoder = new FrameDecoder({
        maxFrameBytes: 1024 * 1024,
        onFrame: (value) => {
          const message = value as { id?: number; method?: string; params?: { token?: string } }
          if (message.method === 'hello' && message.params?.token === token) {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { protocol: 1, appVersion: '0.1.0', appBuild: 'b', instanceId: 'i', hostId: 'h' } }))
            const both = { main: true, capture: true }
            const report = { dbVersion: 1, windows: both, rendererReady: both, tray: true, captureShowMs: 12 }
            socket.write(encodeFrame({ jsonrpc: '2.0', method: 'smoke.report', params: report }))
          } else if (message.method === 'hello') {
            const data = { code: 'daybook/channel/unauthenticated' }
            socket.end(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: RPC_ERROR.unauthenticated, message: data.code, data } }))
          } else if (message.method === 'ping') {
            socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: {} }))
          }
        },
      })
      socket.on('data', (chunk: Buffer) => {
        decoder.push(chunk)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => {
      server.listen(endpoint, resolve)
    })
    return { sockets }
  }

  const hello = (token: string) => ({ token, protocol: 1, hostVersion: '0.1.0', hostBuild: 'b', profile: 'smoke', pid: process.pid, desktop: false })

  it('handshakes, receives notifications and notices when the companion closes the connection', async () => {
    const endpoint = endpointFor(await newDir())
    const companion = await fakeCompanion(endpoint, 'secret')
    const host = await connectHost(endpoint)
    const report = nextNotification(host.peer, 'smoke.report')
    await expect(host.peer.request('hello', hello('secret'))).resolves.toMatchObject({ protocol: 1, hostId: 'h' })
    await expect(within(report, 2_000, 'smoke.report')).resolves.toMatchObject({ dbVersion: 1, captureShowMs: 12 })
    await expect(host.peer.request('ping', {})).resolves.toEqual({})
    for (const socket of companion.sockets) socket.destroy()
    await within(host.closed, 2_000, 'close')
    expect(host.isClosed).toBe(true)
    // 断开之后的请求立即失败，不用等超时。
    await expect(host.peer.request('ping', {})).rejects.toMatchObject({ rpcCode: RPC_ERROR.channelClosed })
    expect(host.rejectedFrames).toBe(0)
  })

  it('surfaces an unauthenticated reply followed by the close', async () => {
    const endpoint = endpointFor(await newDir())
    await fakeCompanion(endpoint, 'secret')
    const host = await connectHost(endpoint)
    const error = await host.peer.request('hello', hello('wrong')).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).rpcCode).toBe(RPC_ERROR.unauthenticated)
    expect((error as RpcError).info.code).toBe('daybook/channel/unauthenticated')
    await within(host.closed, 2_000, 'close after a wrong token')
  })

  it('retries while nothing listens yet, then gives up', async () => {
    const endpoint = endpointFor(await newDir())
    const pending = connectHost(endpoint, 5_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    await fakeCompanion(endpoint, 'secret')
    const host = await pending
    host.close()
    await within(host.closed, 2_000, 'close')
    const error = await connectHost(endpointFor(await newDir()), 200).catch((e: unknown) => e)
    expect(['ENOENT', 'ECONNREFUSED']).toContain((error as NodeJS.ErrnoException).code)
  })
})

describe('companion environment', () => {
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/me',
    LANG: 'zh_CN.UTF-8',
    TMPDIR: '/tmp/me',
    DISPLAY: ':99',
    XAUTHORITY: '/tmp/xvfb-run.auth',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--require ./evil.cjs',
    VITEST: 'true',
    DAYBOOK_HOME: '/should/not/pass',
    DEEPSEEK_API_KEY: 'sk-should-not-pass',
  }

  it('passes only the allowlisted variables on macOS and never ELECTRON_RUN_AS_NODE', () => {
    expect(companionEnv(hostEnv, 'darwin')).toEqual({ PATH: '/usr/bin:/bin', HOME: '/home/me', LANG: 'zh_CN.UTF-8', TMPDIR: '/tmp/me' })
  })

  it('adds the display variables on Linux', () => {
    expect(companionEnv(hostEnv, 'linux')).toEqual({
      PATH: '/usr/bin:/bin', HOME: '/home/me', LANG: 'zh_CN.UTF-8', TMPDIR: '/tmp/me', DISPLAY: ':99', XAUTHORITY: '/tmp/xvfb-run.auth',
    })
  })

  it('looks up Windows variables whatever their case', () => {
    expect(companionEnv({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', TEMP: 'C:\\Temp' }, 'win32'))
      .toEqual({ PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp' })
  })
})

describe('Linux sandbox decision', () => {
  const switches = (values: Record<string, string>) => async (path: string): Promise<string> => {
    const value = values[path]
    if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return value
  }
  const noSandboxHelper = async (): Promise<{ uid: number; mode: number }> => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  }

  it('keeps the sandbox when chrome-sandbox is setuid root', async () => {
    const decision = await needsNoSandbox('/runtime/electron', {
      stat: async () => ({ uid: 0, mode: 0o104755 }),
      readFile: switches({ '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1' }),
      probeUserns: async () => false,
    })
    expect(decision).toBe(false)
  })

  const blocked: Array<{ label: string; values: Record<string, string> }> = [
    { label: 'unprivileged user namespaces are off', values: { '/proc/sys/kernel/unprivileged_userns_clone': '0' } },
    { label: 'AppArmor restricts them (Ubuntu 24.04)', values: { '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' } },
  ]

  it.each(blocked)('drops the sandbox when $label', async ({ values }) => {
    expect(await needsNoSandbox('/runtime/electron', { stat: noSandboxHelper, readFile: switches(values), probeUserns: async () => true })).toBe(true)
  })

  it('tries a user namespace when the kernel switches allow it', async () => {
    const allow = switches({ '/proc/sys/kernel/unprivileged_userns_clone': '1', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '0' })
    expect(await needsNoSandbox('/runtime/electron', { stat: noSandboxHelper, readFile: allow, probeUserns: async () => false })).toBe(true)
    expect(await needsNoSandbox('/runtime/electron', { stat: noSandboxHelper, readFile: allow, probeUserns: async () => true })).toBe(false)
    expect(await needsNoSandbox('/runtime/electron', { stat: noSandboxHelper, readFile: allow, probeUserns: async () => undefined })).toBe(false)
  })
})
