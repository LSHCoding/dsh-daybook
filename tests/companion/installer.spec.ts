// 安装副本、引导目录与清理（design-spec 5.3、testing-plan 3「installer」）。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { join, relative, sep } from 'node:path'
import { runInThisContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  AppInstaller, BOOT_MAIN_SOURCE, BOOT_PACKAGE_JSON, BOOT_SELECT_SOURCE, copyDirName, hashAppDir, listReadyCopies, pickNewestCopy,
  readAppBuild, writeBootDir, type AppBuild,
} from '../../src/companion/installer.ts'
import { compareSemver, parseSemver } from '../../src/shared/version.ts'
import { daybookPaths, type DaybookPaths } from '../../src/paths.ts'
import { DaybookError } from '../../src/shared/errors.ts'

const posix = process.platform !== 'win32'

/** scripts/build-app.mjs 的哈希算法原样照抄（同步 fs），作为 hashAppDir 的对照。 */
function buildScriptHash(app: string): string {
  function listFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) out.push(...listFiles(full))
      else out.push(relative(app, full).split(sep).join('/'))
    }
    return out.sort()
  }
  const hash = createHash('sha256')
  for (const rel of listFiles(app)) {
    if (rel === 'build.json') continue
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(join(app, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

let root: string
let paths: DaybookPaths
let source: string

async function makeSource(dir: string, version = '0.1.0', files: Record<string, string> = {}): Promise<AppBuild> {
  const all: Record<string, string> = {
    'main.cjs': 'module.exports = 1\n',
    'preload.cjs': "require('electron')\n",
    'package.json': `{"name":"daybook-companion","version":"${version}","main":"main.cjs"}\n`,
    'renderer/index.html': '<!doctype html>\n',
    'renderer/renderer.js': 'console.log("renderer")\n',
    'assets/tray/tray-idle.png': 'png',
    'assets/tray/中文 名字.png': 'png2',
    'sub/build.json': '{"nested":true}\n',
    ...files,
  }
  for (const [rel, content] of Object.entries(all)) {
    await mkdir(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(dir, ...rel.split('/')), content)
  }
  const build = { version, hash: buildScriptHash(dir) }
  await writeFile(join(dir, 'build.json'), `${JSON.stringify(build, null, 2)}\n`)
  return build
}

function installer(options: Partial<ConstructorParameters<typeof AppInstaller>[0]> = {}): AppInstaller {
  return new AppInstaller({ paths, source, lockTimings: { pollMs: 10 }, ...options })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'daybook-installer-'))
  paths = daybookPaths(join(root, 'dsh'))
  source = join(root, 'lib', 'app')
  await mkdir(source, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('readAppBuild', () => {
  it('reads version and hash', async () => {
    const build = await makeSource(source)
    expect(await readAppBuild(source)).toEqual(build)
    expect(copyDirName(build)).toBe(`0.1.0-${build.hash.slice(0, 12)}`)
  })

  it.each([
    ['missing', null],
    ['not json', '{'],
    ['not an object', '1'],
    ['bad version', JSON.stringify({ version: 'v1', hash: 'a'.repeat(64) })],
    ['path-like version', JSON.stringify({ version: '../1.0.0', hash: 'a'.repeat(64) })],
    ['bad hash', JSON.stringify({ version: '0.1.0', hash: 'A'.repeat(64) })],
  ])('rejects %s build.json with daybook/install/failed', async (_name, content) => {
    if (content !== null) await writeFile(join(source, 'build.json'), content)
    const error = await readAppBuild(source).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaybookError)
    expect((error as DaybookError).code).toBe('daybook/install/failed')
  })
})

describe('hashAppDir', () => {
  it('matches the scripts/build-app.mjs algorithm (nested build.json counts, the root one does not)', async () => {
    const build = await makeSource(source)
    expect(await hashAppDir(source)).toBe(build.hash)
    await writeFile(join(source, 'build.json'), 'changed')
    expect(await hashAppDir(source)).toBe(build.hash)
    await writeFile(join(source, 'sub', 'build.json'), 'changed')
    expect(await hashAppDir(source)).not.toBe(build.hash)
  })

})

describe('AppInstaller.ensure', () => {
  it('CI 先生成真实小程序产物，再运行含安装校验的单测', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
    const steps = [...workflow.matchAll(/^\s*- run: pnpm (build|test)\s*$/gm)].map(match => match[1])
    expect(steps).toEqual(['build', 'test'])
  })

  it('installs the real build and writes its boot entry (required in CI)', async () => {
    const lib = join(import.meta.dirname, '..', '..', 'lib', 'app')
    if (!process.env.CI && !existsSync(join(lib, 'build.json'))) return

    const build = await readAppBuild(lib)
    const result = await installer({ source: lib }).ensure()
    const dir = join(paths.app, copyDirName(build))
    expect(result).toMatchObject({ dir, installed: true, bootWritten: true })
    expect(JSON.parse(await readFile(join(dir, '.ready'), 'utf8'))).toMatchObject(build)
    expect(await hashAppDir(lib)).toBe(build.hash)
    expect(await readFile(join(paths.boot, 'main.cjs'), 'utf8')).toBe(BOOT_MAIN_SOURCE)
  })

  it('copies lib/app, verifies the hash, writes .ready and the boot directory', async () => {
    const build = await makeSource(source)
    const before = Date.now()
    const result = await installer().ensure()
    const name = copyDirName(build)
    expect(result).toMatchObject({ name, installed: true, bootWritten: true, removed: [] })
    const dir = join(paths.app, name)
    expect(result.dir).toBe(dir)
    expect(await readFile(join(dir, 'renderer', 'renderer.js'), 'utf8')).toBe('console.log("renderer")\n')
    expect(await readFile(join(dir, 'assets', 'tray', '中文 名字.png'), 'utf8')).toBe('png2')
    const files = (await readdir(dir, { recursive: true })).map(f => f.split(sep).join('/')).sort()
    const sourceFiles = (await readdir(source, { recursive: true })).map(f => f.split(sep).join('/'))
    expect(files).toEqual([...sourceFiles, '.ready'].sort())
    const marker = JSON.parse(await readFile(join(dir, '.ready'), 'utf8')) as { version: string; hash: string; readyAt: number }
    expect(marker.version).toBe('0.1.0')
    expect(marker.hash).toBe(build.hash)
    expect(marker.readyAt).toBeGreaterThanOrEqual(before)
    expect(await readFile(join(paths.boot, 'package.json'), 'utf8')).toBe(BOOT_PACKAGE_JSON)
    expect(JSON.parse(BOOT_PACKAGE_JSON)).toEqual({ name: 'daybook-boot', productName: 'daybook', main: 'main.cjs' })
    expect(await readFile(join(paths.boot, 'main.cjs'), 'utf8')).toBe(BOOT_MAIN_SOURCE)
    expect((await readdir(paths.app)).sort()).toEqual(['boot', name].sort())
    if (posix) {
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(join(dir, 'renderer'))).mode & 0o777).toBe(0o700)
      expect((await stat(join(dir, 'main.cjs'))).mode & 0o777).toBe(0o600)
      expect((await stat(join(dir, '.ready'))).mode & 0o777).toBe(0o600)
      expect((await stat(paths.boot)).mode & 0o777).toBe(0o700)
      expect((await stat(join(paths.boot, 'main.cjs'))).mode & 0o777).toBe(0o600)
    }
  })

  it('does nothing the second time and rewrites the boot files only when they differ', async () => {
    await makeSource(source)
    await installer().ensure()
    const again = await installer().ensure()
    expect(again.installed).toBe(false)
    expect(again.bootWritten).toBe(false)
    await writeFile(join(paths.boot, 'main.cjs'), '// edited by hand\n')
    const third = await installer().ensure()
    expect(third.bootWritten).toBe(true)
    expect(await readFile(join(paths.boot, 'main.cjs'), 'utf8')).toBe(BOOT_MAIN_SOURCE)
  })

  it('rejects a copy whose content does not match build.json and leaves nothing behind', async () => {
    await makeSource(source)
    await writeFile(join(source, 'main.cjs'), 'tampered\n')
    const error = await installer().ensure().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaybookError)
    expect((error as DaybookError).code).toBe('daybook/install/failed')
    expect(await readdir(paths.app)).toEqual([])
  })

  it('replaces a leftover copy directory that has no .ready', async () => {
    const build = await makeSource(source)
    const dir = join(paths.app, copyDirName(build))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'main.cjs'), 'half written')
    const result = await installer().ensure()
    expect(result.installed).toBe(true)
    expect(await readFile(join(dir, 'main.cjs'), 'utf8')).toBe('module.exports = 1\n')
    expect(existsSync(join(dir, '.ready'))).toBe(true)
  })

  it('reinstalls when .ready names another build', async () => {
    const build = await makeSource(source)
    const dir = join(paths.app, copyDirName(build))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'main.cjs'), 'old')
    await writeFile(join(dir, '.ready'), JSON.stringify({ version: build.version, hash: 'f'.repeat(64), readyAt: 1 }))
    expect((await installer().ensure()).installed).toBe(true)
    expect(await readFile(join(dir, 'main.cjs'), 'utf8')).toBe('module.exports = 1\n')
  })

  it('cleans up old copies but keeps the newest ready copy and the running one', async () => {
    const build = await makeSource(source, '0.2.0')
    const ready = async (name: string, version: string, readyAt: number): Promise<void> => {
      await mkdir(join(paths.app, name), { recursive: true })
      await writeFile(join(paths.app, name, 'main.cjs'), '')
      await writeFile(join(paths.app, name, '.ready'), JSON.stringify({ version, hash: `${name.slice(-12)}${'0'.repeat(52)}`, readyAt }))
    }
    await ready('0.1.0-aaaaaaaaaaaa', '0.1.0', 1)
    await ready('0.1.5-bbbbbbbbbbbb', '0.1.5', 2)
    await ready('0.3.0-cccccccccccc', '0.3.0', 3)
    await mkdir(join(paths.app, '0.0.9-dddddddddddd'), { recursive: true }) // 没有 .ready
    await mkdir(join(paths.app, 'staging-2147483646'), { recursive: true }) // 已退出的进程
    await mkdir(join(paths.app, `staging-${process.pid}`), { recursive: true })
    await mkdir(join(paths.app, 'trash-1'), { recursive: true })
    await mkdir(join(paths.app, 'unrelated'), { recursive: true })
    // 正在运行的是 0.1.5（发现文件的 appDir 用另一种写法，只比较目录名）。
    const running = join(root, 'elsewhere', '0.1.5-bbbbbbbbbbbb')
    const result = await installer({ runningAppDir: async () => running }).ensure()
    expect(result.installed).toBe(true)
    expect(result.removed.sort()).toEqual(['0.0.9-dddddddddddd', '0.1.0-aaaaaaaaaaaa', copyDirName(build)].sort())
    expect((await readdir(paths.app)).sort()).toEqual(['0.1.5-bbbbbbbbbbbb', '0.3.0-cccccccccccc', 'boot', 'unrelated'])
  })

  it('reads the running copy from the discovery file by default', async () => {
    await makeSource(source, '0.2.0')
    await mkdir(join(paths.app, '0.1.0-aaaaaaaaaaaa'), { recursive: true })
    await writeFile(join(paths.app, '0.1.0-aaaaaaaaaaaa', 'main.cjs'), '')
    await writeFile(join(paths.app, '0.1.0-aaaaaaaaaaaa', '.ready'), JSON.stringify({ version: '0.1.0', hash: `aaaaaaaaaaaa${'0'.repeat(52)}`, readyAt: 1 }))
    await mkdir(paths.run, { recursive: true })
    await writeFile(paths.discovery, JSON.stringify({ appDir: join(paths.app, '0.1.0-aaaaaaaaaaaa') }))
    const result = await installer().ensure()
    expect(result.removed).toEqual([])
    expect(existsSync(join(paths.app, '0.1.0-aaaaaaaaaaaa', '.ready'))).toBe(true)
  })

  it('lets two Hosts install the same copy at the same time', async () => {
    const build = await makeSource(source)
    // 两个活着的 pid（本进程和父进程）：假的 pid 不在运行，锁会被当成持有者已不在而接管。
    const [a, b] = await Promise.all([installer({ pid: process.pid }).ensure(), installer({ pid: process.ppid }).ensure()])
    expect([a.installed, b.installed].sort()).toEqual([false, true])
    expect((await readdir(paths.app)).sort()).toEqual(['boot', copyDirName(build)].sort())
    expect(existsSync(join(paths.app, copyDirName(build), '.ready'))).toBe(true)
  })

  it('stops when aborted', async () => {
    await makeSource(source)
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    await expect(installer().ensure(controller.signal)).rejects.toThrow('stop')
  })
})

