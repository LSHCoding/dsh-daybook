// RuntimeManager 的单测（testing-plan 第 3 节 tests/companion/runtime.spec.ts，需求 A-06）。
// 改编自 dsh-promptx 的 tests/companion/runtime.spec.ts（同一维护者，MIT）：本地 HTTP 服务器扮演镜像和官方源，
// 覆盖校验、换源、续传、416、超量中止、崩溃残留、并发、跨进程锁、磁盘空间、取消和解压工具。
// 清理和删除时哪个版本「在用」，改由调用方的 isInUse 回调回答，用例相应改写。

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ELECTRON_VERSION } from '../../src/companion/electron-release.ts'
import { pidAlive } from '../../src/companion/process-utils.ts'
import {
  defaultExtractor,
  DELETE_REQUEST_FILE,
  executableSegments,
  requiredRuntimeFiles,
  RuntimeManager,
  runTool,
  type RuntimeLogger,
  type RuntimeManagerOptions,
  type RuntimeManagerTestOptions,
  type ToolRunner,
} from '../../src/companion/runtime.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import type { RuntimeStatus } from '../../src/shared/panel.ts'

type Source = 'mirror' | 'official'

const VERSION = '1.2.3'
const FILE = `electron-v${VERSION}-linux-x64.zip`
const PAYLOAD = randomBytes(256 * 1024 + 123)
const SHA256 = sha256(PAYLOAD)
const RELEASE = { version: VERSION, file: FILE, sha256: SHA256, size: PAYLOAD.length }
const INSTALL = `${VERSION}-linux-x64`

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

/**
 * Host 进程里任何未处理的 Promise 拒绝或未捕获的异常都会让整个 dsh 退出：测试期间出现一个就算失败。
 * 在其他钩子之前注册。vitest 的 after 钩子按注册的相反顺序执行，所以这里的检查排在文件自己的清理
 * （结束进程、关服务器）之后，清理过程中冒出来的问题也会被抓到。
 */
function failOnProcessProblems(): void {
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
  afterEach(() => {
    expect(problems.splice(0)).toEqual([])
  })
}

// ───────────────────────────── 本地 HTTP 服务器 ─────────────────────────────

interface Hit {
  source: Source
  range: string | null
}

type Behavior = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
type SyncBehavior = (req: IncomingMessage, res: ServerResponse) => void

interface TestServer {
  baseUrls: { mirror: string; official: string }
  hits: Hit[]
  behaviors: Partial<Record<Source, Behavior>>
  close(): Promise<void>
}

const servers: TestServer[] = []

