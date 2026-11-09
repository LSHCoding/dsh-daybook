// 运行系统自带的小工具并取回输出：ps、PowerShell（读进程的完整参数，design-spec 5.4）、taskkill（结束卡死的小程序）、
// icacls（Windows 上收紧数据目录权限，5.1）。不经 shell，参数用数组（13「子进程参数注入」）。
// 和 runtime.ts 的 runTool 一样，ChildProcess 和它的管道一创建就挂 error 监听：可执行文件不存在（ENOENT）、
// 没有权限（EACCES）时 Node 发 error 事件，没人接就是未捕获的异常，会让整个 dsh 退出。

import { spawn } from 'node:child_process'
import { win32 } from 'node:path'

import { errnoCode, errorDetail } from './process-utils.ts'

export interface ExecResult {
  /** 退出码；被信号结束、超时或根本没起来时为 null。 */
  code: number | null
  stdout: string
  /** 没起来（ENOENT 等）或超时时的原因，只含系统错误码，不含输出。 */
  error?: string
}

export interface ExecOptions {
  timeoutMs: number
  /** 不传时只给 toolEnv 挑出的变量。 */
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** stdout 最多留这么多字节，多出的丢掉（进程列表、命令行不会更长）。 */
  maxOutputBytes?: number
}

export type ExecTool = (command: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>

const DEFAULT_MAX_OUTPUT = 256 * 1024

/** 运行一个工具，等它结束。从不拒绝：起不来、超时、被中止都体现在结果里。 */
export const execTool: ExecTool = (command, args, options) => new Promise<ExecResult>((resolve) => {
  const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
  const chunks: Buffer[] = []
  let length = 0
  let settled = false
  let child: ReturnType<typeof spawn> | null = null
  const stop = (): void => {
    try {
      child?.kill()
    } catch {
      // 进程已经结束。
    }
  }
  // 计时器先建好：spawn 同步失败时 finish 里要清掉它（放在 spawn 之后建，finish 会碰到还没初始化的常量）。
  const timer = setTimeout(() => {
    stop()
    finish({ code: null, stdout: '', error: 'timeout' })
  }, options.timeoutMs)
  timer.unref()
  const onAbort = (): void => {
    stop()
    finish({ code: null, stdout: '', error: 'aborted' })
  }
  const finish = (result: ExecResult): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    resolve(result)
  }
  if (options.signal?.aborted === true) {
    finish({ code: null, stdout: '', error: 'aborted' })
    return
  }
  try {
    child = spawn(command, [...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      windowsHide: true,
      env: options.env ?? toolEnv(process.platform),
    })
  } catch (error) {
    finish({ code: null, stdout: '', error: errnoCode(error) ?? errorDetail(error) })
    return
  }
  child.on('error', (error) => {
    finish({ code: null, stdout: '', error: errnoCode(error) ?? errorDetail(error) })
  })
  child.stdout?.on('error', () => {
    // 只用来收集输出；读不到时按没有输出处理，结果由 close 事件给出。
  })
  child.stdout?.on('data', (chunk: Buffer) => {
    if (length >= limit) return
    chunks.push(chunk)
    length += chunk.length
  })
  child.on('close', (code) => {
    finish({ code, stdout: Buffer.concat(chunks).subarray(0, limit).toString('utf8') })
  })
  options.signal?.addEventListener('abort', onAbort, { once: true })
})

/** Windows 的环境变量名不区分大小写（`Path` 和 `PATH` 是同一个）。传进来的可能是普通对象，自己再按不区分大小写找一遍。 */
export function envValue(env: NodeJS.ProcessEnv, name: string, ignoreCase: boolean): string | undefined {
  const exact = env[name]
  if (exact !== undefined || !ignoreCase) return exact
  const wanted = name.toUpperCase()
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === wanted)
  return key === undefined ? undefined : env[key]
}

/**
 * 系统工具的环境变量：只有 PATH，Windows 上再加启动系统组件必需的几个（SystemRoot 缺了 Winsock 等初始化不了，
 * PowerShell 要 USERPROFILE、LOCALAPPDATA 放模块缓存），语言环境固定成 C，输出格式不随用户设置变化。
 * 不继承 Host 的其余变量：dsh 会把启动目录 .env 里的值合进 process.env（同 runtime.ts 的 toolEnv）。
 */
export function toolEnv(platform: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const windows = platform === 'win32'
  const names = windows
    ? ['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'PATHEXT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'USERNAME', 'ComSpec']
    : ['PATH']
  const env: NodeJS.ProcessEnv = {}
  for (const name of names) {
    const value = envValue(source, name, windows)
    if (value !== undefined) env[name] = value
  }
  env.LANG = 'C'
  env.LC_ALL = 'C'
  return env
}

/** `%SystemRoot%`，取不到时用 C:\Windows。 */
export function systemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return envValue(env, 'SystemRoot', true) ?? 'C:\\Windows'
}

/** Windows 系统目录下的工具（icacls.exe、taskkill.exe）用绝对路径调用，不按 PATH 查找。 */
export function system32(tool: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(systemRoot(env), 'System32', tool)
}
