// 主进程的几个小模块：渲染进程崩溃处理、新副本检测（5.8）、退出时删除运行时（5.2）、冒烟自检、端到端命令、版本信息。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readAppInfo } from '../../../src/app/main/app-info.ts'
import { isAllowedDshUrl, relaunchArgs } from '../../../src/app/main/companion.ts'
import { runE2eCommand } from '../../../src/app/main/e2e.ts'
import { RendererHealth } from '../../../src/app/main/renderer-health.ts'
import { deleteRuntimeNow, markRuntimeDelete } from '../../../src/app/main/runtime-delete.ts'
import { median, sqliteSelfCheck } from '../../../src/app/main/smoke.ts'
import { isUpdateAvailable, listReadyCopies, newestCopy } from '../../../src/app/main/updates.ts'
import type { AppStatus } from '../../../src/shared/types.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('main-helpers')

describe('RendererHealth', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('正常结束不算崩溃；崩溃后重载，60 秒内第 3 次放弃自动重载，用户再打开时重载一次', () => {
    const clock = { now: 0 }
    const health = new RendererHealth({ now: () => clock.now, onUnresponsiveLimit: () => {} })
    expect(health.gone('clean-exit')).toBe('ignore')
    expect(health.gone('crashed')).toBe('reload')
    clock.now += 10_000
    expect(health.gone('oom')).toBe('reload')
    clock.now += 10_000
    expect(health.gone('crashed')).toBe('give-up')
    expect(health.broken).toBe(true)
    expect(health.retry()).toBe(true)
    expect(health.broken).toBe(false)
    expect(health.retry()).toBe(false)
    clock.now += 100_000
    expect(health.gone('crashed')).toBe('reload')
  })

  it('卡死超过 10 秒才强制结束渲染进程；中途恢复就不结束', async () => {
    let limits = 0
    const health = new RendererHealth({ now: () => 0, onUnresponsiveLimit: () => limits++ })
    health.unresponsive()
    await vi.advanceTimersByTimeAsync(9_000)
    health.responsive()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(limits).toBe(0)
    health.unresponsive()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(limits).toBe(1)
  })
})

function writeCopy(appRoot: string, version: string, hash: string, readyAt: number, options: { main?: boolean } = {}): string {
  const dir = join(appRoot, `${version}-${hash.slice(0, 12)}`)
  mkdirSync(dir, { recursive: true })
  if (options.main !== false) writeFileSync(join(dir, 'main.cjs'), '')
  writeFileSync(join(dir, '.ready'), JSON.stringify({ version, hash, readyAt }))
  return dir
}

describe('新的安装副本（5.3、5.8）', () => {
  const HASH_A = 'a'.repeat(64)
  const HASH_B = 'b'.repeat(64)

  it('按引导入口的规则列出就绪副本：目录名、.ready、main.cjs 都要对得上', () => {
    const root = join(tempDir(), 'app')
    writeCopy(root, '0.1.0', HASH_A, 1)
    writeCopy(root, '0.2.0', HASH_B, 2, { main: false })
    mkdirSync(join(root, 'boot'), { recursive: true })
    mkdirSync(join(root, '0.3.0-cccccccccccc'), { recursive: true })
    writeFileSync(join(root, '0.3.0-cccccccccccc', '.ready'), JSON.stringify({ version: '0.3.0', hash: 'd'.repeat(64), readyAt: 3 }))
    expect(listReadyCopies(root).map(copy => copy.name)).toEqual([`0.1.0-${HASH_A.slice(0, 12)}`])
  })

  it('版本号更大的优先，相同时就绪时间更晚的优先', () => {
    const root = join(tempDir(), 'app')
    writeCopy(root, '0.1.0', HASH_A, 5)
    writeCopy(root, '0.1.0', HASH_B, 9)
    writeCopy(root, '0.1.0-rc.1', 'c'.repeat(64), 99)
    expect(newestCopy(listReadyCopies(root))?.hash).toBe(HASH_B)
  })

  it('有更新的版本、或同版本不同构建时提示重启；正在运行的就是最新的那份时不提示', () => {
    const root = join(tempDir(), 'app')
    const mine = writeCopy(root, '0.1.0', HASH_A, 1)
    expect(isUpdateAvailable(root, { dir: mine, version: '0.1.0', build: HASH_A })).toBe(false)
    writeCopy(root, '0.1.0', HASH_B, 2)
    expect(isUpdateAvailable(root, { dir: mine, version: '0.1.0', build: HASH_A })).toBe(true)
    expect(isUpdateAvailable(join(tempDir(), 'none'), { dir: mine, version: '0.1.0', build: HASH_A })).toBe(false)
    const newer = join(tempDir(), 'newer')
    writeCopy(newer, '0.0.9', HASH_B, 9)
    expect(isUpdateAvailable(newer, { dir: '/elsewhere/lib/app', version: '0.1.0', build: HASH_A })).toBe(false)
    writeCopy(newer, '0.2.0', HASH_B, 1)
    expect(isUpdateAvailable(newer, { dir: '/elsewhere/lib/app', version: '0.1.0', build: HASH_A })).toBe(true)
  })
})

