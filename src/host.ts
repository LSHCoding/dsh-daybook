// daybook 的 Host 组装（design-spec 4.2）：把各个 Host 模块接到 dsh 的服务上，只做组装和转发，业务都在各自的目录里——
// 小程序服务（companion/，S7a）、五个 daybook_* 工具与教练技能、审批闸门、coach.start（tools/、coach/，S9h）、
// 模型生成代理（llm/，S11h）、内置 Agent（agent/，V0.1.9）、配置页的路由、状态与外观、打开 dsh（web/）。结构改编自 dsh-promptx 的 src/host.ts（同一维护者，MIT）。
//
// 生命周期（4.2，沿用 dsh-promptx 4.1）：
// - apply 顶层同步注册所有监听和 effect。inject 留空：任何必需服务被重新提供都会让插件整体重载、断开与小程序的连接；
//   工具、技能、路由、dsh 设置各自作为子插件挂在可选服务上（ctx.inject），服务不在时那一块不激活，不抛错；
// - loader/volatile-update 只派发给插件条目自己的 fiber，所以注册在 apply 顶层的 ctx 上：新的材料预算经 host.state 推给小程序，
//   运行时下载源由 RuntimeManager 在每次开始下载时现读；
// - 主 effect 只创建对象：运行时下载、安装副本、启动入口、试连与启动都在小程序服务自己的 background() 任务里，
//   由清理时的 dispose() 中止；
// - 清理：内置 Agent 由它自己的 effect 收（agent/index.ts）；先静默中止生成任务（abortAll），再发
//   host.bye { reason: 'shutdown' | 'plugin-unloaded' } 并断开，**不结束小程序**（A-01）。
// 日志只记状态和错误码（第 14 节），同时写 ctx.logger('daybook') 和 <dsh>/daybook/logs/host.log（D34）。

import type { Context } from '@deepseek-ai/cordis'
// 只为类型合并：ctx.get('llm')、ctx.get('agentDefaultModel')、ctx.get('settings') 的类型和 settings/document-updated 事件。
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-llm'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import pkg from '../package.json' with { type: 'json' }

import { applyAgent } from './agent/index.ts'
import type { HostLogger } from './background.ts'
import { applyCoachGate, applyCoachSkill, coachDirOf, createCoachStartHandler } from './coach/index.ts'
import { createCompanion, type Companion, type CompanionStatus, type HostStateSource } from './companion/companion.ts'
import { readConfig, SETTINGS_NAMESPACE, type ConfigRefs } from './config.ts'
import type { AppRequestHandlers } from './link.ts'
import { ModelCatalogTracker } from './llm/catalog.ts'
import { createGenService } from './llm/gen.ts'
import { daybookPaths, resolveDshHome } from './paths.ts'
import { createHostLogger, HostLogFile, LinkRelay, ModelInfoTracker } from './services.ts'
import { DaybookError } from './shared/errors.ts'
import type { CompanionAction, CompanionView, DaybookConfig, RuntimeAction } from './shared/panel.ts'
import type { HostState } from './shared/protocol.ts'
import { applyTools, buildSessionChainOf, createParentLookup } from './tools/index.ts'
import { AppearanceSync, LOCALE_NAMESPACE, THEME_NAMESPACE } from './web/appearance.ts'
import { createE2eRunner, type E2eCounters } from './web/e2e.ts'
import { createDshOpenHandler } from './web/open-dsh.ts'
import { buildRoutes, errorKind, isE2eEnabled, type ConnectionLike } from './web/routes.ts'
import { StatusStore } from './web/status-store.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * cordis-plugin-loader（0.2.2-rc.1 随 dsh 安装，lib/types/index.d.ts 第 29 行）：volatile 的配置值已原地提交，
     * 只派发给拥有它的那个插件条目的 fiber。本包不依赖 loader 包，按它的声明在这里补上事件类型。
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
    /**
     * dsh-host-webserver（0.3.0-rc.1，src/index.ts 第 53 行）：网页入口地址由各插件往 entries 里追加，认证插件追加带口令、
     * 标了 open 的那一条。本包不依赖 webserver 包，按它的声明在这里补上事件类型。
     */
    'webserver/entry-url'(baseUrl: string, entries: WebEntryUrl[]): void
    /**
     * dsh-credentials（0.3.0-rc.5，lib/types/types.d.ts 第 80、91 行）：存进、删掉了一个密钥，或者一条登录凭据变了。
     * 参数是带品牌的引用名，这里不读它。本包不依赖 credentials 包，按它的声明在这里补上事件类型。
     */
    'credentials/reference-updated'(ref: string): void
    'credentials/record-updated'(key: string): void
  }
}