async function startServer(behaviors: Partial<Record<Source, Behavior>>): Promise<TestServer> {
  const hits: Hit[] = []
  const state: TestServer = { baseUrls: { mirror: '', official: '' }, hits, behaviors, close: async () => {} }
  const server = createServer((req, res) => {
    const match = /^\/(mirror|official)\/v1\.2\.3\/(.+)$/.exec(req.url ?? '')
    if (match === null || match[2] !== FILE) {
      res.statusCode = 404
      res.end()
      return
    }
    const source = match[1] as Source
    hits.push({ source, range: req.headers.range ?? null })
    const behavior = state.behaviors[source] ?? notFound
    Promise.resolve(behavior(req, res)).catch(() => {
      res.destroy()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  state.baseUrls = { mirror: `http://127.0.0.1:${port}/mirror`, official: `http://127.0.0.1:${port}/official` }
  state.close = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }
  servers.push(state)
  return state
}

const notFound: Behavior = (_req, res) => {
  res.statusCode = 404
  res.end('not found')
}

/** 正常的下载源：按 Range 回 206，越界回 416。 */
function serve(payload: Uint8Array = PAYLOAD, options: { honorRange?: boolean } = {}): SyncBehavior {
  return (req, res) => {
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
    if (range !== null && options.honorRange !== false) {
      const start = Number(range[1])
      if (start >= payload.length) {
        res.writeHead(416, { 'content-range': `bytes */${payload.length}` })
        res.end()
        return
      }
      res.writeHead(206, { 'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`, 'content-length': String(payload.length - start) })
      res.end(payload.subarray(start))
      return
    }
    res.writeHead(200, { 'content-length': String(payload.length) })
    res.end(payload)
  }
}

/** 慢速下载源：分块发送，块与块之间停一会儿。 */
function serveSlowly(chunks: number, gapMs: number): Behavior {
  return async (_req, res) => {
    res.writeHead(200, { 'content-length': String(PAYLOAD.length) })
    const size = Math.ceil(PAYLOAD.length / chunks)
    for (let offset = 0; offset < PAYLOAD.length; offset += size) {
      if (res.destroyed) return
      res.write(PAYLOAD.subarray(offset, offset + size))
      await sleep(gapMs)
    }
    res.end()
  }
}

/** 先发一部分，然后再也不发（卡住）。 */
const stall: Behavior = (_req, res) => {
  res.writeHead(200, { 'content-length': String(PAYLOAD.length) })
  res.write(PAYLOAD.subarray(0, 1000))
}

/** 连响应头都不发。 */
const hang: Behavior = () => {}

function corrupt(): Uint8Array {
  const copy = Buffer.from(PAYLOAD)
  copy[copy.length - 1] = (copy[copy.length - 1]! + 1) % 256
  return copy
}

// ───────────────────────────── 运行时管理器 ─────────────────────────────

const roots: string[] = []
const managers: RuntimeManager[] = []
const sleepers: ChildProcess[] = []

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'daybook-runtime-'))
  roots.push(root)
  return root
}

interface Logged {
  logger: RuntimeLogger
  lines: string[]
}

function captureLogs(): Logged {
  const lines: string[] = []
  const push = (level: string) => (format: string, ...args: unknown[]) => {
    lines.push(`${level} ${format} ${args.map(String).join(' ')}`)
  }
  return { lines, logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') } }
}

/** Linux、Windows 发布包解压后除可执行文件外必须在的文件（dsh-promptx 审查 SEC-04 的清单）。 */
const LAYOUT_FILES = ['resources/default_app.asar', 'locales/en-US.pak', 'icudtl.dat', 'v8_context_snapshot.bin']

/** 按相对路径（`/` 分隔）在 dir 里放上文件，缺的目录一并建好。 */
async function writeFiles(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const path = join(dir, ...file.split('/'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'x')
  }
}

/** 假的解压：核对压缩包内容，然后在目标目录里放上可执行文件和清单里的文件。 */
async function fakeExtract(zip: string, dest: string): Promise<void> {
  const bytes = await readFile(zip)
  if (sha256(bytes) !== SHA256) throw new Error('not the expected archive')
  await writeFile(join(dest, 'electron'), '#!/bin/sh\n', { mode: 0o755 })
  await writeFiles(dest, LAYOUT_FILES)
}

/** 假的 macOS 解压：可执行文件、default_app.asar 和框架。links 为 false 时框架里的符号链接没有保留下来。 */
async function writeMacLayout(dest: string, links: boolean): Promise<void> {
  const contents = join(dest, 'Electron.app', 'Contents')
  await mkdir(join(contents, 'MacOS'), { recursive: true })
  await writeFile(join(contents, 'MacOS', 'Electron'), '#!/bin/sh\n', { mode: 0o755 })
  await writeFiles(contents, ['Resources/default_app.asar'])
  const framework = join(contents, 'Frameworks', 'Electron Framework.framework')
  await writeFiles(framework, ['Versions/A/Electron Framework', 'Versions/A/Resources/icudtl.dat'])
  if (!links) return
  await symlink('A', join(framework, 'Versions', 'Current'))
  await symlink('Versions/Current/Electron Framework', join(framework, 'Electron Framework'))
  await symlink('Versions/Current/Resources', join(framework, 'Resources'))
}

/** 只有存储（不压缩）条目的 zip，给真实的 unzip 解。条目名用 `/` 分隔，只用 ASCII。 */
function storedZip(files: Record<string, string>): Buffer {
  const records: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  const names = Object.keys(files)
  for (const name of names) {
    const data = Buffer.from(files[name]!)
    const nameBytes = Buffer.from(name)
    const crc = crc32(data)
    // 本地文件头：版本 2.0、不压缩、时间取 1980-01-01。
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    // 中央目录项：同样的字段，再加本地文件头的位置。
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    records.push(local, nameBytes, data)
    directory.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralBytes = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, centralBytes, end])
}

type ManagerOptions = Partial<RuntimeManagerOptions & RuntimeManagerTestOptions>

function createManager(root: string, server: TestServer | null, overrides: ManagerOptions = {}): RuntimeManager {
  const manager = new RuntimeManager({
    root,
    getSource: () => 'auto',
    platform: 'linux',
    arch: 'x64',
    baseUrls: server?.baseUrls ?? { mirror: 'http://127.0.0.1:9/mirror', official: 'http://127.0.0.1:9/official' },
    release: RELEASE,
    extract: fakeExtract,
    timeouts: { connectMs: 1_500, stallMs: 400 },
    requiredFreeBytes: 1,
    lockTimings: { pollMs: 40 },
    ...overrides,
  })
  managers.push(manager)
  return manager
}

function record(manager: RuntimeManager): RuntimeStatus[] {
  const seen: RuntimeStatus[] = []
  manager.onChange((status) => {
    seen.push(status)
  })
  return seen
}

/** 一个一直活着的进程（模拟另一个 dsh），测试结束时结束它。 */
function liveProcess(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  child.on('error', () => {})
  sleepers.push(child)
  return child.pid!
}

/** 一个已经退出的进程的 pid。 */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  child.on('error', () => {})
  const pid = child.pid!
  await new Promise<void>((resolve) => {
    child.on('exit', () => {
      resolve()
    })
  })
  await waitFor(() => !pidAlive(pid), 'dead pid')
  return pid
}

/** 模拟一个已经装好的版本目录。 */
async function fakeInstall(root: string, name: string): Promise<void> {
  await mkdir(join(root, name), { recursive: true })
  await writeFile(join(root, name, 'electron'), '#!/bin/sh\n', { mode: 0o755 })
  await writeFile(join(root, name, '.ready'), '{}\n')
}

async function writeLock(root: string, pid: number, ageMs: number): Promise<void> {
  await mkdir(join(root, '.lock'), { recursive: true })
  await writeFile(join(root, '.lock', 'pid'), `${pid}\n`)
  const when = new Date(Date.now() - ageMs)
  await utimes(join(root, '.lock'), when, when)
}

/** 删不掉的目录（removeTree 的替身）：模拟 Windows 上文件被占用。 */
async function busy(): Promise<never> {
  throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
}

failOnProcessProblems()

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose()
  for (const child of sleepers.splice(0)) child.kill('SIGKILL')
  await Promise.all(servers.splice(0).map(server => server.close()))
  await sleep(20)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

// ───────────────────────────── 测试 ─────────────────────────────

describe('RuntimeManager download and install', () => {
  it.skipIf(process.platform === 'win32')('keeps runtime directories and metadata private under umask 022', async () => {
    const umask = process.umask(0o022)
    try {
      const base = await newRoot()
      const home = join(base, 'daybook')
      const root = join(home, 'runtime')
      const server = await startServer({ mirror: serve() })
      const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777
      const observed: number[] = []
      const manager = createManager(root, server, {
        extract: async (zip, dest) => {
          for (const path of [home, root, join(root, 'downloads'), join(root, '.lock'), dest, zip, join(root, '.lock', 'pid')]) {
            observed.push(await mode(path))
          }
          await fakeExtract(zip, dest)
        },
      })
      const install = await manager.ensure()
      expect(observed).toEqual([0o700, 0o700, 0o700, 0o700, 0o700, 0o600, 0o600])
      expect(await mode(install.dir)).toBe(0o700)
      expect(await mode(join(install.dir, '.ready'))).toBe(0o600)
      expect(await mode(install.executable)).toBe(0o755)
    } finally {
      process.umask(umask)
    }
  })

  it('downloads from the mirror, verifies, extracts and marks the version ready', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    const seen = record(manager)
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root })
    const install = await manager.ensure()
    expect(install).toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
    expect(server.hits).toEqual([{ source: 'mirror', range: null }])
    const ready = JSON.parse(await readFile(join(root, INSTALL, '.ready'), 'utf8')) as Record<string, unknown>
    expect(ready).toMatchObject({ version: VERSION, sha256: SHA256 })
    expect(typeof ready.installedAt).toBe('string')
    // 装好之后压缩包删掉，锁放开，临时目录不留。
    expect(await readdir(join(root, 'downloads'))).toEqual([])
    expect(await exists(join(root, '.lock'))).toBe(false)
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
    expect(manager.status()).toEqual({ state: 'ready', version: VERSION, dir: root, source: 'mirror' })
    const states = seen.map(s => s.state)
    expect(states).toContain('downloading')
    expect(states).toContain('extracting')
    expect(states.at(-1)).toBe('ready')
    const progress = seen.filter(s => s.state === 'downloading')
    expect(progress.every(s => s.total === PAYLOAD.length && typeof s.received === 'number' && s.source === 'mirror')).toBe(true)
    // 再调一次：已装好，不发请求。
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
  })

  it('does not send a request when the abort lands after the lock is taken but before the transfer starts (the listener would never fire)', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const controller = new AbortController()
    // getSource 在拿到锁之后、挂中止监听之前被调用：在这里中止，正好落在窗口里
    const manager = createManager(root, server, {
      getSource: () => {
        controller.abort(new Error('stop'))
        return 'auto'
      },
    })
    await expect(manager.ensure(controller.signal)).rejects.toBeDefined()
    // 调用方的中止让 ensure() 先返回，后台任务随后放开锁
    await waitFor(() => !existsSync(join(root, '.lock')), 'lock released')
    expect(server.hits).toEqual([])
  })

  it('reports ready on construction when the version is already installed', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    expect(manager.status().state).toBe('ready')
    await expect(manager.ensure()).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
  })

  it('falls back to the official source when the mirror fails the checksum', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve(corrupt()), official: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger })
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
    expect(manager.status().source).toBe('official')
    expect(logs.lines.some(line => line.includes('daybook/runtime/checksum-mismatch'))).toBe(true)
  })

  it('falls back when the mirror answers 404', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: notFound, official: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
  })

  it('tries the mirror first and then the official source when no source getter is given', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: notFound, official: serve() })
    const manager = createManager(root, server, { getSource: undefined as never })
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
  })

  it('falls back when the mirror stalls after sending a few bytes, keeping them for resume', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: stall, official: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger })
    await manager.ensure()
    // 官方源从镜像留下的 1000 字节之后续传。
    expect(server.hits).toEqual([{ source: 'mirror', range: null }, { source: 'official', range: 'bytes=1000-' }])
    expect(logs.lines.some(line => line.includes('(stalled)'))).toBe(true)
  })

  it('falls back when the mirror does not answer within the connect timeout', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: hang, official: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger, timeouts: { connectMs: 300, stallMs: 400 } })
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
    expect(logs.lines.some(line => line.includes('(connect timeout)'))).toBe(true)
  })

  it('uses only the configured source', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: notFound, official: serve() })
    const mirrorOnly = createManager(root, server, { getSource: () => 'mirror' })
    await expect(mirrorOnly.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'HTTP 404' })
    expect(server.hits.map(h => h.source)).toEqual(['mirror'])
    expect(mirrorOnly.status()).toMatchObject({ state: 'failed', error: { code: 'daybook/runtime/download-failed', detail: 'HTTP 404' } })
    const officialOnly = createManager(root, server, { getSource: () => 'official' })
    await officialOnly.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
  })

  it('reads the source setting again on every download', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: notFound, official: serve() })
    let source: 'mirror' | 'official' = 'mirror'
    const manager = createManager(root, server, { getSource: () => source })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed' })
    // 配置页把下载源改成官方后「重试」：不用重建对象。
    source = 'official'
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
  })

  it('fails with the last error when every source fails, and retries on the next call', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: notFound, official: notFound })
    const manager = createManager(root, server)
    const error = await manager.ensure().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaybookError)
    expect((error as DaybookError).code).toBe('daybook/runtime/download-failed')
    expect(manager.status()).toMatchObject({ state: 'failed', error: { code: 'daybook/runtime/download-failed' } })
    expect(await exists(join(root, '.lock'))).toBe(false)
    // 「重试」：失败不是粘住的状态。
    server.behaviors.official = serve()
    await manager.ensure()
    expect(manager.status().state).toBe('ready')
  })

  it('shares one download between concurrent callers', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(4, 30) })
    const manager = createManager(root, server)
    const [a, b] = await Promise.all([manager.ensure(), manager.ensure()])
    expect(a).toEqual(b)
    expect(server.hits).toHaveLength(1)
  })

  it('does not start a second task when a status listener calls ensure() again', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    const nested: Array<Promise<unknown>> = []
    manager.onChange(() => {
      if (nested.length < 20) nested.push(manager.ensure())
    })
    await manager.ensure()
    await Promise.all(nested)
    expect(server.hits).toHaveLength(1)
  })

  it('throttles progress notifications to one per 250 ms', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(32, 25) })
    const manager = createManager(root, server)
    const seen = record(manager)
    const started = Date.now()
    await manager.ensure()
    const elapsed = Date.now() - started
    const progress = seen.filter(s => s.state === 'downloading' && typeof s.received === 'number')
    // 每 250 ms 最多一次，再加开始和结束各一次。
    expect(progress.length).toBeLessThanOrEqual(Math.ceil(elapsed / 250) + 3)
    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress.at(-1)?.received).toBe(PAYLOAD.length)
  })

  it('fails when the disk does not have enough free space, without downloading', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, { requiredFreeBytes: Number.MAX_SAFE_INTEGER })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/disk-space' })
    expect(manager.status()).toMatchObject({ state: 'failed', dir: root, error: { code: 'daybook/runtime/disk-space' } })
    expect(manager.status().error?.detail).toMatch(/^need \d+ MB, \d+ MB free$/)
    expect(server.hits).toHaveLength(0)
    expect(await exists(join(root, '.lock'))).toBe(false)
  })

  it('reports an unsupported platform', async () => {
    const root = await newRoot()
    const manager = createManager(root, null, { platform: 'freebsd', arch: 'x64' })
    // 不支持的平台没有对应的压缩包，测试替换的 release 也不用：版本报源码里固定的 Electron 版本。
    expect(manager.status()).toEqual({
      state: 'unsupported',
      version: ELECTRON_VERSION,
      dir: root,
      error: { code: 'daybook/runtime/unsupported', detail: 'freebsd-x64' },
    })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/unsupported' })
    const arch = createManager(root, null, { platform: 'darwin', arch: 'ia32' })
    expect(arch.status().state).toBe('unsupported')
  })

  it('uses the pinned release and platform layout by default', () => {
    const manager = createManager('/tmp/daybook-root', null, { platform: 'darwin', arch: 'arm64', release: undefined as never })
    expect(manager.status()).toEqual({ state: 'missing', version: ELECTRON_VERSION, dir: '/tmp/daybook-root' })
    expect(executableSegments('darwin')).toEqual(['Electron.app', 'Contents', 'MacOS', 'Electron'])
    expect(executableSegments('win32')).toEqual(['electron.exe'])
    expect(executableSegments('linux')).toEqual(['electron'])
  })
})

