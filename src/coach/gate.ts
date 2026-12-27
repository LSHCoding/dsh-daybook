// 教练会话的工具审批闸门（design-spec 10.3「教练会话的工具闸门」、D35、红线 4）。
//
// 从小程序开出的 dsh 会话工作目录是 <dsh>/daybook/coach。dsh 自带的文件、命令等工具能直接读到 <dsh>/daybook 下的整个数据库，
// 绕过小程序的范围判定；所以调用方会话的 header.cwd 在这个目录里时，白名单以外的工具
// 一律要用户在 dsh 里逐次批准。没有 dsh 页面在线、等一会儿也没有等到时拒绝：装了网页那套的 profile 里，页面是审批的应答方，
// 一个页面都没开时 dsh 不会把 ask 当作拒绝，而是一直等到有页面来批，这一轮就停在那里（0.3.0-rc.1 实测，
// Dev-Docs/V0.1.9/reference/dsh-trial.md 第 3 节）。拒绝会回给模型，它可以改用 daybook 的工具接着说。
// 要等一会儿，是因为小程序开对话时先把第一句话发给模型，拿到会话 ID 才去打开 dsh 页面：模型第一次调工具几乎总在页面打开之前。
// 判定只看会话头里不可变的创建目录：会话中途切换工作目录也逃不出闸门；不依赖小程序在线。
// dsh 0.3 已移除 working_directory 工具和子代理的 cwd 参数，子代理沿用父会话头里的 cwd；运行中切换目录或执行主机
// （change_host 本身是非白名单工具，要审批）都不改会话头里的 cwd，闸门只看它。
// dsh 0.3 在会话头里记录规范化（realpath）后的 cwd，所以教练目录经符号链接、8.3 短名等非规范路径到达时，
// 头里的 cwd 与 coachDir 字符串不同：闸门同时比对原始路径和解析后的真实路径。

import { realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { TOOL_NAMES } from '../shared/tools.ts'
import { tCoach } from './strings.ts'

/** 教练会话的工作目录名：<dsh>/daybook/coach（design-spec 5.1）。 */
export const COACH_DIR_NAME = 'coach'

/**
 * 教练会话的工作目录。daybookHome 是 <dsh>/daybook（小程序的 --daybook-home）。开对话（start.ts）和闸门用同一个字符串；
 * dsh 0.3 复用空白会话时用 namesDirectory 比较目录，并把规范化后的路径写进会话头，所以闸门另外比对 realpath。
 */
export function coachDirOf(daybookHome: string): string {
  return join(daybookHome, COACH_DIR_NAME)
}

/**
 * 教练会话里不需要审批的工具：五个 daybook_* 工具、skill、ask_user_question、todo_write。名字已在 dsh 0.2.2-rc.1 的
 * dsh-tool-skill、dsh-tool-ask-user、dsh-tool-todo 里核对。
 *
 * PTC 的传输工具 run_code 故意不在白名单里（偏离 design-spec 10.3 的白名单，待维护者复核）。它运行模型写的 Node 程序：
 * 程序调用的工具绑定会再逐个经过这个闸门，但程序自己的 node:fs、node:sqlite 等操作不经过工具注册表
 * （dsh-ptc-runtime-node README「Direct filesystem … operations remain Node operations」）；dsh-sandbox-local 只限制写
 * （macOS 的 Seatbelt 配置是 allow default 加 deny file-write*，Windows 的读不受限），程序能直接读
 * <dsh>/daybook/data/daybook.db。放行它就等于让模型绕过范围判定（红线 4）。
 * 代价：ptc 预设下模型只能直接调用 run_code，教练会话里每个程序都要用户批准一次；没有 dsh 页面在线时被拒绝。
 */
export const COACH_TOOL_WHITELIST: ReadonlySet<string> = new Set<string>([
  ...TOOL_NAMES,
  'skill',
  'ask_user_question',
  'todo_write',
])

/**
 * child 是否等于 parent 或在它下面。两边都要是绝对路径；先规范化（去掉 .、..、多余和末尾的分隔符），
 * 再按「整段目录名」比较：<dsh>/daybook/coach-evil 不算在 <dsh>/daybook/coach 下面。
 * macOS、Windows 的文件系统默认不区分大小写，这两个平台上比较前统一转小写，并统一 Unicode 规范形式（macOS 的路径可能是分解形式）。
 * 在区分大小写的卷上多判成「在下面」只会多要一次审批，方向是安全的。
 */
export function isWithinDir(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const path = platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(child) || !path.isAbsolute(parent)) return false
  const foldCase = platform === 'win32' || platform === 'darwin'
  const normalize = (value: string): string => {
    const resolved = path.resolve(value)
    return foldCase ? resolved.normalize('NFC').toLowerCase() : resolved
  }
  const target = normalize(child)
  const base = normalize(parent)
  if (target === base) return true
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`
  return target.startsWith(prefix)
}

/** 闸门用到的调用信息：dsh-tools 的 ToolExecution 的子集（exec.agent.session.header.cwd 来自 dsh-session 的 SessionHeader）。 */
export interface GateCall {
  readonly name: string
  readonly agent?: { readonly session?: { readonly header?: { readonly cwd?: string } } }
}

/** 需要审批时返回 ask 决定；不归闸门管的调用返回 null（由调用方交给下一个监听）。 */
export function coachGateDecision(call: GateCall, coachDir: string, platform?: NodeJS.Platform): PreToolDecision | null {
  if (COACH_TOOL_WHITELIST.has(call.name)) return null
  const cwd = call.agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || !isWithinDir(cwd, coachDir, platform)) return null
  return {
    kind: 'ask',
    // reason 进审计记录，被拒绝时也给模型看，用英文；displayReason 是审批框里按界面语言显示的文字。
    reason: tCoach('en', 'gate.reason', { tool: call.name }),
    displayReason: { en: tCoach('en', 'gate.displayReason'), zh: tCoach('zh', 'gate.displayReason') },
  }
}

export interface CoachGateOptions {
  /** <dsh>/daybook/coach 的绝对路径（coachDirOf 的结果，开对话时传给 sessionController.create 的同一个字符串）。 */
  coachDir: string
  /** 现在有没有 dsh 页面在线（能让用户批准）。 */
  canAsk: () => boolean
  /** 页面打开、关闭时通知（多通知几次没关系，收到后再看 canAsk）；返回取消订阅的函数。 */
  onPagesChange: (listener: () => void) => () => void
  /** 没有页面在线时最多等多久，测试时调整。 */
  pageWaitMs?: number | undefined
}

/** 够浏览器或桌面版启动、加载完页面。 */
const PAGE_WAIT_MS = 20_000

/** 等到有 dsh 页面在线、时间到或者被中止；返回那时有没有页面在线。 */
function waitForPage(options: CoachGateOptions, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', settle)
      unsubscribe()
      resolve(options.canAsk())
    }
    const timer = setTimeout(settle, options.pageWaitMs ?? PAGE_WAIT_MS)
    // 计时器不应阻止进程退出（写法同 start.ts 的 settleWithin）。
    ;(timer as { unref?: () => void }).unref?.()
    const unsubscribe = options.onPagesChange(() => {
      if (options.canAsk()) settle()
    })
    signal.addEventListener('abort', settle, { once: true })
    // 已经中止的信号不会再触发事件。
    if (signal.aborted) settle()
  })
}

/**
 * 注册 tools/pre-execute 瀑布监听（在 ctx.inject(['tools'], …) 里，tools 服务消失或插件卸载时一起注销）。
 * 监听放在最外层（prepend），先让其余策略给出决定，再只把「允许」升级成「询问」：别的策略已经拒绝、取消或要询问的，
 * 原样保留，闸门不会把更严格的决定放宽（直接返回 ask 会让用户的一次批准盖过别的策略的拒绝）。不归闸门管的调用直接 next()。
 * 等不到页面时，「允许」和「询问」都变成拒绝（见文件开头）；一个会话只等一次，不让模型每换个写法重试都再等一遍。
 * 问出去之后页面才关掉的不管：请求还挂在 dsh 里，再打开页面就能批。
 */
export function applyCoachGate(ctx: Context, options: CoachGateOptions): void {
  const { coachDir, canAsk } = options
  // 相对路径会让 isWithinDir 永远不成立，闸门就悄悄失效了：这是 Host 组装的错误，尽早抛出。
  if (!isAbsolute(coachDir)) throw new TypeError('coachDir must be an absolute path')
  // 懒解析：coachDir 在装插件时可能还没创建；失败不缓存，目录创建后下一次调用就能解析到。
  let realCoachDir: string | undefined
  const resolveReal = async (): Promise<string | undefined> => {
    if (realCoachDir !== undefined) return realCoachDir
    try {
      realCoachDir = await realpath(coachDir)
    } catch {
      // 目录不存在或不可读：只用原始路径比对
    }
    return realCoachDir
  }
  /** 等过一次、没等到页面的会话。 */
  const waitedInVain = new WeakSet<object>()
  ctx.inject(['tools'], (child) => {
    const unloaded = new AbortController()
    child.effect(() => () => {
      unloaded.abort()
    }, 'daybook: coach gate waits')
    child.on('tools/pre-execute', async (exec, next) => {
      // 坑：dsh 0.3 的会话头记录 realpath，macOS 的 /var -> /private/var 之类的情形下只比原始 coachDir 会悄悄失效，
      // 教练会话里的非白名单工具就不经审批了。
      let decision = coachGateDecision(exec, coachDir)
      // 白名单工具不论在哪个会话都放行，不必为它们解析路径（教练目录还没建时每次都会多一次系统调用）。
      if (decision === null && !COACH_TOOL_WHITELIST.has(exec.name)) {
        const real = await resolveReal()
        if (real !== undefined && real !== coachDir) decision = coachGateDecision(exec, real)
      }
      if (decision === null) return next()
      const downstream = await next()
      if (downstream.kind !== 'allow' && downstream.kind !== 'ask') return downstream
      if (!canAsk()) {
        // 归闸门管的调用一定带着 agent（coachGateDecision 从它的会话头判定）。
        const session = exec.agent ?? exec
        const online = !waitedInVain.has(session) && await waitForPage(options, AbortSignal.any([exec.signal, unloaded.signal]))
        // 等的时候用户停掉了这一轮。
        if (exec.signal.aborted) return { kind: 'cancel' }
        if (!online) {
          waitedInVain.add(session)
          return { kind: 'deny', reason: tCoach('en', 'gate.noPage', { tool: exec.name }) }
        }
      }
      return downstream.kind === 'allow' ? decision : downstream
    }, { prepend: true })
  })
}
