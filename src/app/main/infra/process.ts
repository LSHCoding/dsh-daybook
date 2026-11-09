// 主进程基础设施里几个模块共用的小工具：系统错误码、进程是否存活、运行一个外部命令。
// pidAlive、errnoCode 改编自 dsh-promptx 的 src/companion/process-utils.ts（同一维护者，MIT）。

import { execFile } from 'node:child_process'

/** pid 的合法范围（Linux 的 pid_max 上限是 2^22，各平台都不超过 int32）。 */
export const MAX_PID = 0x7fffffff

/** Node 系统错误的 code（ENOENT、EEXIST 等）；没有时为 undefined。 */
export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code: unknown = error.code
  return typeof code === 'string' ? code : undefined
}

/** 错误信息的第一行，截断到 300 字。只用于 ErrorInfo.detail：这里只会是系统错误信息，不含用户内容。 */
export function errorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error'
  return (message.split('\n', 1)[0] ?? '').slice(0, 300)
}

/**
 * pid 对应的进程是否还在。只有 ESRCH（没有这个进程）算不在；EPERM（进程在、但属于别的用户）和其他错误都按存活处理：
 * 卡死接管宁可多等，也不能把一个活着的进程当成已经退出。
 * pid 不合法（0、负数、超范围）时返回 false：process.kill(0, …) 会发给整个进程组，绝不能调用。
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoCode(error) !== 'ESRCH'
  }
}

export interface RunResult {
  /** 退出码；没能启动、被超时结束时为 null。 */
  code: number | null
  stdout: string
  /** 失败原因的第一行（系统错误信息），成功时为 null。 */
  error: string | null
}

/** 运行外部命令：参数数组、不经 shell、不弹窗口，带超时。从不拒绝，失败写在结果里。 */
export type CommandRunner = (file: string, args: readonly string[], options: { timeoutMs: number }) => Promise<RunResult>

/** 输出上限：ps、PowerShell 的输出只有一行命令行，icacls 只有几行状态。 */
const MAX_OUTPUT_BYTES = 1024 * 1024

export const runCommand: CommandRunner = (file, args, options) => new Promise<RunResult>((resolve) => {
  try {
    execFile(file, [...args], {
      timeout: options.timeoutMs,
      windowsHide: true,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
      shell: false,
    }, (error, stdout) => {
      if (error === null) {
        resolve({ code: 0, stdout, error: null })
        return
      }
      resolve({ code: typeof error.code === 'number' ? error.code : null, stdout, error: errorLine(error) })
    })
  } catch (error) {
    // execFile 对不合法的参数（例如参数里有 NUL）同步抛出。
    resolve({ code: null, stdout: '', error: errorLine(error) })
  }
})