describe('RuntimeManager resume rules', () => {
  async function writePart(root: string, bytes: Uint8Array): Promise<string> {
    await mkdir(join(root, 'downloads'), { recursive: true })
    const part = join(root, 'downloads', `${FILE}.part`)
    await writeFile(part, bytes)
    return part
  }

  it.skipIf(process.platform === 'win32')('narrows permissions on an older partial download when resuming it', async () => {
    const root = await newRoot()
    const half = 100_000
    const part = await writePart(root, PAYLOAD.subarray(0, half))
    await chmod(part, 0o644)
    const server = await startServer({ mirror: serve() })
    let zipMode: number | undefined
    const manager = createManager(root, server, {
      extract: async (zip, dest) => {
        zipMode = (await stat(zip)).mode & 0o777
        await fakeExtract(zip, dest)
      },
    })
    await manager.ensure()
    expect(zipMode).toBe(0o600)
    expect(server.hits).toEqual([{ source: 'mirror', range: `bytes=${half}-` }])
  })

  it('resumes a partial download with Range when the 206 Content-Range matches', async () => {
    const root = await newRoot()
    const half = 100_000
    await writePart(root, PAYLOAD.subarray(0, half))
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    const seen = record(manager)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: `bytes=${half}-` }])
    expect(seen.find(s => s.state === 'downloading')?.received).toBe(half)
  })

  it('starts over when the server ignores Range and answers 200', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD.subarray(0, 50_000))
    const server = await startServer({ mirror: serve(PAYLOAD, { honorRange: false }) })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: 'bytes=50000-' }])
    expect(manager.status().state).toBe('ready')
  })

  it('truncates and downloads from the start when the Content-Range does not match', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD.subarray(0, 50_000))
    const wrongRange: Behavior = (req, res) => {
      if (req.headers.range !== undefined) {
        res.writeHead(206, { 'content-range': `bytes 0-${PAYLOAD.length - 1}/${PAYLOAD.length}`, 'content-length': String(PAYLOAD.length) })
        res.end(PAYLOAD)
        return
      }
      serve()(req, res)
    }
    const server = await startServer({ mirror: wrongRange })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: 'bytes=50000-' }, { source: 'mirror', range: null }])
    expect(manager.status().state).toBe('ready')
  })

  it('gives up on a source that keeps answering with a mismatched Content-Range', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD.subarray(0, 50_000))
    // 不管有没有 Range 都回一个对不上的 206：从头再要一次也不行，就换源。
    const alwaysWrong: Behavior = (_req, res) => {
      res.writeHead(206, { 'content-range': `bytes 7-${PAYLOAD.length - 1}/${PAYLOAD.length}`, 'content-length': String(PAYLOAD.length - 7) })
      res.end(PAYLOAD.subarray(7))
    }
    const server = await startServer({ mirror: alwaysWrong, official: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger })
    await manager.ensure()
    expect(server.hits).toEqual([
      { source: 'mirror', range: 'bytes=50000-' },
      { source: 'mirror', range: null },
      { source: 'official', range: null },
    ])
    expect(logs.lines.some(line => line.includes('the server keeps rejecting the byte range'))).toBe(true)
  })

  it('verifies a complete .part instead of asking for a range the server would answer with 416', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD)
    // serve() 对越界的 Range 回 416；已经完整的 .part 不发请求，直接校验后安装（dsh-promptx 审查 S09a）。
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([])
    expect(manager.status().state).toBe('ready')
  })

  it('deletes a complete but corrupt .part and downloads it again', async () => {
    const root = await newRoot()
    await writePart(root, corrupt())
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: null }])
    expect(manager.status()).toMatchObject({ state: 'ready', source: 'mirror' })
  })

  it('deletes a .part larger than expected and downloads from the start', async () => {
    const root = await newRoot()
    await writePart(root, Buffer.concat([PAYLOAD, Buffer.from('extra')]))
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: null }])
  })

  it('verifies the .part on 416 and starts over when it does not match', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD.subarray(0, 70_000))
    const rangeNotSatisfiable: Behavior = (req, res) => {
      if (req.headers.range !== undefined) {
        res.writeHead(416, { 'content-range': `bytes */${PAYLOAD.length}` })
        res.end()
        return
      }
      serve()(req, res)
    }
    const server = await startServer({ mirror: rangeNotSatisfiable })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: 'bytes=70000-' }, { source: 'mirror', range: null }])
  })

  it('re-downloads once from scratch on the same source when a resumed file fails verification', async () => {
    const root = await newRoot()
    // 留下的前半段是坏的：续传接得上，但整体校验不通过。
    await writePart(root, randomBytes(60_000))
    const server = await startServer({ mirror: serve(), official: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toEqual([{ source: 'mirror', range: 'bytes=60000-' }, { source: 'mirror', range: null }])
    expect(manager.status()).toMatchObject({ state: 'ready', source: 'mirror' })
  })

  it('aborts a stream that sends more bytes than expected and never writes past the expected size', async () => {
    const root = await newRoot()
    const oversize: Behavior = (_req, res) => {
      // 分块传输（没有 Content-Length），发的比预期多。
      res.writeHead(200, { 'transfer-encoding': 'chunked' })
      res.write(PAYLOAD)
      res.end(randomBytes(4_096))
    }
    const server = await startServer({ mirror: oversize, official: oversize })
    const manager = createManager(root, server)
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/size-mismatch' })
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
    // 不可信的字节连同 .part 一起删掉。
    expect(await exists(join(root, 'downloads', `${FILE}.part`))).toBe(false)
    server.behaviors.official = serve()
    await manager.ensure()
    expect(manager.status()).toMatchObject({ state: 'ready', source: 'official' })
  })

  it('keeps the existing .part when a source announces the wrong length, and resumes from the next source', async () => {
    const root = await newRoot()
    await writePart(root, PAYLOAD.subarray(0, 40_000))
    const wrongLength: Behavior = (_req, res) => {
      res.writeHead(206, { 'content-range': `bytes 40000-${PAYLOAD.length - 1}/${PAYLOAD.length}`, 'content-length': '5' })
      res.end('12345')
    }
    const server = await startServer({ mirror: wrongLength, official: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    // 长度不对时还没写任何字节，镜像之前留下的 40000 字节照样给官方源续传。
    expect(server.hits).toEqual([{ source: 'mirror', range: 'bytes=40000-' }, { source: 'official', range: 'bytes=40000-' }])
    expect(manager.status()).toMatchObject({ state: 'ready', source: 'official' })
  })

  it('rejects a Content-Length that does not match the expected size', async () => {
    const root = await newRoot()
    const wrongLength: Behavior = (_req, res) => {
      res.writeHead(200, { 'content-length': String(PAYLOAD.length + 10) })
      res.end(Buffer.concat([PAYLOAD, Buffer.alloc(10)]))
    }
    const server = await startServer({ mirror: wrongLength, official: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger })
    await manager.ensure()
    expect(server.hits.map(h => h.source)).toEqual(['mirror', 'official'])
    expect(logs.lines.some(line => line.includes('daybook/runtime/size-mismatch'))).toBe(true)
  })
})

describe('RuntimeManager installation state', () => {
  it('moves a crash-left version directory without .ready out of the way', async () => {
    const root = await newRoot()
    await mkdir(join(root, INSTALL, 'half-extracted'), { recursive: true })
    await writeFile(join(root, INSTALL, 'half-extracted', 'file'), 'x')
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    // 只剩新解压的内容（假解压放的可执行文件和清单里的文件），崩溃留下的 half-extracted 不在了。
    expect((await readdir(join(root, INSTALL))).sort()).toEqual(['.ready', 'electron', 'icudtl.dat', 'locales', 'resources', 'v8_context_snapshot.bin'])
    expect((await readdir(root)).filter(name => name.startsWith('trash-') || name.startsWith('staging-'))).toEqual([])
  })

  it('does not move a crash-left version directory that the companion still uses', async () => {
    const root = await newRoot()
    await mkdir(join(root, INSTALL, 'half-extracted'), { recursive: true })
    await writeFile(join(root, INSTALL, 'half-extracted', 'file'), 'x')
    const server = await startServer({ mirror: serve() })
    let inUse = true
    const manager = createManager(root, server, { isInUse: name => inUse && name === INSTALL })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/in-use' })
    expect(manager.status()).toMatchObject({ state: 'failed', error: { code: 'daybook/runtime/in-use' } })
    // 正在用的目录原样留着；解压出来的东西删掉，校验过的压缩包留给重试。
    expect(await readdir(join(root, INSTALL))).toEqual(['half-extracted'])
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
    expect(await exists(join(root, 'downloads', `${FILE}.part`))).toBe(true)
    // 小程序退出后重试：直接用留下的压缩包，不再下载。
    inUse = false
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
    expect(await exists(join(root, INSTALL, 'half-extracted'))).toBe(false)
  })

  it('downloads again when the executable disappeared after .ready was written', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await rm(join(root, INSTALL, 'electron'))
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    expect(manager.status().state).toBe('missing')
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(await exists(join(root, INSTALL, 'electron'))).toBe(true)
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('downloads again when the executable is no longer executable', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await chmod(join(root, INSTALL, 'electron'), 0o644)
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
  })

  it('fails with extract-failed and removes the staging directory when extraction fails', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, {
      extract: async () => {
        throw new Error('ditto: Couldn\'t read PKZip signature')
      },
    })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/extract-failed' })
    expect(manager.status().error).toEqual({ code: 'daybook/runtime/extract-failed', detail: 'ditto: Couldn\'t read PKZip signature' })
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
    expect(await exists(join(root, INSTALL))).toBe(false)
    // 下载下来的压缩包没问题，留着：重试时不用再下。
    expect(await exists(join(root, 'downloads', `${FILE}.part`))).toBe(true)
  })

  it('fails when the archive has no Electron executable', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, { extract: async () => {} })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/extract-failed', detail: 'the archive has no Electron executable' })
  })

  // dsh-promptx 审查 SEC-04：解压工具被环境变量改了行为（unzip 读到 UNZIP=-j 把目录拍平、UNZIP=-LL 把文件名改成小写）时，
  // 可执行文件还在。只核对它会把坏掉的目录标成就绪，而运行时目录是同一个 DSH_HOME 的所有 dsh 进程共用的。
  it('rejects a flattened extraction even though the executable is there, and never marks it ready', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, {
      extract: async (_zip, dest) => {
        await writeFile(join(dest, 'electron'), '#!/bin/sh\n', { mode: 0o755 })
        await writeFiles(dest, LAYOUT_FILES.map(file => file.split('/').at(-1)!))
      },
    })
    const failure = { code: 'daybook/runtime/extract-failed', detail: 'missing resources/default_app.asar' }
    await expect(manager.ensure()).rejects.toMatchObject(failure)
    expect(manager.status()).toMatchObject({ state: 'failed', error: failure })
    expect(await exists(join(root, INSTALL))).toBe(false)
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
    // 压缩包本身通过了校验，留着：环境修好后重试不用再下载。
    expect(await exists(join(root, 'downloads', `${FILE}.part`))).toBe(true)
  })

  it.each(LAYOUT_FILES)('rejects an extraction that lacks %s', async (missing) => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, {
      extract: async (_zip, dest) => {
        await writeFile(join(dest, 'electron'), '#!/bin/sh\n', { mode: 0o755 })
        await writeFiles(dest, LAYOUT_FILES.filter(file => file !== missing))
      },
    })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/extract-failed', detail: `missing ${missing}` })
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(false)
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
  })

  // Windows 上建符号链接要额外权限，这条只在 macOS、Linux 上跑。
  it.runIf(process.platform !== 'win32')('follows the framework symlinks when checking a macOS extraction', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    let links = false
    const manager = createManager(root, server, {
      platform: 'darwin',
      arch: 'arm64',
      extract: async (_zip, dest) => {
        await writeMacLayout(dest, links)
      },
    })
    // 不保留符号链接的解压方式：框架本体只在 Versions/A 里，Electron 按框架的顶层路径找不到它。
    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'daybook/runtime/extract-failed',
      detail: 'missing Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework',
    })
    links = true
    const dir = join(root, `${VERSION}-darwin-arm64`)
    await expect(manager.ensure()).resolves.toEqual({ executable: join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron'), dir })
    expect(await exists(join(dir, '.ready'))).toBe(true)
    // 第二次直接用留下的压缩包，不再下载。
    expect(server.hits).toHaveLength(1)
  })

  it('lists the files each platform\'s archive must contain besides the executable', () => {
    expect(requiredRuntimeFiles('linux')).toEqual(LAYOUT_FILES)
    expect(requiredRuntimeFiles('win32')).toEqual(LAYOUT_FILES)
    expect(requiredRuntimeFiles('darwin')).toEqual([
      'Electron.app/Contents/Resources/default_app.asar',
      'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework',
      'Electron.app/Contents/Frameworks/Electron Framework.framework/Resources/icudtl.dat',
    ])
  })
})