/** dsh-host-webserver lib/types/index.d.ts 的 WebEntryUrl。 */
export interface WebEntryUrl {
  readonly label: string
  readonly url: string
  readonly open: boolean
}

/** dsh-web-app lib/types/index.d.ts 的 WebApp（服务名 webApp）。 */
interface WebAppLike {
  getAdvertisedUrl(): string
}

/** cordis-plugin-loader lib/types/config/tree.d.ts：等插件树加载完。 */
interface LoaderLike {
  await?(): Promise<void>
}

/** dsh-tools lib/types/index.d.ts 的 ToolsService.get（全局视图），端到端命令用它找已注册的工具。 */
interface ToolsLike {
  get(name: string): ToolDefinition | undefined
}

/** dsh-settings lib/types/index.d.ts 的 SettingsForms：configure 的第二个参数是 Fiber（自带页面的 owner）。 */
type SettingsService = Pick<SettingsForms, 'configure' | 'describe' | 'update'>

/** pagesOnline 靠页面的轮询来更新；页面关掉之后没有轮询了，隔这么久重算一次，让 host.state 里的数降下来。 */
const PRESENCE_TICK_MS = 10_000

/** cordis 的 ctx.get 对没有类型声明的服务返回 any；统一经这里转成 unknown，由调用处按用到的方法收窄（同 dsh-promptx）。 */
function optional(ctx: Context, name: string): unknown {
  return (ctx.get as (name: string) => unknown)(name)
}

