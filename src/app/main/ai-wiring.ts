// 把 AI 链路接进小程序主进程（design-spec 6、8.2、10.3、10.4、10.9）。只有这一个模块，入口 index.ts 里一行调用：
// 并行开发的切片不必同时改入口和主程序（companion.ts 的 extend）。
// - 渲染进程方法：materials.*、conversations.*、proposals.*（主进程的 IPC 分发先核对来源窗口和白名单，领域服务再校验字段）；
// - Host → 小程序请求：tool.*、scope.summary、conversation.bindSession（socket 服务先核对认证；bindSession 另由 host-hub
//   核对是同一条连接上在途的 coach.start，审查 SEC-12）；
// - 启动收尾：没开成、结果不明的对话记录（10.3 第 7 步）；AppStatus 的待确认数和新建议的提示（10.9）。
// 开对话、生成都发给选定的 Host（审查 SEC-09）；「在 dsh 里打开」发给对话记录所属的 profile（需求覆盖审查 18）。

import type { DatabaseSync } from 'node:sqlite'
import type { PartialAppHandlers } from '../../shared/app-api.ts'
import { DaybookError } from '../../shared/errors.ts'
import type { Companion, CompanionExtension, CompanionExtensionHost } from './companion.ts'
import { createAiDomain, type AiDomain } from './domain/ai/index.ts'
import type { CoachPort, DshPort, HostCaller } from './domain/conversations.ts'
import type { HostConnection, HostRequestHandlers } from './ipc-server.ts'

export interface AiWiringOptions {
  /** 扩展创建之后调一次，把 ai() 交给 MCP 扩展（V0.1.4：Agent 的写入走建议路径）。 */
  onReady?: (ai: () => AiDomain) => void
}

/** 入口里调用一次（start 之前或之后都可以）。 */
export function wireAi(companion: Companion, options: AiWiringOptions = {}): void {
  companion.extend(host => createAiExtension(host, options))
}

/** 开对话的发送目标（选定的 Host，或界面指定的那条连接）现在不可用时先报错，不留下空记录。 */
function coachPort(host: CompanionExtensionHost): CoachPort {
  return {
    ensureTarget: (hostId) => {
      const status = host.hub.status()
      if (status.hosts.length === 0) throw new DaybookError('daybook/host/offline')
      const online = hostId === undefined ? status.activeHostId !== null : status.hosts.some(item => item.id === hostId)
      if (!online) throw new DaybookError('daybook/host/target-offline')
    },
    startCoach: (params, options) => host.hub.startCoach(params, options),
  }
}

function dshPort(host: CompanionExtensionHost): DshPort {
  return {
    onlineProfiles: () => host.hub.status().hosts.map(item => item.profile),
    openSession: async (sessionId, profile) => {
      const result = await host.hub.openDsh({ target: 'session', sessionId }, { profile })
      // Host 给的地址只在白名单里才交给系统打开（13）
      if (result.open !== null) await host.openDshUrl(result.open)
      return { opened: result.open !== null || result.navigated, navigated: result.navigated }
    },
  }
}

function callerOf(connection: HostConnection): HostCaller {
  return { connectionId: connection.id, profile: connection.profile }
}

export function createAiExtension(host: CompanionExtensionHost, options: AiWiringOptions = {}): CompanionExtension {
  // 每个打开的库一套服务：在途的开对话请求记在服务里；库关闭后（退出收尾）不再有服务可用
  const cache = new WeakMap<DatabaseSync, AiDomain>()
  const current = (): AiDomain | null => {
    const data = host.data()
    if (data === null) return null
    const cached = cache.get(data.context.db)
    if (cached !== undefined) return cached
    const created = createAiDomain({
      ctx: data.context,
      services: data.services,
      locale: () => host.status().appearance.locale,
      budget: () => host.status().materialBudget,
      coach: coachPort(host),
      dsh: dshPort(host),
      onProposalsArrived: (count, origin) => {
        // 菜单栏数量 +1、主窗口可见时一条非打断的提示（10.9）；不发系统通知
        host.sendToMain('proposals.arrived', { count, origin })
      },
      onProposalsChanged: () => {
        host.statusChanged()
      },
    })
    cache.set(data.context.db, created)
    return created
  }
  const ai = (): AiDomain => {
    const domain = current()
    if (domain === null) throw new DaybookError('daybook/db/unavailable')
    return domain
  }
  options.onReady?.(ai)

  const handlers: PartialAppHandlers = {
    'materials.preview': params => ai().materials.preview(params),
    'materials.restoreExclusions': params => ai().materials.restoreExclusions(params),
    // 参数原样交给领域服务：重试时的 retryOf（10.3 第 7 步）由它校验
    'conversations.start': params => ai().conversations.start(params),
    'conversations.get': params => ai().conversations.get(params),
    'conversations.orphaned': params => ai().conversations.orphaned(params),
    'conversations.remove': params => ai().conversations.remove(params),
    'conversations.setSharing': params => ai().conversations.setSharing(params),
    'conversations.openInDsh': params => ai().conversations.openInDsh(params),
    'proposals.list': params => ai().proposals.list(params),
    'proposals.count': params => ai().proposals.count(params),
    'proposals.edit': params => ai().proposals.edit(params),
    'proposals.confirm': params => ai().proposals.confirm(params),
    'proposals.reject': params => ai().proposals.reject(params),
    'proposals.rejectByConversation': params => ai().proposals.rejectByConversation(params),
  }

  const hostHandlers: HostRequestHandlers = {
    'tool.scope': (params, { connection }) => ai().tools.scope(params, callerOf(connection)),
    'tool.materials': (params, { connection }) => ai().tools.materials(params, callerOf(connection)),
    'tool.search': (params, { connection }) => ai().tools.search(params, callerOf(connection)),
    'tool.stats': (params, { connection }) => ai().tools.stats(params, callerOf(connection)),
    'tool.propose': (params, { connection }) => ai().tools.propose(params, callerOf(connection)),
    'scope.summary': params => ai().tools.scopeSummary(params),
    'conversation.bindSession': (params, { connection }) => ai().conversations.bindSession(params, callerOf(connection)),
  }

  return {
    handlers,
    hostHandlers,
    databaseOpened: () => {
      current()?.conversations.cleanupOnStartup()
    },
    pendingProposals: () => current()?.proposals.pendingCount() ?? 0,
  }
}