describe('退出时删除运行时（5.2）', () => {
  it('写待删标记（0600）；自己删时先删 .ready、只删版本目录和下载文件，全部删掉才删标记', () => {
    const runtime = join(tempDir(), 'runtime')
    const marker = join(runtime, '.delete-requested')
    markRuntimeDelete(runtime, marker)
    expect(existsSync(marker)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(marker).mode & 0o777).toBe(0o600)
    for (const name of ['44.10.2-darwin-arm64', '44.10.2-linux-x64']) {
      mkdirSync(join(runtime, name), { recursive: true })
      writeFileSync(join(runtime, name, '.ready'), '{}')
    }
    mkdirSync(join(runtime, 'downloads'), { recursive: true })
    mkdirSync(join(runtime, 'notes'), { recursive: true })
    const result = deleteRuntimeNow(runtime, marker)
    expect(result.removed.sort()).toEqual(['44.10.2-darwin-arm64', '44.10.2-linux-x64'])
    expect(result.failed).toEqual([])
    expect(existsSync(join(runtime, 'downloads'))).toBe(false)
    expect(existsSync(join(runtime, 'notes'))).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })
})

describe('冒烟与端到端', () => {
  it('主进程里 node:sqlite 的 trigram 自检通过', () => {
    expect(sqliteSelfCheck()).toBe(true)
  })

  it('中位数', () => {
    expect(median([])).toBeNull()
    expect(median([30, 10, 20])).toBe(20)
    expect(median([10, 20, 30, 41])).toBe(25)
  })

  it('e2e.run：call 以主窗口的身份走方法表，status 带窗口状态，其他动作拒绝', async () => {
    const calls: unknown[] = []
    const deps = {
      call: (method: unknown, params: unknown) => {
        calls.push([method, params])
        return Promise.resolve(method === 'projects.list'
          ? { ok: true as const, value: [] }
          : { ok: false as const, error: { code: 'daybook/invalid-params', detail: 'method' } })
      },
      status: () => ({ appVersion: '0.1.0' }) as AppStatus,
      windows: () => ({ main: { exists: true, visible: false, focused: false }, capture: { exists: true, visible: true, focused: true } }),
    }
    await expect(runE2eCommand({ command: { action: 'call', params: { method: 'projects.list', params: {} } } }, deps))
      .resolves.toEqual({ ok: true, data: [] })
    await expect(runE2eCommand({ command: { action: 'call', params: { method: 'nope' } } }, deps))
      .resolves.toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } })
    expect(calls).toEqual([['projects.list', {}], ['nope', undefined]])
    await expect(runE2eCommand({ command: { action: 'status' } }, deps)).resolves.toMatchObject({
      ok: true, data: { status: { appVersion: '0.1.0' }, windows: { capture: { visible: true } } },
    })
    await expect(runE2eCommand({ command: { action: 'drop-database' } }, deps)).resolves.toMatchObject({ ok: false })
    await expect(runE2eCommand({}, deps)).resolves.toMatchObject({ ok: false, error: { detail: 'command' } })
    await expect(runE2eCommand({ command: { action: 'call', params: {} } }, deps)).resolves.toMatchObject({ ok: false })
  })
})

describe('版本信息、打开 dsh 的地址、重启参数', () => {
  it('读副本自己的 package.json 和 build.json；读不到时给出不会出错的值', () => {
    const dir = tempDir()
    expect(readAppInfo(dir)).toEqual({ dir, version: '0.0.0', build: '' })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'daybook-companion', version: '0.1.0' }))
    writeFileSync(join(dir, 'build.json'), JSON.stringify({ version: '0.1.0', hash: 'e'.repeat(64) }))
    expect(readAppInfo(dir)).toEqual({ dir, version: '0.1.0', build: 'e'.repeat(64) })
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toMatchObject({ version: '0.1.0' })
  })

  it('只交给系统打开 dsh://open 和本机地址（design-spec 13）', () => {
    expect(isAllowedDshUrl('dsh://open')).toBe(true)
    expect(isAllowedDshUrl('dsh://open/')).toBe(true)
    expect(isAllowedDshUrl('dsh://open?from=daybook')).toBe(true)
    // 别的 dsh:// 地址、带路由的 open、带端口或用户名的都不认。
    expect(isAllowedDshUrl('dsh://settings')).toBe(false)
    expect(isAllowedDshUrl('dsh://open/session/abc')).toBe(false)
    expect(isAllowedDshUrl('dsh://open:80')).toBe(false)
    expect(isAllowedDshUrl('dsh://user@open')).toBe(false)
    expect(isAllowedDshUrl('dsh://OPEN')).toBe(false)
    expect(isAllowedDshUrl('dsh:open')).toBe(false)
    expect(isAllowedDshUrl('http://user:secret@127.0.0.1/')).toBe(false)
    expect(isAllowedDshUrl('http://127.0.0.1:5173/?token=x')).toBe(true)
    expect(isAllowedDshUrl('http://localhost:3000/')).toBe(true)
    expect(isAllowedDshUrl('http://[::1]:3000/')).toBe(true)
    expect(isAllowedDshUrl('https://example.com/')).toBe(false)
    expect(isAllowedDshUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedDshUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedDshUrl('not a url')).toBe(false)
  })

  it('重启时带上原来的参数，去掉 --daybook-open', () => {
    expect(relaunchArgs(['/x/Electron', '/home/app/boot', '--daybook-home=/home', '--daybook-open=capture', '--daybook-launch=autostart']))
      .toEqual(['/home/app/boot', '--daybook-home=/home', '--daybook-launch=autostart'])
  })

  it('重启时去掉 ready 看门狗的标记：重启出来的进程有自己的看门狗', () => {
    expect(relaunchArgs(['/x/Electron', '/home/app/boot', '--daybook-home=/home', '--daybook-ready-relaunched']))
      .toEqual(['/home/app/boot', '--daybook-home=/home'])
  })
})
