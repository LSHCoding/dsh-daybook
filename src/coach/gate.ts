// 教练会话的工具审批闸门（design-spec 10.3「教练会话的工具闸门」、D35、红线 4）。
//
// 从小程序开出的 dsh 会话工作目录是 <dsh>/daybook/coach。dsh 自带的文件、命令等工具能直接读到 <dsh>/daybook 下的整个数据库，
// 绕过小程序的范围判定；所以调用方会话的 header.cwd 在这个目录里（子代理默认继承同一个工作目录）时，白名单以外的工具
// 一律要用户在 dsh 里逐次批准。没有审批应答方时 dsh 把 ask 当作拒绝（关闭失败）。
// 判定只看会话头里不可变的创建目录：会话中途切换工作目录也逃不出闸门；不依赖小程序在线。
// 已知边界：模型给子代理显式指定别的工作目录时，子代理里的调用不归闸门管；但开子代理本身是非白名单工具，已经要用户批准。

import { isAbsolute, join, posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { TOOL_NAMES } from '../shared/tools.ts'
import { tCoach } from './strings.ts'

/** 教练会话的工作目录名：<dsh>/daybook/coach（design-spec 5.1）。 */
export const COACH_DIR_NAME = 'coach'

/**
 * 教练会话的工作目录。daybookHome 是 <dsh>/daybook（小程序的 --daybook-home）。开对话（start.ts）和闸门必须用同一个字符串：
 * dsh 复用空白会话时按字符串比较工作目录。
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
 * 代价：ptc 预设下模型只能直接调用 run_code，教练会话里每个程序都要用户批准一次；没有审批应答方时被拒绝（关闭失败）。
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
    // reason 进审计记录，没有审批应答方时也是给模型看的拒绝理由，用英文；displayReason 是审批框里按界面语言显示的文字。
    reason: tCoach('en', 'gate.reason', { tool: call.name }),
    displayReason: { en: tCoach('en', 'gate.displayReason'), zh: tCoach('zh', 'gate.displayReason') },
  }
}

export interface CoachGateOptions {
  /** <dsh>/daybook/coach 的绝对路径（coachDirOf 的结果，开对话时传给 sessionController.create 的同一个字符串）。 */
  coachDir: string
}

/**
 * 注册 tools/pre-execute 瀑布监听（在 ctx.inject(['tools'], …) 里，tools 服务消失或插件卸载时一起注销）。
 * 监听放在最外层（prepend），先让其余策略给出决定，再只把「允许」升级成「询问」：别的策略已经拒绝、取消或要询问的，
 * 原样保留，闸门不会把更严格的决定放宽（直接返回 ask 会让用户的一次批准盖过别的策略的拒绝）。不归闸门管的调用直接 next()。
 */
export function applyCoachGate(ctx: Context, options: CoachGateOptions): void {
  const { coachDir } = options
  // 相对路径会让 isWithinDir 永远不成立，闸门就悄悄失效了：这是 Host 组装的错误，尽早抛出。
  if (!isAbsolute(coachDir)) throw new TypeError('coachDir must be an absolute path')
  ctx.inject(['tools'], (child) => {
    child.on('tools/pre-execute', async (exec, next) => {
      const decision = coachGateDecision(exec, coachDir)
      if (decision === null) return next()
      const downstream = await next()
      return downstream.kind === 'allow' ? decision : downstream
    }, { prepend: true })
  })
}