// ───────────────────────────── 引导入口 ─────────────────────────────

interface BootCopy { name: string; version: string; readyAt: number; semver: unknown }
interface BootModule {
  parseSemver: (text: unknown) => unknown
  compareVersions: (a: unknown, b: unknown) => number
  pickNewest: (copies: BootCopy[]) => BootCopy | null
  readyCopies: (appDir: string) => BootCopy[]
}

/** 把引导入口里选副本的那段源码装进函数，拿到它的几个函数（不执行 boot()）。 */
function loadBootSelect(): BootModule {
  const factory = runInThisContext(`(function (fs, path) {\n${BOOT_SELECT_SOURCE}\nreturn { parseSemver, compareVersions, pickNewest, readyCopies }\n})`) as
    (fsModule: typeof fs, pathModule: typeof path) => BootModule
  return factory(fs, path)
}

const ORDERED = [
  '0.0.1', '0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.beta', '0.1.0-beta', '0.1.0-beta.2', '0.1.0-beta.11', '0.1.0-rc.1',
  '0.1.0', '0.2.2-rc.1', '0.2.2', '0.10.0', '1.0.0', '9.99.99', '10.0.0',
]

describe('boot selection', () => {
  const boot = loadBootSelect()

  it('orders versions exactly like version.ts', () => {
    for (const a of ORDERED) {
      for (const b of ORDERED) {
        const expected = Math.sign(compareSemver(a, b) ?? Number.NaN)
        expect(Math.sign(boot.compareVersions(boot.parseSemver(a), boot.parseSemver(b))), `${a} vs ${b}`).toBe(expected)
        expect(expected, `${a} vs ${b}`).toBe(Math.sign(ORDERED.indexOf(a) - ORDERED.indexOf(b)))
      }
    }
    expect(boot.compareVersions(boot.parseSemver('1.0.0+build.1'), boot.parseSemver('1.0.0'))).toBe(0)
  })

  it('rejects the same invalid versions as version.ts', () => {
    for (const text of ['01.0.0', '1.0', '1.0.0-01', 'v1.0.0', '1.0.0-', '', '1.0.0 ', '9007199254740993.0.0']) {
      expect(boot.parseSemver(text), text).toBeNull()
      expect(parseSemver(text), text).toBeNull()
    }
  })

  const copies = (list: Array<[string, string, number]>): Array<BootCopy & { readyAt: number }> =>
    list.map(([name, version, readyAt]) => ({ name, version, readyAt, semver: boot.parseSemver(version) }))

  it.each([
    ['newest version wins', [['a', '0.1.0', 9], ['b', '0.2.0', 1], ['c', '0.2.0-rc.1', 99]], 'b'],
    ['same version: later readyAt wins', [['a', '0.2.0', 5], ['b', '0.2.0', 7], ['c', '0.2.0', 6]], 'b'],
    ['ties keep the first', [['a', '0.2.0', 5], ['b', '0.2.0', 5]], 'a'],
    ['prerelease below release', [['a', '1.0.0-rc.2', 9], ['b', '1.0.0', 1]], 'b'],
  ] as Array<[string, Array<[string, string, number]>, string]>)('%s (both implementations)', (_name, list, expected) => {
    expect(boot.pickNewest(copies(list))?.name).toBe(expected)
    expect(pickNewestCopy(copies(list))?.name).toBe(expected)
  })

  it('lists the same ready copies as listReadyCopies', async () => {
    const app = paths.app
    const add = async (name: string, marker: unknown, main = true): Promise<void> => {
      await mkdir(join(app, name), { recursive: true })
      if (marker !== undefined) await writeFile(join(app, name, '.ready'), typeof marker === 'string' ? marker : JSON.stringify(marker))
      if (main) await writeFile(join(app, name, 'main.cjs'), '')
    }
    await add('0.1.0-aaaaaaaaaaaa', { version: '0.1.0', hash: `aaaaaaaaaaaa${'0'.repeat(52)}`, readyAt: 1 })
    await add('0.2.0-rc.1-bbbbbbbbbbbb', { version: '0.2.0-rc.1', hash: `bbbbbbbbbbbb${'0'.repeat(52)}`, readyAt: 2 })
    await add('0.3.0-cccccccccccc', { version: '0.3.0', hash: `cccccccccccc${'0'.repeat(52)}`, readyAt: 3 }, false) // 没有 main.cjs
    await add('0.4.0-dddddddddddd', undefined) // 没有 .ready
    await add('0.5.0-eeeeeeeeeeee', '{broken') // .ready 坏了
    await add('0.6.0-ffffffffffff', { version: '0.6.1', hash: `ffffffffffff${'0'.repeat(52)}`, readyAt: 4 }) // 版本和目录名不符
    await add('0.7.0-111111111111', { version: '0.7.0', hash: `222222222222${'0'.repeat(52)}`, readyAt: 5 }) // 哈希和目录名不符
    await add('staging-1', { version: '9.0.0', hash: 'x', readyAt: 9 })
    await add('boot', undefined)
    const fromBoot = boot.readyCopies(app).map(copy => copy.name)
    const fromHost = (await listReadyCopies(app)).map(copy => copy.name)
    expect(fromBoot).toEqual(['0.1.0-aaaaaaaaaaaa', '0.2.0-rc.1-bbbbbbbbbbbb'])
    expect(fromHost).toEqual(fromBoot)
  })
})

