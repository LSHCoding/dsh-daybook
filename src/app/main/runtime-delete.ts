// 退出时删除运行时（design-spec 5.2「删除」两行，审查 SEC-05）。不拼 shell 命令。
// - 小程序先写待删标记 runtime/.delete-requested（和 Host 的 RuntimeManager 的 DELETE_REQUEST_FILE 同名），再发
//   bye { reason: 'runtime-delete' } 后退出；连着的 Host 等小程序的 pid 退出后删除运行时、进入暂停（删完会把标记一起删掉）。
//   Host 中途出了问题也不要紧：标记留着，下次插件启动时 RuntimeManager 先处理它；
// - 没有 Host 连着时：macOS、Linux 上小程序在 app.exit() 之前自己删（每个版本目录先删 .ready，Host 和引导入口就不会把删到一半的
//   目录当成可用的运行时；POSIX 允许删除正在运行的程序的文件，进程马上就退出）；Windows 上删不了正在用的文件，只留下标记。

import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureSecureDir, writeFileAtomic } from './perms.ts'

/** 和 Host 的 RuntimeManager 认的版本目录名一致：`<版本>-<平台>-<架构>`。别的目录（用户自己放的东西）不碰。 */
const VERSION_DIR = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(?:darwin|linux|win32)-(?:x64|arm64)$/

/** 写待删标记（空文件，0600）。runtime/ 不在时建成 0700。 */
export function markRuntimeDelete(runtimeDir: string, marker: string): void {
  ensureSecureDir(runtimeDir)
  writeFileAtomic(marker, '')
}

export interface RuntimeDeleteResult {
  removed: string[]
  failed: string[]
}

/** 没有 Host 时自己删：版本目录（先删 .ready）、下载目录；全部删掉才删标记，否则留着标记让 Host 下次再删。 */
export function deleteRuntimeNow(runtimeDir: string, marker: string): RuntimeDeleteResult {
  const result: RuntimeDeleteResult = { removed: [], failed: [] }
  let entries
  try {
    entries = readdirSync(runtimeDir, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !VERSION_DIR.test(entry.name)) continue
    const dir = join(runtimeDir, entry.name)
    try {
      rmSync(join(dir, '.ready'), { force: true })
      rmSync(dir, { recursive: true, force: true })
      result.removed.push(entry.name)
    } catch {
      result.failed.push(entry.name)
    }
  }
  try {
    rmSync(join(runtimeDir, 'downloads'), { recursive: true, force: true })
  } catch {
    result.failed.push('downloads')
  }
  if (result.failed.length === 0) rmSync(marker, { force: true })
  return result
}
