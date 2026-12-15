// 复盘、规划与生成任务接进小程序主进程（design-spec 6、8.2、10.7、10.8、10.10）。只有这一个模块，入口 index.ts 里一行调用：
// 并行开发的切片不必同时改入口和主程序（companion.ts 的 extend）。
// - 渲染进程方法：reviews.*、plans.*、gen.jobs、gen.markSeen（主进程的 IPC 分发先核对来源窗口和白名单，领域服务再校验字段）；
// - 生成发给选定的 Host（审查 SEC-09），经 host-hub.ts 的 startGeneration：gen.event 只接受发起任务的那条连接，
//   Host 断开时在途的任务以「与 dsh 的连接已断开」失败（需求覆盖审查 17）；进度与结束状态以 gen.progress 推给主窗口，
//   用户不在对应页面时由界面给出非打断的「复盘已生成」提示（A-03、10.7）；
// - 导出 Markdown 的保存对话框用 Electron 的 dialog：入口把 app、dialog 传进来，这个模块只用 Electron 的类型，单测在普通 Node 里跑。
// 不报告待确认数：ai-wiring.ts 已经按全部建议数过一遍（各扩展报告的数量会相加）。

import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import type { PartialAppHandlers } from '../../shared/app-api.ts'
import { DaybookError } from '../../shared/errors.ts'
import { v } from '../../shared/validate.ts'
import type { Companion, CompanionExtension, CompanionExtensionHost } from './companion.ts'
import type { DomainLog } from './domain/context.ts'
import { GenerationJobs, type GenPort } from './domain/gen-jobs.ts'
import { createGenDomain, type GenDomain } from './domain/gen/index.ts'
import { ensure, ensureEmpty } from './domain/params.ts'
import type { MarkdownSaveRequest } from './domain/reviews.ts'
import type { HostHub } from './host-hub.ts'
import type { CompanionLogger } from './logger.ts'
import { routeGenPort, type AgentGenPort } from './mcp/agent-gen.ts'

/** 入口传进来的 Electron 能力：只用到保存对话框和「文稿」目录。 */
export interface GenElectron {
  app: { getPath(name: 'documents'): string }
  dialog: { showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue> }
}

/** createGenExtension 就绪后交给 MCP 扩展的能力：按库缓存的复盘、规划服务，和主进程持有的生成任务表。 */
export interface GenReady {
  gen: () => GenDomain
  jobs: GenerationJobs
}

export interface GenWiringOptions {
  /** 导出 Markdown 存到哪里（系统保存对话框）；取消时为 null。 */
  chooseSavePath: (request: MarkdownSaveRequest) => Promise<string | null>
  /**
   * 给外部 Agent（MCP，V0.1.4 design-spec 6.1）的生成端口：hostId 以 `agent:` 开头的任务交给它，其余照旧交给 Host。
   * 不传时只有 Host（单测和没有 MCP 的场景）。
   */
  agentPort?: AgentGenPort
  /** 扩展创建之后调一次，把 gen() 和 jobs 交给 MCP 扩展。 */
  onReady?: (api: GenReady) => void
  /** 只为单测：进度节流间隔与看门狗。 */
  timings?: { progressIntervalMs?: number; idleTimeoutMs?: number }
}

const MARK_SEEN = v.object({ jobId: v.string({ min: 1, max: 200 }) })

/** 入口里调用一次（start 之前或之后都可以）。 */
export function wireGen(companion: Companion, electron: GenElectron, extra: Pick<GenWiringOptions, 'agentPort' | 'onReady'> = {}): void {
  companion.extend(host => createGenExtension(host, { chooseSavePath: electronSavePath(electron), ...extra }))
}

/**
 * Electron 的保存对话框（异步：主进程不用同步对话框，事件循环停住会被 Host 判为卡死，审查 SEC-18）。
 * 面板顶部再写一遍「可能含敏感工作内容」（S-04、V-06；界面在调用之前已经提示过）。
 */