describe('RuntimeManager cross-process lock', () => {
  it('waits for a live holder with a fresh heartbeat, even when it has held the lock for over 30 minutes', async () => {
    const root = await newRoot()
    const holder = liveProcess()
    await writeLock(root, holder, 0)
    // 锁是 31 分钟前建的（pid 文件很旧），但持有者一直在刷新心跳：不能被抢（dsh-promptx 审查 S08）。
    const old = new Date(Date.now() - 31 * 60_000)
    await utimes(join(root, '.lock', 'pid'), old, old)
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    const seen = record(manager)
    const pending = manager.ensure()
    await waitFor(() => manager.status().state === 'downloading', 'waiting state')
    // 等锁时：downloading，没有进度数字，也没有错误。
    expect(manager.status()).toEqual({ state: 'downloading', version: VERSION, dir: root })
    for (let i = 0; i < 5; i++) {
      await sleep(60)
      const now = new Date()
      await utimes(join(root, '.lock'), now, now)
    }
    expect(await readFile(join(root, '.lock', 'pid'), 'utf8')).toBe(`${holder}\n`)
    // 持有者装好了，放开锁：等待的一方直接用，不再下载。
    await fakeInstall(root, INSTALL)
    await rm(join(root, '.lock'), { recursive: true, force: true })
    await expect(pending).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
    expect(server.hits).toHaveLength(0)
    expect(seen.at(-1)?.state).toBe('ready')
  })

  it('takes over a lock whose heartbeat is older than five minutes even if the pid is alive', async () => {
    const root = await newRoot()
    await writeLock(root, liveProcess(), 6 * 60_000)
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(await exists(join(root, '.lock'))).toBe(false)
  })

  it('takes over a lock whose holder exited', async () => {
    const root = await newRoot()
    await writeLock(root, await deadPid(), 0)
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
  })

  it('refreshes the lock heartbeat while downloading and releases the lock afterwards', async () => {
    const root = await newRoot()
    // 下载要比下面的心跳检查活得久：10 块 × 60 ms 只有 0.6 秒，机器负载高时下载先结束、锁目录已删，stat 就失败了。
    const server = await startServer({ mirror: serveSlowly(40, 60) })
    const manager = createManager(root, server, { lockTimings: { heartbeatMs: 50, pollMs: 40 } })
    const pending = manager.ensure()
    // 等 pid 文件有了内容：持有者先建文件再写，负载高时 exists 成立的那一刻读到的可能还是空的。
    const pidFile = join(root, '.lock', 'pid')
    await waitFor(async () => (await readFile(pidFile, 'utf8').catch(() => '')) !== '', 'lock')
    expect(await readFile(pidFile, 'utf8')).toBe(`${process.pid}\n`)
    const old = new Date(Date.now() - 60_000)
    await utimes(join(root, '.lock'), old, old)
    await waitFor(async () => (await stat(join(root, '.lock'))).mtimeMs > Date.now() - 10_000, 'heartbeat refresh')
    await pending
    expect(await exists(join(root, '.lock'))).toBe(false)
  })

  /** 下载到一半时锁被另一个进程接管（本进程停住超过 5 分钟，例如电脑睡眠）：本进程停下，回去等它装好。 */
  async function expectWaitForNewHolder(takeOver: (root: string, holder: number) => Promise<void>): Promise<void> {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(20, 60) })
    const manager = createManager(root, server, { lockTimings: { heartbeatMs: 50, pollMs: 40 } })
    const seen = record(manager)
    const pending = manager.ensure()
    await waitFor(() => (manager.status().received ?? 0) > 0, 'download started')
    const holder = liveProcess()
    await takeOver(root, holder)
    await waitFor(() => manager.status().state === 'downloading' && manager.status().received === undefined, 'waiting for the new holder')
    expect(manager.status().error).toBeUndefined()
    // 别人的锁不能删，也不能再往 .part 里写。
    expect(await readFile(join(root, '.lock', 'pid'), 'utf8')).toBe(`${holder}\n`)
    const requests = server.hits.length
    await sleep(200)
    expect(server.hits).toHaveLength(requests)
    // 接管的进程装好、放开锁：本进程直接用它装好的版本，不算失败。
    await fakeInstall(root, INSTALL)
    await rm(join(root, '.lock'), { recursive: true, force: true })
    await expect(pending).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
    expect(server.hits).toHaveLength(requests)
    expect(seen.some(status => status.state === 'failed')).toBe(false)
    expect(manager.status().state).toBe('ready')
  }

  it('goes back to waiting when another process replaced the lock directory', async () => {
    await expectWaitForNewHolder(async (root, holder) => {
      // 先在旁边建好新锁再换上去，删和改名之间只隔两个系统调用。
      const next = join(root, 'next-lock')
      await mkdir(next)
      await writeFile(join(next, 'pid'), `${holder}\n`)
      await rm(join(root, '.lock'), { recursive: true, force: true })
      await rename(next, join(root, '.lock'))
    })
  })

  it('notices a takeover that reused the lock directory (pid rewritten in place)', async () => {
    // 有的文件系统会立刻复用刚释放的 inode：新锁目录和旧的 inode 相同，只有 pid 文件能看出换了持有者。
    await expectWaitForNewHolder(async (root, holder) => {
      await writeFile(join(root, '.lock', 'pid'), `${holder}\n`)
    })
  })
})

