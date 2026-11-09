import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkEndpointOwner, createEndpoint, currentUid, isValidEndpoint, listenEndpoint, MAX_SOCKET_PATH_BYTES, PIPE_PREFIX, removeEndpoint,
  type Endpoint,
} from '../../../src/app/main/endpoint.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('endpoint')
const posixOnly = it.skipIf(process.platform === 'win32')

const BS = String.fromCharCode(92)
const HEX = (n: number): string => n.toString(16).padStart(32, '0')

/** 短的私有目录：macOS 的 $TMPDIR 很长，放不下 run/s-<r>.sock，测「放在 run 目录」这一支要一个短路径。 */
const shortDirs: string[] = []
function shortDir(): string {
  const base = process.platform === 'win32' ? tmpdir() : '/tmp'
  const dir = mkdtempSync(join(base, 'dbk-'))
  shortDirs.push(dir)
  return dir
}

const endpoints: Endpoint[] = []
afterEach(() => {
  for (const endpoint of endpoints.splice(0)) removeEndpoint(endpoint)
  for (const dir of shortDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('createEndpoint', () => {
  it('Windows：命名管道 \\\\.\\pipe\\daybook-<r>', () => {
    const endpoint = createEndpoint({ platform: 'win32', runDir: 'C:\\x\\run', randomHex: () => HEX(1) })
    expect(PIPE_PREFIX).toBe(`${BS}${BS}.${BS}pipe${BS}`)
    expect(endpoint).toEqual({ kind: 'pipe', path: `${BS}${BS}.${BS}pipe${BS}daybook-${HEX(1)}`, tempDir: null })
  })

  posixOnly('macOS：路径够短时放在 <home>/run/s-<r>.sock，run 目录建成 0700', () => {
    const runDir = join(shortDir(), 'run')
    const endpoint = createEndpoint({ platform: 'darwin', runDir, randomHex: () => HEX(2) })
    endpoints.push(endpoint)
    expect(endpoint).toEqual({ kind: 'unix', path: join(runDir, `s-${HEX(2)}.sock`), tempDir: null })
    expect(statSync(runDir).mode & 0o777).toBe(0o700)
  })

  posixOnly('超过 100 字节时在 tmpdir 下 mkdtemp 一个 0700 目录放 s.sock', () => {
    const runDir = join(tempDir(), 'a'.repeat(60), 'run')
    const endpoint = createEndpoint({ platform: 'darwin', runDir, tmpdir: shortDir(), randomHex: () => HEX(3) })
    endpoints.push(endpoint)
    expect(endpoint.kind).toBe('unix')
    expect(endpoint.tempDir).not.toBeNull()
    expect(basename(endpoint.path)).toBe('s.sock')
    expect(dirname(endpoint.path)).toBe(endpoint.tempDir)
    expect(basename(endpoint.tempDir ?? '')).toMatch(/^daybook-[A-Za-z0-9]{6}$/)
    expect(lstatSync(endpoint.tempDir ?? '').mode & 0o777).toBe(0o700)
    expect(Buffer.byteLength(endpoint.path)).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES)
    expect(existsSync(runDir)).toBe(false)
  })

  posixOnly('Linux：$XDG_RUNTIME_DIR 属于自己且 0700 时优先放在那里', () => {
    const xdg = join(shortDir(), 'xdg')
    mkdirSync(xdg, { mode: 0o700 })
    chmodSync(xdg, 0o700)
    const endpoint = createEndpoint({ platform: 'linux', runDir: join(shortDir(), 'run'), xdgRuntimeDir: xdg, randomHex: () => HEX(4) })
    expect(endpoint).toEqual({ kind: 'unix', path: join(xdg, `daybook-${HEX(4)}.sock`), tempDir: null })
  })

  posixOnly('Linux：$XDG_RUNTIME_DIR 权限过宽、属主不对或不存在时不用它', () => {
    const xdg = join(shortDir(), 'xdg')
    mkdirSync(xdg)
    chmodSync(xdg, 0o755)
    const runDir = join(shortDir(), 'run')
    expect(createEndpoint({ platform: 'linux', runDir, xdgRuntimeDir: xdg, randomHex: () => HEX(5) }).path).toBe(join(runDir, `s-${HEX(5)}.sock`))
    chmodSync(xdg, 0o700)
    const uid = currentUid() ?? 0
    expect(createEndpoint({ platform: 'linux', runDir, xdgRuntimeDir: xdg, uid: uid + 1, randomHex: () => HEX(6) }).path)
      .toBe(join(runDir, `s-${HEX(6)}.sock`))
    expect(createEndpoint({ platform: 'linux', runDir, xdgRuntimeDir: join(xdg, 'missing'), randomHex: () => HEX(7) }).path)
      .toBe(join(runDir, `s-${HEX(7)}.sock`))
    expect(createEndpoint({ platform: 'linux', runDir, xdgRuntimeDir: 'relative', randomHex: () => HEX(8) }).path)
      .toBe(join(runDir, `s-${HEX(8)}.sock`))
  })

  it('每次启动的端点名都不一样（审查 SEC-01）', () => {
    const a = createEndpoint({ platform: 'win32', runDir: 'C:\\x\\run' })
    const b = createEndpoint({ platform: 'win32', runDir: 'C:\\x\\run' })
    expect(a.path).not.toBe(b.path)
    expect(isValidEndpoint(a.path, 'win32')).toBe(true)
  })
})

describe('listenEndpoint / removeEndpoint', () => {
  posixOnly('listen 之后 socket 是 0600；关闭后删掉 socket 和回退目录', async () => {
    const endpoint = createEndpoint({ runDir: join(tempDir(), 'b'.repeat(60), 'run'), tmpdir: shortDir() })
    const server = createServer()
    await listenEndpoint(server, endpoint)
    expect(lstatSync(endpoint.path).isSocket()).toBe(true)
    expect(statSync(endpoint.path).mode & 0o777).toBe(0o600)
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
    removeEndpoint(endpoint)
    expect(existsSync(endpoint.path)).toBe(false)
    expect(existsSync(endpoint.tempDir ?? '')).toBe(false)
  })

  posixOnly('端点已被占用时 listen 报错', async () => {
    const endpoint = createEndpoint({ runDir: join(shortDir(), 'run') })
    endpoints.push(endpoint)
    const first = createServer()
    await listenEndpoint(first, endpoint)
    await expect(listenEndpoint(createServer(), endpoint)).rejects.toThrow()
    await new Promise<void>((resolve) => {
      first.close(() => {
        resolve()
      })
    })
  })
})

describe('isValidEndpoint', () => {
  it('只接受三种格式', () => {
    expect(isValidEndpoint(`/Users/x/.dsh/daybook/run/s-${HEX(9)}.sock`, 'darwin')).toBe(true)
    expect(isValidEndpoint(`/run/user/1000/daybook-${HEX(9)}.sock`, 'linux')).toBe(true)
    expect(isValidEndpoint('/var/folders/ab/T/daybook-Ab12Cd/s.sock', 'darwin')).toBe(true)
    expect(isValidEndpoint(`${PIPE_PREFIX}daybook-${HEX(9)}`, 'win32')).toBe(true)

    expect(isValidEndpoint('relative/s.sock', 'darwin')).toBe(false)
    expect(isValidEndpoint('/tmp/s.sock', 'darwin')).toBe(false)
    expect(isValidEndpoint('/tmp/evil.sock', 'linux')).toBe(false)
    expect(isValidEndpoint(`/x/s-${HEX(9).slice(1)}.sock`, 'darwin')).toBe(false)
    expect(isValidEndpoint(`/${'d'.repeat(100)}/s-${HEX(9)}.sock`, 'darwin')).toBe(false)
    expect(isValidEndpoint(`${PIPE_PREFIX}other-${HEX(9)}`, 'win32')).toBe(false)
    expect(isValidEndpoint(`/x/s-${HEX(9)}.sock`, 'win32')).toBe(false)
    expect(isValidEndpoint(42, 'darwin')).toBe(false)
    expect(isValidEndpoint(`/x/s-${HEX(9)}.sock${String.fromCharCode(0)}`, 'darwin')).toBe(false)
  })
})

describe('checkEndpointOwner', () => {
  posixOnly('属主是自己的 socket 通过；属主对不上、不是 socket、不存在都不通过', async () => {
    const endpoint = createEndpoint({ runDir: join(shortDir(), 'run') })
    endpoints.push(endpoint)
    const server = createServer()
    await listenEndpoint(server, endpoint)
    expect(checkEndpointOwner(endpoint.path)).toEqual({ ok: true })
    const uid = currentUid() ?? 0
    expect(checkEndpointOwner(endpoint.path, { uid: uid + 1 })).toEqual({ ok: false, reason: 'wrong-owner' })
    const file = join(tempDir(), 'plain')
    writeFileSync(file, '')
    expect(checkEndpointOwner(file)).toEqual({ ok: false, reason: 'not-socket' })
    expect(checkEndpointOwner(join(tempDir(), 'missing.sock'))).toEqual({ ok: false, reason: 'missing' })
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  })

  it('Windows 命名管道没有可比较的属主，直接通过', () => {
    expect(checkEndpointOwner(`${PIPE_PREFIX}daybook-${HEX(1)}`, { platform: 'win32' })).toEqual({ ok: true })
  })
})
