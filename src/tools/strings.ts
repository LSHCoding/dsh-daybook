// daybook_* 工具失败时给模型看的说明（design-spec 10.4：小程序没连接时抛错，Agent 看到失败的工具结果）。
// 模型会把它转述给用户，所以写成看得懂、能照着做的话；不带任何用户内容，只带错误码。

import { defineStrings, makeT, type Locale } from '../shared/i18n/index.ts'

export const TOOL_STRINGS = defineStrings({
  'error.notConnectedRead': 'daybook 小程序没有连接，无法读取资料。请用户先打开 daybook 小程序（也可以在 dsh 的 daybook 插件配置页启动它），再重试。',
  'error.notConnectedPropose': 'daybook 小程序没有连接，建议没有提交，也没有创建任何内容。请用户先打开 daybook 小程序（也可以在 dsh 的 daybook 插件配置页启动它），再重试。',
  'error.protocolMismatchRead': 'daybook 小程序与插件的版本不兼容，无法读取资料。{hint}',
  'error.protocolMismatchPropose': 'daybook 小程序与插件的版本不兼容，建议没有提交，也没有创建任何内容。{hint}',
  'error.restartFromMenu': '请用户在小程序的菜单栏或托盘菜单里选择「重启小窗」以更新，再重试。',
  'error.upgradePlugin': '请用户升级当前 profile 的 daybook 插件，再重试。',
  'error.disconnected': '与 daybook 小程序的连接在请求过程中断开了，这次没有拿到结果，可以稍后重试。',
  'error.timeout': 'daybook 小程序没有及时响应，这次没有拿到结果，可以稍后重试。',
  'error.proposeResultUnknown': '没有收到 daybook 小程序的结果。建议可能已经在小程序的「待确认」页里。再次提出之前，先请用户查看。',
  'error.cancelled': '这次调用已取消，没有等到 daybook 小程序的结果。',
  'error.cancelledAfterSendPropose': '这次调用已取消，没有等到 daybook 小程序的结果；但建议在取消前已经发出，可能已经在小程序的「待确认」页里。再次提出之前，先请用户去那里看一下。',
  'error.rejected': 'daybook 小程序没有接受这次请求：{reason}（错误码 {code}）',
  'error.unexpected': 'daybook 小程序返回的结果和这个插件版本对不上（可能需要重启 daybook 小程序以更新），这次没有拿到结果。',
  'error.unsupported': '正在运行的 daybook 小程序还不支持这个工具（可能需要重启 daybook 小程序以更新），这次没有拿到结果。',
  'error.failed': 'daybook 处理这次请求时出错了（错误码 {code}），可以稍后重试。',
}, {
  'error.notConnectedRead': 'The daybook app is not connected, so its data cannot be read. Ask the user to open the daybook app (it can also be started from the daybook plugin page in dsh) and try again.',
  'error.notConnectedPropose': 'The daybook app is not connected, so nothing was submitted and nothing was created. Ask the user to open the daybook app (it can also be started from the daybook plugin page in dsh) and try again.',
  'error.protocolMismatchRead': 'The daybook app and plugin versions are incompatible, so its data cannot be read. {hint}',
  'error.protocolMismatchPropose': 'The daybook app and plugin versions are incompatible, so nothing was submitted and nothing was created. {hint}',
  'error.restartFromMenu': 'Ask the user to choose Restart daybook from the companion app menu in the menu bar or tray menu, then try again.',
  'error.upgradePlugin': 'Ask the user to upgrade the plugin in this profile, then try again.',
  'error.disconnected': 'The connection to the daybook app was lost during the request, so there is no result. Try again later.',
  'error.timeout': 'The daybook app did not respond in time, so there is no result. Try again later.',
  'error.proposeResultUnknown': 'The daybook app did not return a result. The suggestions may already be waiting on the "To confirm" page of the daybook app. Ask the user to check there before suggesting them again.',
  'error.cancelled': 'This call was cancelled before the daybook app answered.',
  'error.cancelledAfterSendPropose': 'This call was cancelled before the daybook app answered, but the suggestions had already been sent and may already be waiting on the "To confirm" page of the daybook app. Ask the user to check there before suggesting them again.',
  'error.rejected': 'The daybook app did not accept this request: {reason} (error code {code})',
  'error.unexpected': 'The daybook app returned a result this plugin version does not understand (restarting the daybook app may update it), so there is no result.',
  'error.unsupported': 'The running daybook app does not support this tool yet (restarting the daybook app may update it), so there is no result.',
  'error.failed': 'daybook failed to handle this request (error code {code}). Try again later.',
})

export type ToolStringKey = keyof typeof TOOL_STRINGS.zh

type Vars = Readonly<Record<string, string | number>>

const translate = makeT(TOOL_STRINGS)

/**
 * 已知界面语言时只给这一种；还不知道时中英文都给（模型能读懂任意一种，再用用户的语言转述）。
 * vars 可以按语言给（例如错误原因本身也要翻译）。
 */
export function toolText(locale: Locale | null, key: ToolStringKey, vars?: Vars | ((locale: Locale) => Vars)): string {
  const varsFor = (l: Locale): Vars | undefined => (typeof vars === 'function' ? vars(l) : vars)
  if (locale !== null) return translate(locale, key, varsFor(locale))
  return `${translate('zh', key, varsFor('zh'))}\n${translate('en', key, varsFor('en'))}`
}