describe('RuntimeManager cleanup and removal', () => {
  it('cleans up unused versions after installing but keeps the version the companion uses', async () => {
    const root = await newRoot()
    const live = liveProcess()
    const dead = await deadPid()
    await fakeInstall(root, '0.9.0-linux-x64')
    await fakeInstall(root, '0.8.0-linux-x64')
    await fakeInstall(root, '0.7.0-linux-x64')
    await mkdir(join(root, 'trash-99999'), { recursive: true })
    await mkdir(join(root, `staging-${dead}`), { recursive: true })
    await mkdir(join(root, `staging-${live}`), { recursive: true })
    await mkdir(join(root, 'downloads'), { recursive: true })
    await writeFile(join(root, 'downloads', 'electron-v0.9.0-linux-x64.zip.part'), 'old')
    await mkdir(join(root, 'unrelated'), { recursive: true })
    const server = await startServer({ mirror: serve() })
    const asked: string[] = []
    const manager = createManager(root, server, {
      isInUse: (name) => {
        asked.push(name)
        return name === '0.9.0-linux-x64'
      },
    })
    await manager.ensure()
    expect((await readdir(root)).sort()).toEqual([INSTALL, '0.9.0-linux-x64', 'downloads', `staging-${live}`, 'unrelated'].sort())
    expect(await readdir(join(root, 'downloads'))).toEqual([])
    // 只问其他版本目录：当前版本总是留着，非版本目录按残留规则处理。
    expect(asked.sort()).toEqual(['0.7.0-linux-x64', '0.8.0-linux-x64', '0.9.0-linux-x64'])
  })

  it('keeps a version when isInUse throws or rejects', async () => {
    const root = await newRoot()
    await fakeInstall(root, '0.8.0-linux-x64')
    await fakeInstall(root, '0.7.0-linux-x64')
    await fakeInstall(root, '0.6.0-linux-x64')
    const server = await startServer({ mirror: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, {
      logger: logs.logger,
      isInUse: (name) => {
        if (name === '0.8.0-linux-x64') throw new Error('cannot read the discovery file')
        if (name === '0.7.0-linux-x64') return Promise.reject(new Error('ps failed'))
        return Promise.resolve(false)
      },
    })
    await manager.ensure()
    expect((await readdir(root)).filter(name => name.endsWith('-linux-x64')).sort()).toEqual(['0.7.0-linux-x64', '0.8.0-linux-x64', INSTALL])
    expect(logs.lines.filter(line => line.includes('cannot tell whether'))).toHaveLength(2)
  })

  it('does not clean up when the runtime was already installed', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await fakeInstall(root, '0.9.0-linux-x64')
    const manager = createManager(root, null)
    await manager.ensure()
    expect(await exists(join(root, '0.9.0-linux-x64'))).toBe(true)
  })

  it('removes every version the companion does not use, reports the rest and pauses downloading', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await fakeInstall(root, '0.9.0-linux-x64')
    await fakeInstall(root, '0.8.0-linux-x64')
    await mkdir(join(root, 'trash-12345'), { recursive: true })
    await mkdir(join(root, 'downloads'), { recursive: true })
    await writeFile(join(root, 'downloads', `${FILE}.part`), 'partial')
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server, { isInUse: async name => name === '0.9.0-linux-x64' })
    await manager.ensure()
    const seen = record(manager)
    const result = await manager.remove()
    expect(result.removed.sort()).toEqual(['0.8.0-linux-x64', INSTALL].sort())
    expect(result.kept).toEqual(['0.9.0-linux-x64'])
    expect(await readdir(root)).toEqual(['0.9.0-linux-x64'])
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true, inUse: ['0.9.0-linux-x64'] })
    expect(seen.at(-1)?.paused).toBe(true)
    // 暂停期间不自动下载。
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'paused' })
    expect(manager.status()).toMatchObject({ state: 'missing', paused: true })
    expect(server.hits).toHaveLength(0)
    // 用户点「下载」：解除暂停，重新下载。
    manager.resume()
    expect(manager.status().paused).toBeUndefined()
    expect(manager.status().inUse).toBeUndefined()
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(manager.status().state).toBe('ready')
  })

  it('keeps the current version when the companion still uses it, and reports it as ready', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null, { isInUse: name => name === INSTALL })
    const result = await manager.remove()
    expect(result).toEqual({ removed: [], kept: [INSTALL] })
    expect(manager.status()).toEqual({ state: 'ready', version: VERSION, dir: root, paused: true, inUse: [INSTALL] })
    // 它确实还能用：暂停只管下载，ensure() 直接返回留下的版本。
    await expect(manager.ensure()).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
  })

  it('removes everything when nobody uses the runtime, including a delete request', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    // 全量清除时连着的 Host 收到 bye 后调 remove()：小程序先写了待删标记，删完要一并清掉，下次启动才不会再删一次。
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    const manager = createManager(root, null)
    expect(await manager.remove()).toEqual({ removed: [INSTALL], kept: [] })
    expect(await readdir(root)).toEqual([])
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true })
  })

  it('stops an in-flight download before removing', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(50, 40) })
    const manager = createManager(root, server)
    const pending = manager.ensure().catch((e: unknown) => e)
    await waitFor(() => manager.status().received !== undefined && manager.status().received! > 0, 'download started')
    const result = await manager.remove()
    expect(result).toEqual({ removed: [], kept: [] })
    expect(await pending).toBeInstanceOf(Error)
    expect(await exists(join(root, 'downloads'))).toBe(false)
    expect(await exists(join(root, '.lock'))).toBe(false)
    expect(manager.status()).toMatchObject({ state: 'missing', paused: true })
  })

  it('refuses to remove while another process holds the download lock', async () => {
    const root = await newRoot()
    await writeLock(root, liveProcess(), 0)
    const manager = createManager(root, null, { lockTimings: { pollMs: 20, removeWaitMs: 200 } })
    await expect(manager.remove()).rejects.toMatchObject({ code: 'daybook/runtime/locked' })
    expect(await exists(join(root, '.lock', 'pid'))).toBe(true)
  })

  it('stops waiting for the lock when disposed during remove(), and refuses later calls', async () => {
    const root = await newRoot()
    await writeLock(root, liveProcess(), 0)
    const manager = createManager(root, null, { lockTimings: { pollMs: 20, removeWaitMs: 10_000 } })
    const removing = manager.remove()
    await sleep(60)
    const started = Date.now()
    manager.dispose()
    await expect(removing).rejects.toBeInstanceOf(Error)
    expect(Date.now() - started).toBeLessThan(1_000)
    await expect(manager.remove()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'disposed' })
    // 别人的锁原样留着。
    expect(await exists(join(root, '.lock', 'pid'))).toBe(true)
  })

  it('deletes .ready before the version directory, so a removal that fails half way never leaves a ready runtime', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const server = await startServer({ mirror: serve() })
    const readyWhileRemoving: boolean[] = []
    const manager = createManager(root, server, {
      // 模拟 Windows 上文件被占用：目录里一个文件也删不掉。递归删除失败时哪些文件已经删掉取决于 Node 的实现。
      removeTree: async (path) => {
        readyWhileRemoving.push(await exists(join(path, '.ready')))
        await busy()
      },
    })
    expect(manager.status().state).toBe('ready')
    await expect(manager.remove()).rejects.toMatchObject({ code: 'daybook/runtime/in-use' })
    expect(readyWhileRemoving).toEqual([false])
    // 可执行文件还在，但没有 .ready 就不算装好：不报 ready，也不会被交出去。
    expect(await exists(join(root, INSTALL, 'electron'))).toBe(true)
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true })
    // 用户点「下载」：删到一半的目录先被挪开，再装一份完整的。
    manager.resume()
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(manager.status().state).toBe('ready')
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports directories that file permissions keep from being deleted, and still clears the delete request',
    async () => {
      const root = await newRoot()
      await fakeInstall(root, INSTALL)
      // 删不掉的子目录：目录本身只读时里面的文件删不掉（Windows 不按这个权限位，root 不受它限制，这两种情况跳过）。
      const locked = [join(root, INSTALL, 'locales'), join(root, 'downloads', 'locked')]
      for (const dir of locked) {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'file'), 'x')
        await chmod(dir, 0o500)
      }
      await writeFile(join(root, DELETE_REQUEST_FILE), '')
      const manager = createManager(root, null)
      try {
        await expect(manager.remove()).rejects.toMatchObject({ code: 'daybook/runtime/in-use' })
        expect(await exists(join(root, INSTALL, '.ready'))).toBe(false)
        expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true })
        // 这一轮删除已经做过：标记照样删掉，用户点「下载」之后不会再被删一次。
        expect(await exists(join(root, DELETE_REQUEST_FILE))).toBe(false)
      } finally {
        for (const dir of locked) await chmod(dir, 0o755)
      }
    },
  )

  it('deletes .ready first when cleaning up an old version, and only logs a directory it cannot remove', async () => {
    const root = await newRoot()
    await fakeInstall(root, '0.9.0-linux-x64')
    const server = await startServer({ mirror: serve() })
    const logs = captureLogs()
    const manager = createManager(root, server, { logger: logs.logger, removeTree: busy })
    await manager.ensure()
    expect(manager.status().state).toBe('ready')
    // 别的 profile 里的旧版插件可能还按 0.9.0 找运行时：删到一半的目录不能还带着 .ready。
    expect(await exists(join(root, '0.9.0-linux-x64', '.ready'))).toBe(false)
    expect(await exists(join(root, '0.9.0-linux-x64', 'electron'))).toBe(true)
    expect(logs.lines.some(line => line.startsWith('warn runtime: cannot remove') && line.includes('0.9.0-linux-x64'))).toBe(true)
  })
})