export function electronSavePath(electron: GenElectron): (request: MarkdownSaveRequest) => Promise<string | null> {
  return async (request) => {
    const result = await electron.dialog.showSaveDialog({
      title: request.title,
      message: request.message,
      defaultPath: join(electron.app.getPath('documents'), request.defaultName),
      filters: [{ name: request.filterName, extensions: ['md'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    })
    return result.canceled || result.filePath === '' ? null : result.filePath
  }
}

/** 生成用的 Host 能力：发给选定的 Host（或界面指定的那条连接），先查它在不在线，再经 hub 登记任务、发请求。 */
export function hubGenPort(hub: HostHub): GenPort {
  return {
    ensureTarget: (hostId) => {
      const status = hub.status()
      if (status.hosts.length === 0) throw new DaybookError('daybook/host/offline')
      const online = hostId === undefined ? status.activeHostId !== null : status.hosts.some(item => item.id === hostId)
      if (!online) throw new DaybookError('daybook/host/target-offline')
    },
    start: async (params, onEvent, options) => {
      const accepted = await hub.startGeneration(params, onEvent, options)
      return { model: accepted.model }
    },
    cancel: jobId => hub.cancelGeneration(jobId),
  }
}

/** 领域服务的日志接到小程序日志上：消息是固定的英文短句，改写成日志的事件名（同 companion.ts 的 domainLog）。 */
function domainLogOf(logger: CompanionLogger): DomainLog {
  const event = (message: string): string => `domain.${message.replace(/:\s*/g, '.').replace(/[^A-Za-z0-9_.:/@+-]+/g, '-')}`
  return {
    info: (message, fields) => {
      logger.info(event(message), fields)
    },
    warn: (message, fields) => {
      logger.warn(event(message), fields)
    },
    error: (message, fields) => {
      logger.error(event(message), fields)
    },
  }
}

export function createGenExtension(host: CompanionExtensionHost, options: GenWiringOptions): CompanionExtension {
  // 生成任务归主进程，切换页面不影响进度；恢复或清除数据才丢掉这一批任务。
  const hubPort = hubGenPort(host.hub)
  const jobs = new GenerationJobs({
    port: options.agentPort === undefined ? hubPort : routeGenPort(hubPort, options.agentPort),
    log: domainLogOf(host.logger),
    now: () => host.data()?.context.now() ?? Date.now(),
    progress: (event) => {
      host.sendToMain('gen.progress', event)
    },
    ...options.timings,
  })
  // 每个打开的库一套服务；库关闭后（退出收尾、恢复期间）没有服务可用
  const cache = new WeakMap<DatabaseSync, GenDomain>()
  const gen = (): GenDomain => {
    const data = host.data()
    if (data === null) throw new DaybookError('daybook/db/unavailable')
    const cached = cache.get(data.context.db)
    if (cached !== undefined) return cached
    const created = createGenDomain({
      ctx: data.context,
      services: data.services,
      jobs,
      locale: () => host.status().appearance.locale,
      budget: () => host.status().materialBudget,
      chooseSavePath: options.chooseSavePath,
      onProposalsChanged: () => {
        host.statusChanged()
      },
    })
    cache.set(data.context.db, created)
    return created
  }
  options.onReady?.({ gen, jobs })

  const handlers: PartialAppHandlers = {
    'reviews.list': params => gen().reviews.list(params),
    'reviews.get': params => gen().reviews.get(params),
    'reviews.generate': params => gen().reviews.generate(params),
    'reviews.cancel': params => gen().reviews.cancel(params),
    'reviews.editItem': params => gen().reviews.editItem(params),
    'reviews.save': params => gen().reviews.save(params),
    'reviews.remove': params => gen().reviews.remove(params),
    'reviews.exportMarkdown': params => gen().reviews.exportMarkdown(params),
    'reviews.proposeNextStep': params => gen().reviews.proposeNextStep(params),
    'plans.preview': params => gen().plans.preview(params),
    'plans.generate': params => gen().plans.generate(params),
    'plans.cancel': params => gen().plans.cancel(params),
    'plans.get': params => gen().plans.get(params),
    'plans.list': params => gen().plans.list(params),
    'plans.editItem': params => gen().plans.editItem(params),
    'plans.confirmSelected': params => gen().plans.confirmSelected(params),
    // 生成任务的列表和「看过」不碰数据库：数据库打不开时也能把结束的任务收掉
    'gen.jobs': (params) => {
      ensureEmpty(params)
      return jobs.list()
    },
    'gen.markSeen': (params) => {
      ensure(MARK_SEEN, params)
      jobs.markSeen(params.jobId)
      return {}
    },
  }

  return {
    handlers,
    databaseReplacing: () => {
      jobs.reset()
    },
  }
}
