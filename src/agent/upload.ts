// daybook 的会话不进 dsh 的会话日志上传（V0.1.9 design-spec 3）。用官方 DeepSeek 接口时，dsh 默认在请求里附带整段会话日志，
// 里面有用户的原话、材料和规则文件；用户没有同意过把它们再传一份，所以把自己的会话排除掉，别的会话不动。
//
// 两种会话：daybook 预设的（按日志里记的预设和工作目录认，dsh 重启后的第一次请求也算数），
// 和小程序「和教练聊」开的（用的是用户默认的预设，按工作目录 <dsh>/daybook/coach 认，和审批闸门同一个判定）。

import { realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { isWithinDir } from '../coach/index.ts'
import { PRESET_ID, serviceOf } from './dsh.ts'

/** dirs 是绝对路径：从小程序开的会话的工作目录。 */
export function excludeFromUpload(ctx: Context, dirs: readonly string[]): void {
  ctx.inject(['sessionLogDeepSeek', 'sessions'], (child) => {
    // registerExclusion 把登记挂在调用方的 fiber 上，插件卸载时自动撤掉。
    serviceOf(child, 'sessionLogDeepSeek')?.registerExclusion(({ sessionId }) => {
      const session = serviceOf(child, 'sessions')?.get(sessionId)
      if (session === undefined) return false
      if (serviceOf(child, 'agentPresets')?.presetForSession(session) === PRESET_ID) return true
      const cwd = session.header?.cwd
      // 会话头里记的是 realpath 之后的目录（同 coach/gate.ts），两种写法都比。
      return cwd !== undefined && dirs.some(dir => isWithinDir(cwd, dir) || isWithinDir(cwd, realDir(dir)))
    })
  })
}

function realDir(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    return dir
  }
}