describe('RuntimeManager delete request', () => {
  it('removes the runtime and pauses before handing it out when the companion left a delete request', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await fakeInstall(root, '0.9.0-linux-x64')
    await mkdir(join(root, 'downloads'), { recursive: true })
    await writeFile(join(root, 'downloads', `${FILE}.part`), 'partial')
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    // 构造时只看 .ready：标记要等 ensure() 处理。
    expect(manager.status().state).toBe('ready')
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'paused' })
    expect(await readdir(root)).toEqual([])
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true })
    expect(server.hits).toHaveLength(0)
    // 标记已经处理掉：用户点「下载」后正常下载，之后也不会再删。
    manager.resume()
    await manager.ensure()
    expect(server.hits).toHaveLength(1)
    expect(manager.status().state).toBe('ready')
    await manager.ensure()
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
  })

  it('keeps the version the running companion uses when honoring a delete request', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    const manager = createManager(root, null, { isInUse: name => name === INSTALL })
    // 和 remove() 一样：在用的版本留下，它确实还能用，ensure() 照样返回它。
    await expect(manager.ensure()).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
    expect(await exists(join(root, DELETE_REQUEST_FILE))).toBe(false)
    expect(manager.status()).toEqual({ state: 'ready', version: VERSION, dir: root, paused: true, inUse: [INSTALL] })
  })

  it('looks for a delete request on every ensure(), not only the first', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    await manager.ensure()
    // 小程序运行期间做了全量清除、当时没有 Host 连着；之后启动器要重新启动小程序。
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'paused' })
    expect(await readdir(root)).toEqual([])
  })

  it('leaves the delete request in place when another process keeps the download lock', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    await writeLock(root, liveProcess(), 0)
    const manager = createManager(root, null, { lockTimings: { pollMs: 20, removeWaitMs: 200 } })
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/locked' })
    // 没删成：标记留着下次再处理，期间也不把运行时交出去。
    expect(await exists(join(root, DELETE_REQUEST_FILE))).toBe(true)
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
    expect(manager.status()).toMatchObject({ state: 'failed', paused: true, error: { code: 'daybook/runtime/locked' } })
  })
})