function runNode(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [script], { env: { PATH: process.env.PATH ?? '' }, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : null)
      resolve({ code, stdout, stderr })
    })
    child.on('error', () => {
      // 回调里已经处理。
    })
  })
}

describe('boot main.cjs', () => {
  it('loads the newest ready copy', async () => {
    await writeBootDir(paths.boot)
    const add = async (name: string, version: string, readyAt: number): Promise<void> => {
      await mkdir(join(paths.app, name), { recursive: true })
      await writeFile(join(paths.app, name, '.ready'), JSON.stringify({ version, hash: `${name.slice(-12)}${'0'.repeat(52)}`, readyAt }))
      await writeFile(join(paths.app, name, 'main.cjs'), "process.stdout.write('picked ' + require('node:path').basename(__dirname))\n")
    }
    await add('0.1.0-aaaaaaaaaaaa', '0.1.0', 50)
    await add('0.2.0-bbbbbbbbbbbb', '0.2.0', 10)
    await add('0.2.0-cccccccccccc', '0.2.0', 20)
    await add('0.2.0-rc.9-dddddddddddd', '0.2.0-rc.9', 99)
    const result = await runNode(join(paths.boot, 'main.cjs'))
    expect(result).toMatchObject({ code: 0, stdout: 'picked 0.2.0-cccccccccccc' })
  })

  it('exits with code 2 and a reason on stderr when no copy is ready', async () => {
    await writeBootDir(paths.boot)
    await mkdir(join(paths.app, '0.1.0-aaaaaaaaaaaa'), { recursive: true })
    const result = await runNode(join(paths.boot, 'main.cjs'))
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('no ready install copy')
  })
})
