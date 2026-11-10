// 正在运行的这份小程序的版本和构建哈希（design-spec 5.3）。读副本自己的 package.json 和 build.json（相对主进程包的 __dirname），
// 坑：不能用 app.getVersion()、app.getAppPath()——经引导目录 app/boot 启动时它们指向引导目录，那里的 package.json 没有版本号，
// 发现文件里的 appDir 也会错成引导目录，Host 清理旧副本时就会把真正在用的那份删掉。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface AppInfo {
  /** 主进程包所在的目录（安装副本目录，开发时是 lib/app）。 */
  dir: string
  version: string
  /** lib/app/ 全部文件的 SHA-256（scripts/build-app.mjs 写的 build.json）；读不到时为空串。 */
  build: string
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?$/
const HASH = /^[0-9a-f]{64}$/

export function readAppInfo(dir: string): AppInfo {
  const version = readJson(join(dir, 'package.json'))?.version
  const build = readJson(join(dir, 'build.json'))?.hash
  return {
    dir,
    version: typeof version === 'string' && VERSION.test(version) ? version : '0.0.0',
    build: typeof build === 'string' && HASH.test(build) ? build : '',
  }
}