describe('RuntimeManager refresh', () => {
  it('follows the disk when another Host or the companion removed or reinstalled the runtime (review #148)', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    const seen: string[] = []
    manager.onChange(status => seen.push(status.state))
    expect(manager.status().state).toBe('ready')
    await rm(join(root, INSTALL), { recursive: true, force: true })
    // 没刷新时状态还是旧的
    expect(manager.status().state).toBe('ready')
    manager.refresh()
    expect(manager.status().state).toBe('missing')
    expect(seen).toEqual(['missing'])
    manager.refresh()
    expect(seen).toEqual(['missing'])
    await fakeInstall(root, INSTALL)
    manager.refresh()
    expect(manager.status().state).toBe('ready')
    expect(seen).toEqual(['missing', 'ready'])
  })

  it('does not touch the state while a task is running', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(50, 40) })
    const manager = createManager(root, server)
    const pending = manager.ensure().catch((e: unknown) => e)
    await waitFor(() => manager.status().state === 'downloading', 'downloading')
    manager.refresh()
    expect(manager.status().state).toBe('downloading')
    manager.dispose()
    await pending
  })

  it('removes the runtime for a delete request it finds (Windows leaves the marker), then shows it as removed and paused', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    expect(manager.status().state).toBe('ready')
    // 小程序删不掉自己正在用的运行时，只写了标记；它退出后没有 Host 连着，没人处理
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    manager.refresh()
    await waitFor(() => manager.status().state === 'missing', 'removed by the delete request')
    expect(manager.status()).toEqual({ state: 'missing', version: VERSION, dir: root, paused: true })
    expect(await readdir(root)).toEqual([])
    // 之后点「下载」不会再被标记拦住
    await expect(manager.ensure()).rejects.toMatchObject({ detail: 'paused' })
  })

  it('leaves the delete request alone while the companion still uses the version', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    await writeFile(join(root, DELETE_REQUEST_FILE), '')
    let inUse = true
    const manager = createManager(root, null, { isInUse: name => inUse && name === INSTALL })
    manager.refresh()
    await sleep(100)
    // 小程序还在退出：标记留着，状态不变，不会连标记一起消耗掉
    expect(await exists(join(root, DELETE_REQUEST_FILE))).toBe(true)
    expect(manager.status().state).toBe('ready')
    inUse = false
    manager.refresh()
    await waitFor(() => manager.status().state === 'missing', 'removed after the companion left')
    expect(await exists(join(root, DELETE_REQUEST_FILE))).toBe(false)
  })
})

describe('RuntimeManager cancellation', () => {
  it('stops the download when the only caller aborts, and resumes later', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(40, 40) })
    const manager = createManager(root, server)
    const controller = new AbortController()
    const pending = manager.ensure(controller.signal)
    await waitFor(() => manager.status().received !== undefined && manager.status().received! > 0, 'download started')
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await waitFor(() => manager.status().state === 'missing', 'missing')
    await waitFor(async () => !(await exists(join(root, '.lock'))), 'lock released')
    const part = await stat(join(root, 'downloads', `${FILE}.part`))
    expect(part.size).toBeGreaterThan(0)
    server.behaviors.mirror = serve()
    await manager.ensure()
    expect(server.hits.at(-1)?.range).toBe(`bytes=${part.size}-`)
  })

  it('starts a fresh task for a caller that arrives while an aborted one is still winding down', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(40, 40) })
    const manager = createManager(root, server)
    const controller = new AbortController()
    const first = manager.ensure(controller.signal)
    await waitFor(() => (manager.status().received ?? 0) > 0, 'download started')
    controller.abort()
    // 第一个任务还在收尾（关 .part、放锁）时来了新的调用方：它不能收到别人的中止，而是排在后面重新开始。
    server.behaviors.mirror = serve()
    const second = manager.ensure()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(second).resolves.toEqual({ executable: join(root, INSTALL, 'electron'), dir: join(root, INSTALL) })
    expect(manager.status().state).toBe('ready')
    // 第二次从第一次留下的字节续传。
    expect(server.hits.at(-1)?.range).toMatch(/^bytes=\d+-$/)
  })

  it('keeps downloading for other callers when one caller aborts', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(10, 30) })
    const manager = createManager(root, server)
    const controller = new AbortController()
    const first = manager.ensure(controller.signal)
    const second = manager.ensure()
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(second).resolves.toMatchObject({ dir: join(root, INSTALL) })
    expect(server.hits).toHaveLength(1)
  })

  it('rejects immediately for an already aborted signal', async () => {
    const root = await newRoot()
    const manager = createManager(root, null)
    await expect(manager.ensure(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('aborts in-flight work and releases the lock on dispose', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serveSlowly(50, 40) })
    const manager = createManager(root, server)
    const pending = manager.ensure()
    await waitFor(() => manager.status().received !== undefined && manager.status().received! > 0, 'download started')
    manager.dispose()
    expect(await exists(join(root, '.lock'))).toBe(false)
    await expect(pending).rejects.toBeInstanceOf(Error)
    await expect(manager.ensure()).rejects.toMatchObject({ code: 'daybook/runtime/download-failed', detail: 'disposed' })
  })

  it('cleans up when disposed during extraction', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    let extracting = false
    const manager = createManager(root, server, {
      extract: async (zip, dest) => {
        extracting = true
        await sleep(300)
        await fakeExtract(zip, dest)
      },
    })
    const pending = manager.ensure()
    await waitFor(() => extracting, 'extracting')
    expect(manager.status().state).toBe('extracting')
    manager.dispose()
    expect(await exists(join(root, '.lock'))).toBe(false)
    await expect(pending).rejects.toBeInstanceOf(Error)
    // 解压被放弃：临时目录删掉，版本目录不出现，也就不会被当成装好了。
    expect(await exists(join(root, `staging-${process.pid}`))).toBe(false)
    expect(await exists(join(root, INSTALL))).toBe(false)
  })

  it('passes the abort signal to a custom extractor', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    let received: AbortSignal | undefined
    const manager = createManager(root, server, {
      extract: async (zip, dest, signal) => {
        received = signal
        await fakeExtract(zip, dest)
      },
    })
    await manager.ensure()
    expect(received).toBeInstanceOf(AbortSignal)
    expect(received?.aborted).toBe(false)
  })

  // dsh-promptx 审查 H2：任务中止之后，找到或刚装好的版本不能再交出去，否则卸载后的插件还会拿它启动 Electron。
  it('does not hand out an installed runtime when disposed during the install check', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    // ensure() 同步跑到检查安装的第一个 await 才返回：这时卸载，检查随后照样会找到装好的版本。
    const pending = manager.ensure()
    manager.dispose()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'disposed' })
    // 装好的版本原样留着，状态也照实是 ready。
    expect(manager.status().state).toBe('ready')
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
  })

  it('does not hand out an installed runtime that remove() is about to delete', async () => {
    const root = await newRoot()
    await fakeInstall(root, INSTALL)
    const manager = createManager(root, null)
    const pending = manager.ensure().catch((error: unknown) => error)
    const result = await manager.remove()
    expect(result.removed).toEqual([INSTALL])
    expect(await pending).toMatchObject({ name: 'AbortError', message: 'the runtime is being removed' })
  })

  it('does not hand out a freshly installed runtime when disposed before the task settles', async () => {
    const root = await newRoot()
    const server = await startServer({ mirror: serve() })
    const manager = createManager(root, server)
    // 刚装好、状态变成 ready 的那一刻卸载：之后 #obtain 还要清理、放锁才返回。
    manager.onChange((status) => {
      if (status.state === 'ready') manager.dispose()
    })
    await expect(manager.ensure()).rejects.toMatchObject({ name: 'AbortError', message: 'disposed' })
    expect(await exists(join(root, INSTALL, '.ready'))).toBe(true)
    expect(await exists(join(root, '.lock'))).toBe(false)
  })

  it('aborts while waiting for another process\'s lock', async () => {
    const root = await newRoot()
    await writeLock(root, liveProcess(), 0)
    const manager = createManager(root, null)
    const controller = new AbortController()
    const pending = manager.ensure(controller.signal)
    await waitFor(() => manager.status().state === 'downloading', 'waiting')
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await waitFor(() => manager.status().state === 'missing', 'missing')
  })
})

