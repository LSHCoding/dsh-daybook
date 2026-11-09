// 主进程的启动参数（design-spec 5.4「启动参数」）：
//   <Electron> <dsh>/daybook/app/boot --daybook-home=<dsh>/daybook [--daybook-launch=host|autostart|launcher]
//     [--daybook-open=main|capture] [--daybook-mode=smoke|e2e]
// 缺少 --daybook-home、或者它不是绝对路径时，入口在 stderr 写原因并以退出码 2 退出：不落到 Electron 默认的 userData，
// 也不在未知位置写任何文件（4.1 第 2 点）。Chromium 会往 argv 里追加自己的参数（例如 --original-process-start-time），
// 这里只认 --daybook- 开头的四个，别的原样忽略。

import { posix, win32 } from 'node:path'

export const ARG_PREFIX = {
  home: '--daybook-home=',
  launch: '--daybook-launch=',
  open: '--daybook-open=',
  mode: '--daybook-mode=',
} as const

/** 参数不合格时的退出码（design-spec 5.4 第 1 步）。 */
export const EXIT_CODE_BAD_ARGS = 2

export type LaunchSource = 'host' | 'autostart' | 'launcher'
export type OpenTarget = 'main' | 'capture'
export type RunMode = 'smoke' | 'e2e'

const LAUNCH_SOURCES: readonly LaunchSource[] = ['host', 'autostart', 'launcher']
const OPEN_TARGETS: readonly OpenTarget[] = ['main', 'capture']
const RUN_MODES: readonly RunMode[] = ['smoke', 'e2e']

export interface CompanionArgs {
  /** 数据目录 <dsh>/daybook，规范化后的绝对路径（拼路径用）。 */
  home: string
  /** 启动时收到的那个参数原文 `--daybook-home=...`：卡死接管按它逐个比较对方进程的参数（5.4），不按子串。 */
  homeArg: string
  launch: LaunchSource | null
  open: OpenTarget | null
  mode: RunMode | null
  /** 值不认识、被忽略的 daybook 参数名（只记参数名进日志，不记值）。 */
  ignored: string[]
}

export type ArgsProblem = 'missing-home' | 'relative-home' | 'conflicting-home'

export type ArgsResult = { ok: true; args: CompanionArgs } | { ok: false; problem: ArgsProblem; message: string }

const PROBLEM_MESSAGES: Readonly<Record<ArgsProblem, string>> = {
  'missing-home': '--daybook-home=<data dir> is required',
  'relative-home': '--daybook-home must be an absolute path',
  'conflicting-home': '--daybook-home was given more than once with different values',
}

function pick<T extends string>(allowed: readonly T[], value: string): T | null {
  return allowed.find(item => item === value) ?? null
}

/**
 * 解析主进程的 argv（process.argv 整个传进来即可：可执行文件、引导目录这些不以 --daybook- 开头的项会被跳过）。
 * 同一个参数出现多次时：--daybook-home 的值不一致按错误处理（不知道该用哪个数据目录），其余取最后一个合法值。
 */
export function parseArgs(argv: readonly string[], platform: NodeJS.Platform = process.platform): ArgsResult {
  const path = platform === 'win32' ? win32 : posix
  let homeArg: string | null = null
  let launch: LaunchSource | null = null
  let open: OpenTarget | null = null
  let mode: RunMode | null = null
  const ignored: string[] = []

  for (const arg of argv) {
    if (arg.startsWith(ARG_PREFIX.home)) {
      if (homeArg !== null && homeArg !== arg) return problem('conflicting-home')
      homeArg = arg
    } else if (arg.startsWith(ARG_PREFIX.launch)) {
      launch = pick(LAUNCH_SOURCES, arg.slice(ARG_PREFIX.launch.length)) ?? note(ignored, 'launch', launch)
    } else if (arg.startsWith(ARG_PREFIX.open)) {
      open = pick(OPEN_TARGETS, arg.slice(ARG_PREFIX.open.length)) ?? note(ignored, 'open', open)
    } else if (arg.startsWith(ARG_PREFIX.mode)) {
      mode = pick(RUN_MODES, arg.slice(ARG_PREFIX.mode.length)) ?? note(ignored, 'mode', mode)
    }
  }

  if (homeArg === null) return problem('missing-home')
  const raw = homeArg.slice(ARG_PREFIX.home.length)
  if (raw === '' || raw.includes('\0')) return problem('missing-home')
  if (!path.isAbsolute(raw)) return problem('relative-home')
  return { ok: true, args: { home: path.resolve(raw), homeArg, launch, open, mode, ignored } }
}

/** 值不认识时记下参数名，沿用之前的合法值。 */
function note<T>(ignored: string[], name: string, previous: T): T {
  if (!ignored.includes(name)) ignored.push(name)
  return previous
}

function problem(kind: ArgsProblem): ArgsResult {
  return { ok: false, problem: kind, message: PROBLEM_MESSAGES[kind] }
}

/** `--daybook-home=<home>` 参数原文（自启登记、启动入口按同一种写法拼参数）。 */
export function homeArgument(home: string): string {
  return `${ARG_PREFIX.home}${home}`
}
