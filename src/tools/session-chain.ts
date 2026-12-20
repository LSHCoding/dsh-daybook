// 工具调用的会话 ID 链（design-spec 10.4「范围解析」，审查 API G-7）。
//
// 小程序按「链上第一个绑定了对话记录的会话」判定范围。第一个是发起调用的会话（dsh 的 exec.agent.id，模型无法伪造），
// 后面依次是沿会话头 parentSession 往上的祖先：子代理会话据此找到用户开出的那段对话。最多 MAX_SESSION_CHAIN 个 ID
// （自己 + 5 层祖先）；遇到环就停。exec.agent 缺失时链为空，小程序按未附加范围处理。
//
// 第一层父会话直接读自己的会话头；更上层要按 ID 找别的会话的会话头：先找活着的（agents、sessions 服务），
// 父 Agent 已经下线时（dsh 允许用户直接继续一个子代理，父 Agent 不在线）再读持久化的会话头（sessionPersistence.stat）。

import type { Context } from '@deepseek-ai/cordis'
import { MAX_SESSION_CHAIN } from '../shared/tools.ts'

/** 会话头里用到的字段（dsh-session lib/types/types.d.ts 的 SessionHeader）。 */
export interface SessionHeaderLike {
  readonly parentSession?: string
  readonly cwd?: string
}

/** 发起工具调用的 Agent（dsh-agent lib/types/types.d.ts 的 Agent.id 与 runtime-types.d.ts 的 Agent.session）。 */
export interface CallerAgent {
  readonly id: string
  readonly session?: { readonly header?: SessionHeaderLike }
}

/** 按会话 ID 找它的父会话 ID；找不到或不是子会话时返回 undefined。 */
export type ParentLookup = (sessionId: string) => string | undefined | Promise<string | undefined>

/** dsh-agent lib/types/index.d.ts 的 AgentRegistry.get（服务名 agents）。 */
interface AgentRegistryLike {
  get(id: string): { readonly session?: { readonly header?: SessionHeaderLike } } | undefined
}

/** dsh-session lib/types/index.d.ts 的 SessionStore.get（服务名 sessions）。 */
interface SessionStoreLike {
  get(id: string): { readonly header?: SessionHeaderLike } | undefined
}

/** dsh-session-persistence lib/types/index.d.ts 的 SessionPersistence.stat（服务名 sessionPersistence）。 */
interface SessionPersistenceLike {
  stat(id: string, options?: { signal?: AbortSignal }): Promise<{ readonly header?: SessionHeaderLike } | undefined>
}

/** cordis 的 ctx.get 对没有类型声明的服务返回 any；统一转成 unknown，由调用处按用到的方法收窄（同 dsh-promptx）。 */
function optionalService(ctx: Context, name: string): unknown {
  return (ctx.get as (name: string) => unknown)(name)
}

function parentOf(header: SessionHeaderLike | undefined): string | undefined {
  const parent = header?.parentSession
  return typeof parent === 'string' && parent !== '' ? parent : undefined
}

function liveHeader(ctx: Context, id: string): SessionHeaderLike | undefined {
  try {
    const agent = (optionalService(ctx, 'agents') as AgentRegistryLike | undefined)?.get(id)
    if (agent?.session?.header !== undefined) return agent.session.header
  } catch {
    // 服务正在卸载等：当作找不到，继续试下一个来源。
  }
  try {
    return (optionalService(ctx, 'sessions') as SessionStoreLike | undefined)?.get(id)?.header
  } catch {
    return undefined
  }
}

/**
 * 从 dsh 的服务里找父会话：活着的会话优先，其次是持久化的会话头。除取消以外的失败都当作「没有父会话」。
 * signal 取消后抛出取消原因，不返回 undefined：stat 因取消而失败时看起来和「没有父会话」一样，会把链悄悄截短。
 */
export function createParentLookup(ctx: Context, signal?: AbortSignal): ParentLookup {
  return async (sessionId) => {
    signal?.throwIfAborted()
    const live = liveHeader(ctx, sessionId)
    if (live !== undefined) return parentOf(live)
    const persistence = optionalService(ctx, 'sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence === undefined) return undefined
    try {
      const snapshot = await persistence.stat(sessionId, signal === undefined ? {} : { signal })
      return parentOf(snapshot?.header)
    } catch {
      signal?.throwIfAborted()
      return undefined
    }
  }
}

/**
 * 只有会话 ID（没有 Agent 对象）时构造会话链：会话芯片按页面给的会话 ID 问范围，要和工具走同一条链。
 * 先查这个会话自己的父会话，再接着往上走。
 */
export async function buildSessionChainOf(sessionId: string, lookupParent: ParentLookup, signal?: AbortSignal): Promise<string[]> {
  let first: string | undefined
  try {
    first = await lookupParent(sessionId)
  } catch {
    first = undefined
  }
  signal?.throwIfAborted()
  return await buildSessionChain({ id: sessionId, session: { header: first === undefined || first === '' ? {} : { parentSession: first } } }, lookupParent, signal)
}

/**
 * 构造会话 ID 链：[自己, 父, 祖父, …]，最多 MAX_SESSION_CHAIN 个，遇到重复的 ID（环）就停。
 * 查某一层的父会话失败时就停在那一层：链短一点最多让小程序按未附加范围处理，不让整个工具调用失败。
 * signal 取消后以取消原因拒绝，不交出走到一半的链：短链可能漏掉持有范围的那个祖先会话，调用方不能拿它去发请求。
 */
export async function buildSessionChain(
  agent: CallerAgent | undefined,
  lookupParent: ParentLookup,
  signal?: AbortSignal,
): Promise<string[]> {
  if (agent === undefined || agent.id === '') return []
  const chain = [agent.id]
  const seen = new Set(chain)
  let parent = parentOf(agent.session?.header)
  while (parent !== undefined && chain.length < MAX_SESSION_CHAIN && !seen.has(parent)) {
    chain.push(parent)
    seen.add(parent)
    if (chain.length >= MAX_SESSION_CHAIN) break
    let next: string | undefined
    try {
      next = await lookupParent(parent)
    } catch {
      next = undefined
    }
    signal?.throwIfAborted()
    parent = typeof next === 'string' && next !== '' ? next : undefined
  }
  return chain
}
