// 有没有比正在运行的这份更新的安装副本，等着「重启小窗」生效（design-spec 5.3、5.8，app.state.updateAvailable）。
// 选副本的规则和引导目录的 main.cjs 一致：app/ 下目录名是「版本-哈希前 12 位」、.ready 里的版本和哈希与目录名对得上、
// main.cjs 存在的副本；按 SemVer、再按就绪时间取最新的一份。引导入口是 Host 生成的文件（src/companion/installer.ts），
// 小程序不能 import Host 的实现（AGENTS.md 代码分层），这里按同样的规则各写一份，改规则时两处一起改。
// 「更新」的判定同 Host 的 hostOutdated：版本号更大，或版本号相同但构建哈希不同（开发中的新构建）。

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compareSemver } from '../../shared/version.ts'

export interface ReadyCopy {
  /** 目录名 `<版本>-<哈希前 12 位>`。 */
  name: string
  dir: string
  version: string
  hash: string
  readyAt: number
}

/** 版本里可能有 `-`（预发布），所以从末尾取哈希。 */
const COPY_DIR = /^(.+)-([0-9a-f]{12})$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** app/ 下就绪的副本（目录名排序后依次检查，读不了的跳过）。 */
export function listReadyCopies(appRoot: string): ReadyCopy[] {
  let names: string[]
  try {
    names = readdirSync(appRoot)
  } catch {
    return []
  }
  const copies: ReadyCopy[] = []
  for (const name of names.sort()) {
    const match = COPY_DIR.exec(name)
    if (match === null) continue
    const dir = join(appRoot, name)
    let marker: unknown
    try {
      marker = JSON.parse(readFileSync(join(dir, '.ready'), 'utf8'))
    } catch {
      continue
    }
    if (!isRecord(marker)) continue
    const { version, hash, readyAt } = marker
    if (typeof version !== 'string' || version !== match[1] || typeof hash !== 'string' || hash.slice(0, 12) !== match[2]) continue
    if (typeof readyAt !== 'number' || !Number.isFinite(readyAt)) continue
    if (compareSemver(version, version) === null || !existsSync(join(dir, 'main.cjs'))) continue
    copies.push({ name, dir, version, hash, readyAt })
  }
  return copies
}

/** 引导入口会选的那一份：版本号更大的优先，相同时就绪时间更晚的优先，都相同时目录名靠前的。 */
export function newestCopy(copies: readonly ReadyCopy[]): ReadyCopy | null {
  let best: ReadyCopy | null = null
  for (const copy of copies) {
    if (best === null) {
      best = copy
      continue
    }
    const order = compareSemver(copy.version, best.version) ?? 0
    if (order > 0 || (order === 0 && copy.readyAt > best.readyAt)) best = copy
  }
  return best
}

export interface RunningCopy {
  /** 正在运行的副本目录（主进程包自己的 __dirname）。 */
  dir: string
  version: string
  /** 构建哈希（build.json）；开发时读不到为空串。 */
  build: string
}

/** 重启小窗后引导入口会换到一份更新的副本。 */
export function isUpdateAvailable(appRoot: string, running: RunningCopy): boolean {
  const newest = newestCopy(listReadyCopies(appRoot))
  if (newest === null || resolve(newest.dir) === resolve(running.dir)) return false
  const order = compareSemver(newest.version, running.version)
  if (order === null) return false
  if (order > 0) return true
  return order === 0 && running.build !== '' && newest.hash !== running.build
}
