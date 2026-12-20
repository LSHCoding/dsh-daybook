// daybook 的 Client 半边（design-spec 2、4.4、4.5、12），在 dsh 网页里运行。改编自 dsh-promptx 的 src/client/index.tsx（同一维护者，MIT）：
// - 在 dsh 插件页 daybook 的详情里挂配置页：keyed slot `plugins.bundle.config`，键是 npm 包名 `dsh-daybook`，
//   页面只会以 `{ view: 'page' }` 渲染它（0.2.2-rc.1 不按 Config 自动生成表单，Host 用 settings.configure({ auto: false }) 声明自带页面）；
// - 在会话输入框下方挂范围芯片：list slot `conversation.composer.dock`，id `daybook-scope`；
// - 每个打开的 dsh 页面常驻一个长轮询循环：配置页的状态从这里来；小程序的「打开插件配置页」「在 dsh 里打开这段对话」
//   由 Host 记成 navigate 请求，页面在这里切过去（dsh 网页没有 URL 路由，只能由页面里的 Client 切）；
// - 把页面当前生效的界面语言和可见性报给 Host：dsh 没有语言偏好时界面跟随浏览器，Host 看不到；
//   Host 也靠可见性决定导航请求发给哪个页面。
//
// 产物由 tsdown 包成 window.__ModuleLoader__ 格式，React 取 dsh 页面模块表里那一份，其余代码（包括 shared）都打包进来。
// 运行时不 import 任何 @deepseek-ai 包（AGENTS.md：不把 dsh 的 Client 包当模块 require），dsh 的类型只用 import type 取。
// 所有注册都经 ctx（effect、inject、on、slots），插件卸载时自动清理；模块顶层没有副作用。

import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ReactNode } from 'react'
import type { Locale } from '../shared/i18n/index.ts'
import {
  createApi,
  createClientId,
  createClientStateReporter,
  createNavigationHandler,
  createStatusLoop,
  type DaybookApi,
  type NavigateTarget,
  type StatusStore,
} from './api.ts'
import { ConfigPage } from './ConfigPage.tsx'
import { getUiWorkspace, type ClientContext } from './dsh.ts'
import { en, LOCALE_NS, resolveLanguage, zh, type DaybookTranslate } from './locale.ts'
import { createScopeChip } from './ScopeChip.tsx'

export type { ClientContext } from './dsh.ts'

// 下面几个常量不导出：这个模块就是 dsh 加载的 Client 插件本体，cordis 按导出对象认插件（apply、inject 等），
// 和 dsh-promptx 一样只导出 inject 与 apply，不往插件对象上挂别的属性。

/** npm 包名：配置页 slot 的键，也是 pluginNavigation.openBundle() 的参数。 */
const BUNDLE_NAME = 'dsh-daybook'

/** 插件页给每个 bundle 自己的配置留的 keyed slot（dsh-client-ui-plugin-manager 的 slot-contract）。 */
const CONFIG_SLOT = 'plugins.bundle.config'

/** 输入卡片下方的 list slot（dsh-client-ui-conversation 的 contract/slots）。 */
const SCOPE_SLOT = 'conversation.composer.dock'

/** 范围芯片在 list slot 里的 id。 */
const SCOPE_CHIP_ID = 'daybook-scope'

/** 依赖的服务：slot 注册和 locale。插件页的导航服务、工作区导航服务是可选的，用到时再取。 */
export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  // 先注册文案再挂页面：页面第一次渲染时 `t` 就能取到真实文案，不会先闪一下键名。
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'daybook: dictionaries')

  const api = createApi()
  const clientId = createClientId()
  const language = (): Locale => resolveLanguage(ctx.locale.getLocale().active)

  const navigation = createNavigationHandler(target => openTarget(ctx, target))
  // 先建上报器：dsh 重启而页面没刷新时，轮询恢复后要重新上报页面的语言和可见性（新 Host 里没有这个页面的记录）
  const reporter = createClientStateReporter({
    api,
    read: () => ({
      clientId,
      locale: ctx.locale.getLocale().active,
      visible: document.visibilityState === 'visible',
    }),
  })
  const loop = createStatusLoop({
    api,
    clientId,
    onStatus: navigation.handle,
    onRecovered: () => {
      reporter.report()
    },
  })
  ctx.effect(() => {
    loop.start()
    return loop.dispose
  }, 'daybook: status loop')
  // 导航服务、工作区服务每次出现时补切一次待切的请求。cordis 在服务可用时运行这个子插件，随本插件卸载。
  for (const service of ['pluginNavigation', 'uiWorkspace']) {
    ctx.inject([service], () => {
      try {
        navigation.retry()
      } catch {
        // 切页出错（例如插件页正在重新加载）不能让这个子插件加载失败；这个请求已记为处理过，不再重试。
      }
    })
  }

  ctx.effect(() => {
    const onVisibilityChange = (): void => {
      reporter.report()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    reporter.report()
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      reporter.dispose()
    }
  }, 'daybook: client state')
  ctx.effect(() => ctx.on('locale/change', () => {
    reporter.report()
  }), 'daybook: locale change')

  const ConfigEntry = createConfigEntry({ store: loop, api, language })
  ctx.effect(() => ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({
    name: CONFIG_SLOT,
    key: BUNDLE_NAME,
    locale: LOCALE_NS,
  }, ConfigEntry)), 'daybook: config page')

  const ScopeChip = createScopeChip({ api, language })
  ctx.effect(() => ctx.slots.inject(SCOPE_SLOT, () => ctx.slots.register({
    name: SCOPE_SLOT,
    id: SCOPE_CHIP_ID,
    locale: LOCALE_NS,
  }, ScopeChip)), 'daybook: scope chip')
}

/**
 * 按导航请求切页。服务暂时不在时返回 false，由导航处理记成待切（api.ts 的 createNavigationHandler）。
 * - plugin-page：插件页的导航服务要等 Host 确认这个页面有管理插件的权限之后才有（dsh-client-ui-plugin-manager 的 apply 里
 *   remoteAccess.whenAccess 之后才 provide）；
 * - session：工作区导航服务的 openSession 选中会话并显示它的对话。
 */
function openTarget(ctx: ClientContext, target: NavigateTarget): boolean {
  if (target.kind === 'plugin-page') {
    const pluginNavigation = ctx.get('pluginNavigation')
    if (pluginNavigation === undefined) return false
    pluginNavigation.openBundle(BUNDLE_NAME)
    return true
  }
  const workspace = getUiWorkspace(ctx)
  if (workspace === undefined) return false
  workspace.openSession(target.sessionId)
  return true
}

/** slot 渲染配置页时给的 props：插件页的 owner props（view）加上 dsh 按 `locale: 'daybook'` 注入的 `t`。 */
interface ConfigEntryProps {
  readonly view: PluginConfigViewProps['view']
  readonly t: DaybookTranslate
}

function createConfigEntry(deps: {
  store: StatusStore
  api: DaybookApi
  language: () => Locale
}): (props: ConfigEntryProps) => ReactNode {
  return function DaybookConfigEntry({ view, t }: ConfigEntryProps): ReactNode {
    // bundle 的配置只以 page 渲染；summary 是 slot 契约里的一句话概述，这里也给出，换到别的位置时不至于空着。
    if (view === 'summary') return t('summary')
    // 切换界面语言时 dsh 会换一个新的 t 重新渲染这里，所以在渲染时读当前语言就能跟上。
    return <ConfigPage t={t} store={deps.store} api={deps.api} language={deps.language()} />
  }
}
