// 小程序的「打开 dsh」「打开插件配置页」「切到 dsh」（dsh.open，design-spec 4.1 第 8 点、6、10.3 第 8 步、A-07）。
// 改编自 dsh-promptx 的 src/web/open-settings.ts（同一维护者，MIT，它的 D13）。
//
// dsh 网页没有 URL 路由，插件页和某段会话只能由页面里的 Client 切过去：Host 在状态仓库里记一次导航请求，在线的页面从长轮询拿到后
// 调用 pluginNavigation.openBundle() 或 uiWorkspace.openSession()（只发给最近一次报告「可见」的页面）。
// 窗口怎么到前台由小程序用系统打开这里返回的地址：
// - dsh 桌面版（Host 进程带 ELECTRON_RUN_AS_NODE=1）：`dsh://open`，macOS 上桌面版只认这个完整地址，不能带路由；
// - 其他情况（dsh web 等）：没有页面在线时给带口令的 dsh 网页地址，页面加载后从长轮询拿到导航请求（60 秒内有效）；
//   有页面在线时浏览器窗口带不到前台（已知限制 3），返回 null。
// navigated 表示有在线页面会处理这次请求；target 为 app 时没有要切的页面，它表示已经有打开的 dsh 页面。
// 「有没有页面在线」和导航请求发给谁用状态仓库里同一个在线判定（status-store.ts 的 PAGE_ONLINE_WITHIN_MS）：
// 这里判定没有页面在线、让小程序新开页面时，导航请求一定不指定页面，新页面（新的 clientId）第一次轮询就拿得到。
// 带口令的地址只回给认证过的小程序（第 13 节），这里不记日志、不落盘。

import type { AppRequestHandler } from '../link.ts'
import { DaybookError } from '../shared/errors.ts'
import type { AppToHostRequests } from '../shared/protocol.ts'
import { v, validate } from '../shared/validate.ts'
import type { NavigateTarget, StatusStore } from './status-store.ts'

/** 桌面版主窗口的唤起地址。 */
export const DESKTOP_OPEN_URL = 'dsh://open'

type DshOpenParams = AppToHostRequests['dsh.open']['params']
type DshOpenResult = AppToHostRequests['dsh.open']['result']

/** dsh 的会话 ID（如 session-<uuid>）：字母、数字和 . _ : -，没有路径分隔符和空白（同 coach/start.ts）。 */
const SESSION_ID = v.string({ min: 1, max: 200, pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]*$/ })

// 小程序可能比这个 Host 新：多出的字段忽略（exact: false），已知字段严格校验。会话目标必须带会话 ID。
const PARAMS = v.union('target', {
  'app': v.object({ target: v.literal('app'), sessionId: v.optional(SESSION_ID) }, { exact: false }),
  'plugin-page': v.object({ target: v.literal('plugin-page'), sessionId: v.optional(SESSION_ID) }, { exact: false }),
  'session': v.object({ target: v.literal('session'), sessionId: SESSION_ID }, { exact: false }),
})

export interface OpenDshDeps {
  store: Pick<StatusStore, 'hasAnyClient' | 'requestNavigate'>
  /** Host 运行在 dsh 桌面版里（`process.env.ELECTRON_RUN_AS_NODE === '1'`）。 */
  desktop: boolean
  /** 带口令的 dsh 网页地址（`connection.authenticatedUrl(webApp.getAdvertisedUrl())`）；取不到时返回 null。只在需要时调用。 */
  webUrl: () => string | null
}

/** 校验过的参数 → 结果。先判断在线再记请求：记请求会唤醒长轮询，顺序固定更好推理。 */
export function planOpenDsh(params: DshOpenParams, deps: OpenDshDeps): DshOpenResult {
  const pageOnline = deps.store.hasAnyClient()
  const target = navigateTarget(params)
  if (target !== null) deps.store.requestNavigate(target)
  if (deps.desktop) return { open: DESKTOP_OPEN_URL, navigated: pageOnline }
  if (pageOnline) return { open: null, navigated: true }
  let open: string | null
  try {
    open = deps.webUrl()
  } catch {
    // webApp 或 connection 服务正在重载时可能抛异常；没有地址可开时小程序只提示，不应让整个请求失败。
    open = null
  }
  return { open, navigated: false }
}

function navigateTarget(params: DshOpenParams): NavigateTarget | null {
  switch (params.target) {
    case 'app':
      return null
    case 'plugin-page':
      return { kind: 'plugin-page' }
    case 'session':
      // 校验已经保证会话目标带着会话 ID。
      return params.sessionId === undefined ? null : { kind: 'session', sessionId: params.sessionId }
  }
}

/** dsh.open 的处理函数（登记到小程序请求的处理表）。参数来自小程序，按不可信输入校验，不合格时以 invalid-params 拒绝。 */
export function createDshOpenHandler(deps: OpenDshDeps): AppRequestHandler<'dsh.open'> {
  return (params) => {
    const bad = validate(PARAMS, params)
    if (bad !== null) return Promise.reject(new DaybookError('daybook/invalid-params', bad))
    return Promise.resolve(planOpenDsh(params, deps))
  }
}
