// Client 用到、但本仓库没有装对应开发依赖的 dsh 接口：按本机 npx 安装的 dsh 0.2.2-rc.1 的类型声明写最小的本地版本
// （design-spec 3.3：依赖很重的服务按用到的方法在本地写最小接口）。只用于类型，运行时不 import 任何 @deepseek-ai 包。
// 声明的出处都在 ~/.npm/_npx/72500ffcd8799faa/node_modules/@deepseek-ai/ 下；dsh 升级时按这些文件重新核对。

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { SlotCore, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * dsh 的 slot 服务（dsh-client-ui-renderer/lib/types/client/registry.d.ts 的 SlotRegistry）里本插件用到的两个方法。
 * register 直接沿用 ui-slots 的官方类型；inject 在 slot 每次被声明时运行回调，回调返回的清理函数在 slot 收起或插件卸载时执行
 * （往还没声明的 slot 里 register 会直接抛错，所以注册都放在 inject 的回调里）。
 * 两个都必须以 `ctx.slots.xxx()` 的方式调用：SlotRegistry 靠 cordis 代理在调用时绑定的 this 把注册记到调用方插件的生命周期上，
 * 把方法取出来单独调用会丢掉这层绑定，插件卸载时注册就清不掉了（registry.d.ts 里 register 的注释）。
 */
export interface SlotsService {
  readonly register: SlotCore['register']
  readonly inject: (key: Extract<keyof SlotMap, string>, callback: () => () => void) => () => void
}

/** dsh 传给 apply 的 Context：locale 与 pluginNavigation 的类型来自官方 `./client` 类型入口，slots 见上。 */
export type ClientContext = Context & { readonly slots: SlotsService }

/**
 * 工作区导航服务里本插件用到的方法（dsh-client-ui-workspace/lib/types/client/navigation.d.ts 的 UiWorkspace.openSession）。
 * 官方参数是 SessionTarget（dsh-api-session-controller 的 `SessionId | SubagentAddress`，SessionId 是带品牌的字符串），
 * 运行时就是会话 ID 字符串。
 */
export interface UiWorkspaceLike {
  openSession(target: string): void
}

/** 取工作区导航服务；不在（还没加载、已卸载）或形状不对时返回 undefined。 */
export function getUiWorkspace(ctx: Context): UiWorkspaceLike | undefined {
  // 'uiWorkspace' 不在本仓库的 Context 类型里（声明它的包不是开发依赖），ctx.get 的结果先当 unknown，核对形状再用。
  const service: unknown = ctx.get('uiWorkspace')
  if (typeof service !== 'object' || service === null) return undefined
  const openSession: unknown = Reflect.get(service, 'openSession')
  if (typeof openSession !== 'function') return undefined
  return {
    openSession: (target) => {
      // 以方法的形式调用：cordis 服务代理需要调用时的 this。
      Reflect.apply(openSession, service, [target])
    },
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * 输入卡片下方的位置，照抄 dsh-client-ui-conversation/lib/types/client/contract/slots.d.ts 的声明
     * （list、会话级，没有 owner props）。会话级 slot 的组件从标准 props 拿到 `sessionId`
     * （dsh-client-ui-session/lib/types/client/index.d.ts 的 SessionStandardProps）。
     */
    'conversation.composer.dock': {
      kind: 'list'
      scope: 'session'
    }
  }
}