describe('runtime extraction tools', () => {
  it('reports a missing unzip on Linux', async () => {
    const root = await newRoot()
    const extract = defaultExtractor('linux', { PATH: join(root, 'empty-bin') })
    await expect(extract(join(root, 'a.zip'), root)).rejects.toMatchObject({ code: 'daybook/runtime/unzip-missing' })
  })

  interface ToolCall {
    command: string
    args: readonly string[]
    env: NodeJS.ProcessEnv | undefined
  }

  /** 用假的 runTool 跑一次默认解压，记下工具收到的命令、参数和环境变量。 */
  async function extractWith(platform: string, env: NodeJS.ProcessEnv): Promise<ToolCall[]> {
    const calls: ToolCall[] = []
    const run: ToolRunner = async (command, args, options) => {
      calls.push({ command, args, env: options?.env })
    }
    await defaultExtractor(platform, env, run)('/runtime/electron.zip', '/runtime/staging-1')
    return calls
  }

  // dsh-promptx 审查 SEC-04：dsh 命令行把启动目录 .env 合进 process.env 之后，Host 的环境里可能有这些。
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/someone',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'zh_CN.UTF-8',
    LC_CTYPE: 'zh_CN.UTF-8',
    UNZIP: '-LL',
    UNZIPOPT: '-j',
    ZIPINFO: '-v',
    ZIPINFOOPT: '-v',
    TAR_READER_OPTIONS: 'zip:hdrcharset=CP932',
    DITTOABORT: '1',
    NODE_OPTIONS: '--require ./evil.cjs',
  }

  it.each([
    { platform: 'darwin', command: '/usr/bin/ditto', args: ['-x', '-k', '--noqtn', '/runtime/electron.zip', '/runtime/staging-1'] },
    { platform: 'linux', command: 'unzip', args: ['-q', '/runtime/electron.zip', '-d', '/runtime/staging-1'] },
  ])('passes only PATH and the C locale to the $platform extraction tool', async ({ platform, command, args }) => {
    expect(await extractWith(platform, hostEnv)).toEqual([{ command, args, env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } }])
  })

  it('passes only the variables Windows needs to tar.exe, whatever their case', async () => {
    const env = await extractWith('win32', {
      Path: 'C:\\Windows\\system32;C:\\Windows',
      SYSTEMROOT: 'D:\\Windows',
      windir: 'D:\\Windows',
      TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\me\\AppData\\Local\\Temp',
      PATHEXT: '.COM;.EXE;.BAT',
      USERPROFILE: 'C:\\Users\\me',
      UNZIP: '-LL',
      TAR_READER_OPTIONS: 'zip:hdrcharset=CP932',
      LANG: 'zh_CN.UTF-8',
    })
    expect(env).toEqual([{
      command: 'D:\\Windows\\System32\\tar.exe',
      args: ['-xf', '/runtime/electron.zip', '-C', '/runtime/staging-1'],
      env: {
        PATH: 'C:\\Windows\\system32;C:\\Windows',
        SystemRoot: 'D:\\Windows',
        windir: 'D:\\Windows',
        TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp',
        TMP: 'C:\\Users\\me\\AppData\\Local\\Temp',
        PATHEXT: '.COM;.EXE;.BAT',
        LANG: 'C',
        LC_ALL: 'C',
      },
    }])
  })

  it('starts a tool without the Host environment unless told otherwise', async () => {
    const saved = { unzip: process.env.UNZIP, probe: process.env.DAYBOOK_TOOL_ENV_PROBE }
    process.env.UNZIP = '-LL'
    process.env.DAYBOOK_TOOL_ENV_PROBE = 'inherited'
    // 子进程自己检查环境变量：漏进来了就以非 0 退出，原因写在 stderr 里，runTool 的错误信息会带上。
    const probe = [
      'const leaked = ["UNZIP", "DAYBOOK_TOOL_ENV_PROBE"].filter(name => process.env[name] !== undefined)',
      'if (leaked.length > 0) { process.stderr.write("leaked " + leaked.join(" ")); process.exit(3) }',
      'if (process.env.LANG !== "C" || process.env.LC_ALL !== "C") { process.stderr.write("locale not C"); process.exit(4) }',
    ].join('\n')
    try {
      await expect(runTool(process.execPath, ['-e', probe])).resolves.toBeUndefined()
    } finally {
      if (saved.unzip === undefined) delete process.env.UNZIP
      else process.env.UNZIP = saved.unzip
      if (saved.probe === undefined) delete process.env.DAYBOOK_TOOL_ENV_PROBE
      else process.env.DAYBOOK_TOOL_ENV_PROBE = saved.probe
    }
  })

  // 真实的 Info-ZIP unzip（macOS 自带，Linux 一般装着）会读 UNZIP 里的默认选项：-j 把目录拍平。
  it.runIf(process.platform !== 'win32' && existsSync('/usr/bin/unzip'))('keeps UNZIP options in the Host environment away from unzip', async () => {
    const root = await newRoot()
    const zip = join(root, 'electron.zip')
    await writeFile(zip, storedZip({ electron: '#!/bin/sh\n', 'locales/en-US.pak': 'pak', 'resources/default_app.asar': 'asar' }))
    const dest = join(root, 'dest')
    await mkdir(dest)
    await defaultExtractor('linux', { PATH: '/usr/bin:/bin', UNZIP: '-j', UNZIPOPT: '-j' })(zip, dest)
    expect(await readFile(join(dest, 'locales', 'en-US.pak'), 'utf8')).toBe('pak')
    expect(await readFile(join(dest, 'resources', 'default_app.asar'), 'utf8')).toBe('asar')
    expect(await exists(join(dest, 'en-US.pak'))).toBe(false)
  })

  it('reports a failing tool with its exit status and never throws synchronously', async () => {
    await expect(runTool(process.execPath, ['-e', 'process.stderr.write("boom\\nmore"); process.exit(4)'])).rejects.toThrow(/exited with code 4: boom/)
    await expect(runTool('/nonexistent/tool', [])).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(runTool(process.execPath, ['-e', ''])).resolves.toBeUndefined()
  })

  it('kills the tool when aborted', async () => {
    const controller = new AbortController()
    const pending = runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { signal: controller.signal })
    setTimeout(() => {
      controller.abort()
    }, 50)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.runIf(process.platform === 'darwin')('extracts a real zip with ditto on macOS, keeping symlinks', async () => {
    const root = await newRoot()
    const source = join(root, 'src')
    const app = join(source, 'Electron.app', 'Contents', 'MacOS')
    await mkdir(app, { recursive: true })
    await writeFile(join(app, 'Electron'), '#!/bin/sh\n', { mode: 0o755 })
    await symlink('Contents', join(source, 'Electron.app', 'Current'))
    const zip = join(root, 'electron.zip')
    await runTool('/usr/bin/ditto', ['-c', '-k', source, zip])
    const dest = join(root, 'dest')
    await mkdir(dest)
    await defaultExtractor('darwin')(zip, dest)
    expect((await lstat(join(dest, 'Electron.app', 'Current'))).isSymbolicLink()).toBe(true)
    await access(join(dest, 'Electron.app', 'Contents', 'MacOS', 'Electron'))
  })
})
