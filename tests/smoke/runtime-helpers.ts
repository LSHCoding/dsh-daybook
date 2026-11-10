// 冒烟测试共用的准备工作：仓库与构建产物的位置、用 Host 同一套 RuntimeManager 准备 Electron 运行时、读 JSON 与口令文件。
// 从 companion.smoke.ts 挪出来，路径 A 的冒烟（path-a.smoke.ts）也用。

import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { RuntimeManager, type RuntimeInstall, type RuntimeLogger } from '../../src/companion/runtime.ts'
import type { RuntimeSourceSetting } from '../../src/shared/panel.ts'
import { withOutput, type CompanionProcess } from './companion-helpers.ts'

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const appDir = join(repoRoot, 'lib', 'app')
export const built = existsSync(join(appDir, 'main.cjs'))

const TOKEN_WAIT_MS = 5_000

const smokeLogger: RuntimeLogger = {
  debug: () => undefined,
  info: (message, ...args) => {
    console.log(`[smoke] runtime: ${format(message, ...args)}`)
  },
  warn: (message, ...args) => {
    console.warn(`[smoke] runtime: ${format(message, ...args)}`)
  },
  error: (message, ...args) => {
    console.error(`[smoke] runtime: ${format(message, ...args)}`)
  },
}

function envSetting(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value.trim() === '' ? undefined : value
}

function runtimeSource(): RuntimeSourceSetting {
  const value = envSetting('DAYBOOK_SMOKE_RUNTIME_SOURCE') ?? 'auto'
  if (value === 'auto' || value === 'mirror' || value === 'official') return value
  throw new Error(`DAYBOOK_SMOKE_RUNTIME_SOURCE must be auto, mirror or official, got ${JSON.stringify(value)}`)
}

/** 用 Host 同一套 RuntimeManager 准备运行时：已经装好时直接返回，否则下载、校验、解压、核对清单、写 .ready。 */
export async function obtainRuntime(): Promise<RuntimeInstall> {
  const source = runtimeSource()
  const root = envSetting('DAYBOOK_SMOKE_RUNTIME_DIR') ?? join(repoRoot, '.smoke-runtime')
  const manager = new RuntimeManager({ root, getSource: () => source, logger: smokeLogger })
  let lastPercent = -1
  const off = manager.onChange((status) => {
    if (status.state !== 'downloading' || status.received === undefined || status.total === undefined) return
    const percent = Math.floor((status.received / status.total) * 10) * 10
    if (percent === lastPercent) return
    lastPercent = percent
    console.log(`[smoke] downloading the Electron runtime from ${status.source ?? 'unknown'}: ${percent}%`)
  })
  try {
    const install = await manager.ensure()
    console.log(`[smoke] Electron ${manager.status().version} ready in ${install.dir}`)
    return install
  } finally {
    off()
    manager.dispose()
  }
}

export function readJson(path: string, what: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error(`cannot read ${what} at ${path} (run pnpm build): ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function readToken(path: string, proc: CompanionProcess): Promise<string> {
  const deadline = Date.now() + TOKEN_WAIT_MS
  for (;;) {
    try {
      return (await readFile(path, 'utf8')).trim()
    } catch (error) {
      if (Date.now() > deadline) throw withOutput(`cannot read run/token: ${error instanceof Error ? error.message : String(error)}`, proc)
      await delay(100)
    }
  }
}
