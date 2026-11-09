// 冒烟测试辅助函数的单测（跟着 pnpm test 跑，不启动 Electron）：小程序还没实现冒烟模式时，冒烟测试本身跑不通，
// 这里先用普通 Node 进程和本机 socket 把它依赖的进程管理、发现文件、模拟 Host 连接与双向认证、环境变量和沙箱判断验一遍。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { encodeFrame, FrameDecoder } from '../../src/shared/ndjson.ts'
import { appProofMessage, hostProofMessage, RPC_ERROR, type HelloParams } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import {
  authenticate,
  checkDiscovery,
  companionEnv,
  connectHost,
  HEX_32_BYTES,
  helloResultProblem,
  isPipe,
  killProcess,
  needsNoSandbox,
  newNonce,
  nextNotification,
  proofHex,
  proofMatches,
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

describe('handshake proofs', () => {
  // 固定输入的已知答案（Node 的 crypto 和 Python 的 hmac 各算一遍核对过）：钉住密钥是 run/token 里的十六进制文本、
  // 消息是 shared 的 appProofMessage、hostProofMessage、结果是小写十六进制。两端只要有一处理解不同，握手就对不上。
  const token = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'
  const hostNonce = 'aa'.repeat(32)
  const appNonce = 'bb'.repeat(32)

  it('computes both proofs from the token text and the shared message formats', () => {
    expect(proofHex(token, appProofMessage(hostNonce, appNonce))).toBe('71f85906afe0a89b13577c924d4d3a2b0a167ae50abb21bd02419b0ccee85ade')
    expect(proofHex(token, hostProofMessage(hostNonce, appNonce))).toBe('0b60450863da3fd5142b6d4504000bc49106997d2c1cc521ac9263d3523d701d')
    expect(newNonce()).toMatch(HEX_32_BYTES)
    expect(newNonce()).not.toBe(newNonce())
  })

  it('compares proofs in constant time and treats malformed input as a mismatch instead of throwing', () => {
    const proof = proofHex(token, appProofMessage(hostNonce, appNonce))
    expect(proofMatches(proof, proof)).toBe(true)
    expect(proofMatches(proof, proofHex(token, hostProofMessage(hostNonce, appNonce)))).toBe(false)
    for (const bad of ['wrong', proof.slice(2), `${proof}00`, '', undefined, null, 42]) {
      expect(proofMatches(proof, bad)).toBe(false)
    }
  })

  it('checks the shape of the hello reply before looking at the proof', () => {
    const good = { protocol: 1, appVersion: '0.1.0', appBuild: 'abc', instanceId: 'i-1', appNonce: 'cc'.repeat(32), appProof: 'dd'.repeat(32) }
    expect(helloResultProblem(good)).toBeNull()
    expect(helloResultProblem(null)).toBe('(root)')
    expect(helloResultProblem({ ...good, protocol: '1' })).toBe('protocol')
    expect(helloResultProblem({ ...good, instanceId: '' })).toBe('instanceId')
    expect(helloResultProblem({ ...good, appNonce: 'CC'.repeat(32) })).toBe('appNonce')
    expect(helloResultProblem({ ...good, appProof: 'dd'.repeat(31) })).toBe('appProof')
  })
})

describe('fake Host connection', () => {
  function endpointFor(dir: string): string {
    const id = randomBytes(6).toString('hex')
    return process.platform === 'win32' ? `\\\\.\\pipe\\daybook-smoke-helpers-${id}` : join(dir, `${id}.sock`)
  }

  const HELLO: Omit<HelloParams, 'hostNonce'> = {
    protocol: 1, hostVersion: '0.1.0', hostBuild: 'b', profile: 'smoke', pid: process.pid, desktop: false, e2e: false,
  }

  interface FakeCompanion {
    sockets: Socket[]
    /** 每条连接上依次收到的方法名。 */
    methods: string[][]
    /** 收到的全部原始字节（核对口令从没上通道）。 */
    received(): string
  }

  /**
   * 一个最小的「小程序」，按 design-spec 6 做双向认证：hello → 回 appNonce 和 appProof；auth 的 hostProof 对了回 hostId、
   * 再发 smoke.report，不对回 -32011 并断开；认证完成前的其他请求也回 -32011 并断开。appProofToken 是它算 appProof 用的口令：
   * 冒充的小程序不知道真口令。HMAC 在这里直接用 node:crypto 算，不借被测的 proofHex。
   */
  async function fakeCompanion(endpoint: string, token: string, appProofToken = token): Promise<FakeCompanion> {
    const sockets: Socket[] = []
    const methods: string[][] = []
    const chunks: Buffer[] = []
    const hmac = (key: string, message: string): Buffer => createHmac('sha256', key).update(message, 'utf8').digest()
    const server = createServer((socket) => {
      sockets.push(socket)
      serverSockets.push(socket)
      socket.on('error', () => {})
      const seen: string[] = []
      methods.push(seen)
      let nonces: { host: string; app: string } | null = null
      let authenticated = false
      const reply = (id: unknown, result: unknown): void => {
        socket.write(encodeFrame({ jsonrpc: '2.0', id, result }))
      }
      const refuse = (id: unknown): void => {
        const data = { code: 'daybook/channel/unauthenticated' }
        socket.end(encodeFrame({ jsonrpc: '2.0', id, error: { code: RPC_ERROR.unauthenticated, message: data.code, data } }))
      }
      const decoder = new FrameDecoder({
        maxFrameBytes: 1024 * 1024,
        onFrame: (value) => {
          const message = value as { id?: number; method?: string; params?: Record<string, unknown> }
          seen.push(message.method ?? '(response)')
          if (authenticated) {
            if (message.method === 'ping') reply(message.id, {})
            return
          }
          const hostNonce = message.params?.hostNonce
          if (message.method === 'hello' && nonces === null && typeof hostNonce === 'string') {
            nonces = { host: hostNonce, app: randomBytes(32).toString('hex') }
            const appProof = hmac(appProofToken, appProofMessage(nonces.host, nonces.app)).toString('hex')
            reply(message.id, { protocol: 1, appVersion: '0.1.0', appBuild: 'b', instanceId: 'i', appNonce: nonces.app, appProof })
            return
          }
          const hostProof = message.params?.hostProof
          if (message.method === 'auth' && nonces !== null && typeof hostProof === 'string') {
            const expected = hmac(token, hostProofMessage(nonces.host, nonces.app))
            const actual = Buffer.from(hostProof, 'hex')
            if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
              authenticated = true
              reply(message.id, { hostId: 'h' })
              const both = { main: true, capture: true }
              const report = { dbVersion: 1, sqliteSelfCheck: true, windows: both, rendererReady: both, tray: true, captureShowMs: 12 }
              socket.write(encodeFrame({ jsonrpc: '2.0', method: 'smoke.report', params: report }))
              return
            }
          }
          if (message.id === undefined) socket.destroy()
          else refuse(message.id)
        },
      })
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        decoder.push(chunk)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => {
      server.listen(endpoint, resolve)
    })
    return { sockets, methods, received: () => Buffer.concat(chunks).toString('utf8') }
  }

  it('authenticates without sending the token, receives notifications and notices when the companion closes the connection', async () => {
    const endpoint = endpointFor(await newDir())
    const token = randomBytes(32).toString('hex')
    const companion = await fakeCompanion(endpoint, token)
    const host = await connectHost(endpoint)
    const report = nextNotification(host.peer, 'smoke.report')
    const { hello, auth } = await authenticate(host, token, HELLO)
    expect(hello.protocol).toBe(1)
    expect(hello.appNonce).toMatch(HEX_32_BYTES)
    expect(auth).toEqual({ hostId: 'h' })
    await expect(within(report, 2_000, 'smoke.report')).resolves.toMatchObject({ dbVersion: 1, sqliteSelfCheck: true, captureShowMs: 12 })
    await expect(host.peer.request('ping', {})).resolves.toEqual({})
    // design-spec 6、审查 SEC-01：口令从不上通道，hello 里也没有 token 字段。
    expect(companion.received()).not.toContain(token)
    expect(companion.received()).not.toContain('"token"')
    expect(companion.methods).toEqual([['hello', 'auth', 'ping']])
    for (const socket of companion.sockets) socket.destroy()
    await within(host.closed, 2_000, 'close')
    expect(host.isClosed).toBe(true)
    // 断开之后的请求立即失败，不用等超时。
    await expect(host.peer.request('ping', {})).rejects.toMatchObject({ rpcCode: RPC_ERROR.channelClosed })
    expect(host.rejectedFrames).toBe(0)
  })

  it('disconnects from a companion whose appProof does not match, without sending auth', async () => {
    const endpoint = endpointFor(await newDir())
    const token = randomBytes(32).toString('hex')
    const impostor = await fakeCompanion(endpoint, token, randomBytes(32).toString('hex'))
    const host = await connectHost(endpoint)
    const error = await authenticate(host, token, HELLO).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('appProof')
    await within(host.closed, 2_000, 'close after a wrong appProof')
    // 给对方一点时间：要是 Host 还是发了 auth，这时也该到了。
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(impostor.methods).toEqual([['hello']])
  })

  it('surfaces the unauthenticated reply to a wrong hostProof, followed by the close', async () => {
    const endpoint = endpointFor(await newDir())
    await fakeCompanion(endpoint, randomBytes(32).toString('hex'))
    const host = await connectHost(endpoint)
    const hostNonce = newNonce()
    const hello = await host.peer.request('hello', { ...HELLO, hostNonce })
    const wrongProof = proofHex(randomBytes(32).toString('hex'), hostProofMessage(hostNonce, hello.appNonce))
    const error = await host.peer.request('auth', { hostProof: wrongProof }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).rpcCode).toBe(RPC_ERROR.unauthenticated)
    expect((error as RpcError).info.code).toBe('daybook/channel/unauthenticated')
    await within(host.closed, 2_000, 'close after a wrong hostProof')
  })

  it('retries while nothing listens yet, then gives up', async () => {
    const endpoint = endpointFor(await newDir())
    const pending = connectHost(endpoint, 5_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    await fakeCompanion(endpoint, randomBytes(32).toString('hex'))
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