export function startDaybookHost(ctx: Context, config: ConfigRefs): void {
  const dshHome = resolveDshHome(optional(ctx, 'dshHomePath') as ((...segments: string[]) => string) | undefined)
  const paths = daybookPaths(dshHome)
  const logFile = new HostLogFile({ dir: paths.logs })
  const logger = createHostLogger(ctx.logger('daybook'), logFile)
  const profile = profileName(ctx)
  // 桌面版的 Host 进程以 ELECTRON_RUN_AS_NODE=1 运行（dsh 官方 apps/desktop 的约定）。
  const desktop = process.env.ELECTRON_RUN_AS_NODE === '1'
  const e2e = isE2eEnabled(process.env)
  const coachDir = coachDirOf(paths.home)

  let settings: SettingsService | undefined
  let companion: Companion | null = null

  // ─────────── 状态、外观、默认模型 ───────────

  const appearance = new AppearanceSync()
  const models = new ModelInfoTracker({
    getLlm: () => ctx.get('llm'),
    getDefaultModel: () => ctx.get('agentDefaultModel'),
    logger,
  })
  const catalog = new ModelCatalogTracker({
    getLlm: () => ctx.get('llm'),
    getDefaultModel: () => ctx.get('agentDefaultModel'),
    ready: () => (optional(ctx, 'loader') as LoaderLike | undefined)?.await?.(),
    logger,
  })
  const store = new StatusStore({
    profile,
    config: readConfig(config),
    runtime: { state: 'missing', version: '', dir: paths.runtime },
    companion: { state: 'connecting', outdated: null, appState: null },
    platform: process.platform,
    dataDir: paths.home,
    launcherPath: null,
    permissionWarning: false,
    model: models.get(),
  })
  const link = new LinkRelay()

  // host.state：握手后和变化时推给小程序（第 6 节）。小程序服务推送前会和上次推的比较，没变不推，所以这里只管「可能变了」就通知。
  const hostStateListeners = new Set<() => void>()
  const hostStateChanged = (): void => {
    for (const listener of [...hostStateListeners]) {
      try {
        listener()
      } catch (error) {
        logger.warn('daybook host.state listener failed: %s', errorKind(error))
      }
    }
  }
  const hostState: HostStateSource = {
    get: (): HostState => ({
      materialBudget: config.materialBudget.get(),
      appearance: appearance.get(),
      model: models.get(),
      catalog: catalog.get(),
      pagesOnline: store.onlinePages(),
      agent: agent.status.get(),
    }),
    subscribe: (listener) => {
      hostStateListeners.add(listener)
      return () => {
        hostStateListeners.delete(listener)
      }
    },
  }
  // 内置 Agent：在小程序里直接用 dsh 的 Agent（V0.1.9）。
  const agent = applyAgent(ctx, {
    daybookHome: paths.home,
    coachDir,
    getLlm: () => ctx.get('llm'),
    getDefaultModel: () => ctx.get('agentDefaultModel'),
    models: catalog,
    modelAvailable: () => models.get().available,
    logger,
  })
  agent.status.onChange(hostStateChanged)
  appearance.onChange(hostStateChanged)
  catalog.onChange(hostStateChanged)
  models.onChange(() => {
    store.patch({ model: models.get() })
    agent.status.refresh()
    hostStateChanged()
  })
  // 页面的轮询、上报：页面上报的语言可能变了（dsh 没有语言偏好时外观跟它），在线页面数也可能变了。
  store.onActivity(() => {
    appearance.setReportedLocale(store.reportedLocale())
    hostStateChanged()
  })

  // ─────────── 小程序发来的请求 ───────────

  const gen = createGenService({
    getLlm: () => ctx.get('llm'),
    getDefaultModel: () => ctx.get('agentDefaultModel'),
    models: catalog,
    logger,
  })
  const coachStart = createCoachStartHandler({ ctx, coachDir, hostProfile: profile, logger })
  const dshOpen = createDshOpenHandler({
    store,
    desktop,
    webUrl: () => {
      const webApp = optional(ctx, 'webApp') as WebAppLike | undefined
      const webServer = optional(ctx, 'webServer')
      if (webApp === undefined || webServer === undefined) return null
      // 0.3 的连接句柄没有 authenticatedUrl()（调用会抛异常，被 planOpenDsh 吞掉，没有页面在线时小程序就永远拿不到地址）；
      // 带口令的入口地址改由认证插件监听 webserver/entry-url 追加，做法同 dsh-web-app：以 webServer 服务为 thisArg 触发事件。
      const entries: WebEntryUrl[] = []
      ctx.emit(webServer, 'webserver/entry-url', webApp.getAdvertisedUrl(), entries)
      // 只取标了 open 的入口，和 dsh-web-app 自动打开浏览器时的选择一致；没有就当作拿不到地址。
      // 带口令的地址只交给小程序用系统打开，不写日志、不落盘（第 13 节）。
      return entries.find(entry => entry.open)?.url ?? null
    },
  })
  // 计数只给端到端测试看（路径 A 全程没有模型请求，testing-plan 第 5 节、第 19 节冲突 5）。
  const counters: E2eCounters = { coachStart: 0, genStart: 0, genCancel: 0, dshOpen: 0 }
  const handlers: AppRequestHandlers = {
    'coach.start': (params, from) => {
      counters.coachStart += 1
      return coachStart(params, from)
    },
    'gen.start': (params, from) => {
      counters.genStart += 1
      return gen.handlers['gen.start'](params, from)
    },
    'gen.cancel': (params, from) => {
      counters.genCancel += 1
      return gen.handlers['gen.cancel'](params, from)
    },
    ...agent.handlers,
    'dsh.open': (params, from) => {
      counters.dshOpen += 1
      return dshOpen(params, from)
    },
  }

  // ─────────── 配置页的操作 ───────────

  const requireCompanion = (): Companion => {
    if (companion === null) throw new DaybookError('daybook/channel/closed', 'disposed')
    return companion
  }
  const companionAction = async (action: CompanionAction): Promise<void> => {
    const current = requireCompanion()
    switch (action.action) {
      case 'start':
        await current.start()
        return
      case 'restart':
        await current.restart()
        return
      case 'open-main':
        await current.openMain()
        return
      case 'open-conversation':
        // 会话芯片「查看范围」：小程序转成 ui.show { target: 'main', page: { name: 'conversation', id } }（4.4）。
        await current.openConversation(action.conversationId)
    }
  }
  const runtimeAction = async (action: RuntimeAction): Promise<void> => {
    const current = requireCompanion()
    if (action.action === 'download') {
      current.downloadRuntime()
      return
    }
    // 小程序 5 秒后还在运行时以 daybook/runtime/app-running 拒绝，配置页据此说明「已放弃删除」（5.2）。
    await current.deleteRuntime()
  }
  const updateConfig = async (patch: Partial<DaybookConfig>): Promise<void> => {
    const service = settings
    if (service === undefined) throw new DaybookError('daybook/settings/unavailable')
    try {
      await service.update(SETTINGS_NAMESPACE, patch)
    } catch (error) {
      // dsh 的错误信息可能带上配置内容：只留异常类名。
      throw new DaybookError('daybook/settings/unavailable', errorKind(error))
    }
  }
  const routes = buildRoutes({
    store,
    link,
    updateConfig,
    sessionChain: sessionId => buildSessionChainOf(sessionId, createParentLookup(ctx)),
    companion: companionAction,
    runtime: runtimeAction,
    e2e: e2e
      ? createE2eRunner({
        link,
        status: () => store.snapshot(),
        counters: () => ({ ...counters }),
        tool: name => (optional(ctx, 'tools') as ToolsLike | undefined)?.get(name),
      })
      : undefined,
    logger,
  })

  // ─────────── 配置变化（Loader 只投递给插件自己的 fiber，必须在 apply 顶层的 ctx 上监听） ───────────

  ctx.on('loader/volatile-update', () => {
    store.patch({ config: readConfig(config) })
    hostStateChanged()
  })

  // ─────────── dsh 设置：自带配置页、读语言和明暗、写配置 ───────────

  // settings/document-updated 是 describe() 自己在发现变化时同步发出的：第一次 describe() 会为每个插件条目各发一次，
  // 监听里再同步 describe() 就会嵌套重入。所以只记下「要重读」，留到这一轮同步代码结束后合并成一次（dsh 的 settings
  // 自己的 invalidate 也是这样排进微任务的）。默认模型同理，不必为几十个条目各查一遍显示名。
  const refreshAppearanceSoon = coalesce(() => {
    appearance.refresh()
  }, logger)
  const refreshModelsSoon = coalesce(() => {
    models.refresh()
    catalog.refresh()
  }, logger)

  ctx.inject(['settings'], (child) => {
    const service = child.get('settings')
    if (service === undefined) return
    child.effect(() => {
      try {
        // owner 必须是插件本体的 fiber：在子插件里调用时不传就落到子插件的 fiber 上，自带页面的声明不生效（4.2）。
        return service.configure({ auto: false }, ctx.fiber)
      } catch (error) {
        logger.warn('daybook: cannot declare the config page: %s', errorKind(error))
        return () => undefined
      }
    }, 'daybook: own config page')
    child.on('settings/document-updated', (ns: string) => {
      if (ns === LOCALE_NAMESPACE || ns === THEME_NAMESPACE) refreshAppearanceSoon()
      // 别的条目（默认模型等）变了：默认模型可能换了。本插件自己的条目由 loader/volatile-update 处理。
      else if (ns !== SETTINGS_NAMESPACE) refreshModelsSoon()
    })
    child.effect(() => {
      settings = service
      appearance.setSettings(service)
      return () => {
        if (settings === service) settings = undefined
        appearance.setSettings(undefined)
      }
    }, 'daybook: settings handle')
  })

  // ─────────── 能选的模型：清单可能变了 ───────────

  // 和 dsh 自己的模型菜单听同样的几个事件（dsh-client-ui-model-selection）：同一条路线加了模型只有 settings/document-updated
  // （上面），存、删密钥只有 credentials/*。只重读清单，不重读默认模型的显示名：取名也会让适配器去问服务商，再发一次 models-updated。
  const refreshCatalog = (): void => {
    catalog.refresh()
  }
  ctx.on('llm/adapters-updated', refreshCatalog)
  ctx.on('llm/models-updated', refreshCatalog)
  ctx.on('credentials/reference-updated', refreshCatalog)
  ctx.on('credentials/record-updated', refreshCatalog)

  // ─────────── 默认模型的服务：出现、消失时重读（插件加载顺序不定，llm 可能比本插件晚到） ───────────

  ctx.inject(['llm', 'agentDefaultModel'], (child) => {
    child.effect(() => {
      models.refresh()
      catalog.refresh()
      return () => {
        // 服务正在撤下时还读得到它：等这一轮卸载结束再重读。
        setImmediate(() => {
          models.refresh()
          catalog.refresh()
        }).unref()
      }
    }, 'daybook: model services')
  })

  // ─────────── 给配置页和会话芯片的 /api 路由（每条单独注册，随子插件注销） ───────────

  ctx.inject(['connection'], (child) => {
    const service = optional(child, 'connection') as ConnectionLike | undefined
    if (service === undefined) return
    for (const route of routes) {
      child.effect(() => {
        try {
          return service.fetch.register(route)
        } catch (error) {
          // 例如路径已被占用：只记路由名和异常类名，其余路由照常注册。
          logger.warn('daybook route %s not registered: %s', route.path, errorKind(error))
          return () => undefined
        }
      }, `daybook: route ${route.path}`)
    }
  })

  // ─────────── 工具、教练技能、教练会话的审批闸门（各自挂在 tools、skills 服务上） ───────────

  applyTools(ctx, {
    link,
    logger,
    getLocale: () => appearance.locale(),
    getProtocolMismatch: () => {
      const status = companion?.status()
      return status?.error?.code === 'daybook/companion/protocol-mismatch' ? status.outdated : null
    },
  })
  applyCoachSkill(ctx, { getLocale: () => appearance.reportedLocale(), logger })
  applyCoachGate(ctx, { coachDir, canAsk: () => store.hasAnyClient(), onPagesChange: listener => store.onActivity(listener) })

  // ─────────── 主 effect：小程序服务 ───────────

  ctx.effect(() => {
    const current = createCompanion({
      paths,
      profile,
      handlers,
      hostState,
      getRuntimeSource: () => config.runtimeSource.get(),
      logger,
      hostVersion: pkg.version,
      desktop,
      e2e,
    })
    companion = current
    link.attach(current.link)
    const publish = (status: CompanionStatus): void => {
      store.patch({
        companion: companionView(status),
        runtime: status.runtime,
        launcherPath: current.launcherPath,
        permissionWarning: current.permissionWarning,
      })
    }
    publish(current.status())
    const offStatus = current.onChange(publish)
    // 小程序连上时重读一次默认模型和清单：握手时推的 host.state 用的是缓存的值，变了再推一次。
    const offConnection = link.onConnection((connected) => {
      if (connected === null) return
      models.refresh()
      catalog.refresh()
    })
    models.refresh()
    catalog.refresh()
    const presence = setInterval(() => {
      // dsh 没有「预设变了」的事件：用户在 dsh 里改了、关了预设，靠定时重看。
      agent.status.refresh()
      hostStateChanged()
    }, PRESENCE_TICK_MS)
    presence.unref()
    logger.info('daybook host started (dsh %s)', desktop ? 'desktop' : 'web')
    return () => {
      clearInterval(presence)
      offStatus()
      offConnection()
      // 先静默中止生成任务（不再往要关的连接上推事件，10.10），再说再见、断开；从不结束小程序（A-01）。
      gen.abortAll()
      const reason = treeUnloading(ctx) ? 'shutdown' : 'plugin-unloaded'
      current.dispose(reason)
      link.detach()
      companion = null
      models.dispose()
      catalog.dispose()
      store.close()
      logger.info('daybook host stopped (%s)', reason)
      logFile.close()
    }
  }, 'daybook: companion lifecycle')
}

/**
 * 同一轮同步代码里多次调用只在微任务里跑一次。微任务里抛出的异常没人接、会让整个 dsh 退出，所以这里兜住，只记异常类名。
 */
function coalesce(run: () => void, logger: Pick<HostLogger, 'warn'>): () => void {
  let queued = false
  return () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      try {
        run()
      } catch (error) {
        logger.warn('daybook deferred refresh failed: %s', errorKind(error))
      }
    })
  }
}

/**
 * hello 里 profile 名的上限：小程序按「最多 128 个字符」校验 hello，小程序服务发 hello 时截到这么长
 * （src/companion/companion.ts 的 MAX_PROFILE_LENGTH）。
 */
const MAX_PROFILE_LENGTH = 128

/**
 * dsh 的 profile 名（hello 的 profile、对话记录的 host_profile、配置页显示）。dsh 之外加载（测试）时为 default。
 * 截成和 hello 一样长：小程序按对话记录的 host_profile 找对应的 Host（「在 dsh 里打开这段对话」），两处不一致就永远找不到。
 */
function profileName(ctx: Context): string {
  const name = (optional(ctx, 'profileContext') as { name?: unknown } | undefined)?.name
  return typeof name === 'string' && name.trim() !== '' ? name.slice(0, MAX_PROFILE_LENGTH) : 'default'
}

/** 配置页的小程序状态：小程序服务的状态去掉运行时（运行时单独一块）。 */
function companionView(status: CompanionStatus): CompanionView {
  const { runtime: _runtime, ...view } = status
  return view
}

/**
 * dsh 退出时整棵插件树一起卸载：本插件之上的某个 fiber 已经在卸载（state 5）或已卸载（state 4、uid 为 null）；
 * 只卸载本插件（停用、卸载、升级重载）时祖先都还活着。只用来选 host.bye 的原因（小程序两种都显示「dsh 未运行」），
 * 判断错了也没有别的后果，所以读不到时按「插件卸载」处理。
 */
function treeUnloading(ctx: Context): boolean {
  try {
    let fiber = ctx.fiber.parent.fiber
    for (let depth = 0; depth < 64; depth++) {
      // FiberState 是 cordis 声明文件里的 const enum，isolatedModules 下不能按名字引用：4 是 DISPOSED，5 是 UNLOADING。
      const state: number = fiber.state
      if (fiber.uid === null || state === 4 || state === 5) return true
      const parent = fiber.parent.fiber
      if (parent === fiber) return false
      fiber = parent
    }
  } catch {
    // 读不到 fiber 树：按插件卸载处理。
  }
  return false
}
