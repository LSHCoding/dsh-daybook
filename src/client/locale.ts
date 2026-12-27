// Client 的文案（design-spec 12）：配置页和范围芯片的全部文字，经 dsh 的 locale 服务注册到 `daybook` 命名空间，
// 组件从 dsh 注入的 `t` 取文案，跟着 dsh 的界面语言即时切换。错误码的文案不在这里重复，复用 shared/i18n/errors.ts。
// 结构改编自 dsh-promptx 的 src/client/locale.ts（同一维护者，MIT）：字典、类型合并声明、errorText 的写法沿用它。
// 中文以需求和技术方案里写定的原文为准（如「小程序正在准备」「重启小窗」「查看范围」），英文是同样含义的翻译；
// 两份字典的键和 `{name}` 占位符必须一致，测试逐项核对。

import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { ErrorCode, ErrorInfo } from '../shared/errors.ts'
import { ERROR_STRINGS, errorMessage } from '../shared/i18n/errors.ts'
import { defineStrings, mapLocaleTag, placeholders, type Locale } from '../shared/i18n/index.ts'
import type { ConfigFieldError, DaybookConfig } from '../shared/panel.ts'

/** dsh locale 服务里本插件的命名空间。 */
export const LOCALE_NS = 'daybook'

export const CLIENT_STRINGS = defineStrings({
  summary: 'daybook 小程序的连接、运行时和 AI 材料预算。',
  loading: '正在读取 daybook 的状态…',
  loadFailed: '连不上 daybook 插件（{reason}），正在重试…',
  reconnecting: '和 daybook 插件的连接断了，正在重连；下面显示的可能不是最新状态。',

  sectionCompanion: '小程序',
  sectionRuntime: '运行时',
  sectionAi: 'AI',
  sectionData: '数据',

  connectionLabel: '连接状态',
  companionWaitingRuntime: '小程序正在准备',
  companionConnecting: '正在连接小程序',
  companionStarting: '正在启动小程序',
  companionConnected: '已连接小程序',
  companionReconnecting: '和小程序的连接断了，正在重连',
  companionFailed: '小程序连接异常',
  companionStopped: '小程序已退出',
  companionPaused: '运行时已删除，小程序已停止',
  appVersionPart: '版本 {version}',
  companionReason: '原因：{reason}',
  restartsExhausted: '60 秒内连续意外退出了 3 次，已停止自动重启。可以点「启动小程序」再试。',
  outdatedHostNewer: '有新版本，重启小窗以更新。',
  outdatedHostNewerFromMenu: '请在小程序的菜单栏或托盘菜单里选择「重启小窗」以更新。',
  outdatedHostOlder: '这个 profile 的插件版本比小程序旧，请升级插件。',
  appBusy: '小程序正在恢复、清除或备份数据，完成前可能响应较慢。',
  hostsLine: '连接着小程序的 profile：{list}',
  hostItem: '{profile}（插件 {version}）',
  hostItemActive: '{profile}（插件 {version}，发送目标）',
  listSeparator: '、',
  pidHint: '小程序进程号：{pid}',
  startCompanion: '启动小程序',
  openMain: '打开主窗口',
  restartCompanion: '重启小窗',

  shortcutsLabel: '全局快捷键',
  shortcutCapture: '呼出快速记录',
  shortcutMain: '打开主窗口',
  shortcutCompose: '到今天输入',
  shortcutActive: '{shortcut} 已生效',
  shortcutWarning: '{shortcut} 已登记，{reason}',
  shortcutFailed: '{shortcut} 没有生效：{reason}',
  shortcutOff: '没有设置',
  shortcutsUnknown: '小程序连接后，这里显示快捷键的注册状态。',
  shortcutsPending: '正在读取快捷键的注册状态…',
  shortcutsHint: '快捷键在小程序的「设置」里修改。',

  runtimeLabel: '运行时',
  runtimeReady: '已就绪 · Electron {version}',
  runtimeMissing: '还没有下载 Electron {version}',
  runtimePaused: '运行时已删除，自动下载已暂停；点「下载」重新下载。',
  runtimeDownloading: '正在下载 Electron {version}',
  runtimeExtracting: '正在解压 Electron {version}',
  runtimeFailed: '运行时没有准备好：{reason}',
  runtimeUnsupported: '这台电脑的系统或处理器不在支持范围内，小程序不能使用。',
  runtimeBytes: '{received} / {total}（{percent}%）',
  runtimeBytesUnknown: '已下载 {received}',
  runtimeWaitingOther: '另一个 dsh 进程正在下载运行时，下载完成后这里直接使用。',
  runtimeSourcePart: '下载源：{source}',
  sourceMirror: '国内镜像',
  sourceOfficial: '官方源',
  runtimeDir: '运行时目录：{dir}',
  runtimeProgressLabel: '运行时下载进度',
  download: '下载',
  retry: '重试',
  deleteRuntime: '删除运行时',
  deleteRuntimeConfirm: '删除前会先让小程序退出；删除后不再自动下载，直到你点「下载」或下次启动插件。',
  deleteRuntimeConfirmButton: '删除',
  cancel: '取消',
  deleteAbandoned: '小程序还在运行，已放弃删除运行时。请先从菜单栏或托盘菜单退出小程序，再删除。',
  runtimeInUse: '这些版本正在被小程序使用，没有删除：{list}',

  runtimeSourceLabel: '下载源',
  runtimeSourceAuto: '自动（先用国内镜像，失败时换官方源）',
  runtimeSourceMirror: '只用国内镜像',
  runtimeSourceOfficial: '只用官方源（GitHub）',
  runtimeSourceHint: '从下一次下载开始生效。',

  modelLabel: '模型',
  modelLine: '将发送到：{profile} · {model}',
  modelThisProfile: '这个 profile 的模型：{profile} · {model}',
  modelDefaultName: '默认模型',
  modelUnavailable: 'dsh 里还没有可用的模型，请先在 dsh 的设置里配置模型。',
  modelOtherTarget: '小程序现在选定的发送目标是 {profile}，开对话、生成复盘和规划会发到那里；可以在小程序里切换。',
  modelTargetOffline: '小程序选定的发送目标是另一个 profile，它现在没有连着小程序；开对话、生成复盘和规划要等它连上，或者在小程序里切换。',
  budgetLabel: '材料预算上限',
  budgetHint: '按估算的 token 计，{min} 到 {max}，默认 {default}。下一次预览按新预算计算。',
  toolsLabel: '工具与技能',
  toolsLine: '给 dsh Agent 的工具：{tools}',
  skillLine: '教练技能：{skill}（在会话里输入 /{skill} 也能手动调用）',
  scopeRule: '这些工具只在以前从小程序开出、附加了任务或项目的对话里读得到材料；其他 dsh 会话只能看到项目和任务的标题。要商量安排，请在小程序的「今天」里说，或在任务、项目页点「商量一下」。',
  approvalRule: '在以前从小程序开出的教练会话里，Agent 调用 daybook 以外的工具（读文件、执行命令等）前会先请你批准。',
  proposalRule: 'Agent 提出的任务、时间块和想法只是待确认的建议，要在小程序的「待确认」页确认后才会写入。',

  dataDir: '数据目录：{dir}',
  launcherPath: '启动入口：{path}（dsh 没有运行时，用它启动小程序）',
  launcherPending: '启动入口会在运行时准备好之后生成。',
  permissionWarning: '数据目录的权限没能收紧，这台电脑上的其他账户可能读得到 daybook 的数据。',
  otherSettings: '其余设置在小程序的「设置」里：全局快捷键、登录时自动启动、保存后隐藏小窗、结束专注后提示「记一条」、周起始、语言与外观、发送目标、外部 Agent（MCP）、导出与恢复、清除全部数据。',

  save: '保存',
  saving: '保存中…',
  saveFailedFields: '有设置没有通过检查，改动已保留，改好后再保存。',
  saveFailed: '没有保存成功：{reason}。改动已保留，可以再试一次。',
  actionFailed: '操作没有完成：{reason}',
  fieldBudgetInvalid: '请填 {min} 到 {max} 之间的整数。',
  fieldRuntimeSourceInvalid: '下载源只能选自动、国内镜像或官方源。',

  errWithDetail: '{message}（{detail}）',
  errUnknown: '错误 {code}',
  errNameUnknown: '未知',

  chipLabel: 'daybook 范围',
  chipAttached: '已附加：{scopeLabel} · {entryCount} 条想法',
  chipAttachedOne: '已附加：{scopeLabel} · {entryCount} 条想法',
  chipViewScope: '查看范围',
  chipOpenFailed: '没能打开：{reason}',
}, {
  summary: 'Connection, runtime, and AI material budget of the daybook companion app.',
  loading: 'Reading the daybook status…',
  loadFailed: 'Cannot reach the daybook plugin ({reason}). Retrying…',
  reconnecting: 'Lost the connection to the daybook plugin; reconnecting. The status below may be out of date.',

  sectionCompanion: 'Companion app',
  sectionRuntime: 'Runtime',
  sectionAi: 'AI',
  sectionData: 'Data',

  connectionLabel: 'Connection',
  companionWaitingRuntime: 'The companion app is getting ready',
  companionConnecting: 'Connecting to the companion app',
  companionStarting: 'Starting the companion app',
  companionConnected: 'Connected to the companion app',
  companionReconnecting: 'Lost the connection to the companion app; reconnecting',
  companionFailed: 'Cannot connect to the companion app',
  companionStopped: 'The companion app has quit',
  companionPaused: 'The runtime was deleted and the companion app is stopped',
  appVersionPart: 'version {version}',
  companionReason: 'Reason: {reason}',
  restartsExhausted: 'It quit unexpectedly 3 times within 60 seconds, so automatic restarts have stopped. Click Start app to try again.',
  outdatedHostNewer: 'A new version is available. Restart the app to update.',
  outdatedHostNewerFromMenu: 'Choose Restart daybook from the companion app menu in the menu bar or tray menu to update.',
  outdatedHostOlder: 'The plugin in this profile is older than the companion app. Upgrade the plugin.',
  appBusy: 'The companion app is restoring, clearing, or backing up data and may respond slowly until it finishes.',
  hostsLine: 'Profiles connected to the companion app: {list}',
  hostItem: '{profile} (plugin {version})',
  hostItemActive: '{profile} (plugin {version}, send target)',
  listSeparator: ', ',
  pidHint: 'Companion app process ID: {pid}',
  startCompanion: 'Start app',
  openMain: 'Open main window',
  restartCompanion: 'Restart app',

  shortcutsLabel: 'Global shortcuts',
  shortcutCapture: 'Quick capture',
  shortcutMain: 'Open main window',
  shortcutCompose: 'Type into Today',
  shortcutActive: '{shortcut} is active',
  shortcutWarning: '{shortcut} is registered. {reason}',
  shortcutFailed: '{shortcut} is not active: {reason}',
  shortcutOff: 'Not set',
  shortcutsUnknown: 'The registration status of the shortcuts appears here once the companion app is connected.',
  shortcutsPending: 'Reading the registration status of the shortcuts…',
  shortcutsHint: 'Change the shortcuts in the companion app\'s Settings.',

  runtimeLabel: 'Runtime',
  runtimeReady: 'Ready · Electron {version}',
  runtimeMissing: 'Electron {version} is not downloaded yet',
  runtimePaused: 'The runtime was deleted and automatic download is paused. Click Download to get it again.',
  runtimeDownloading: 'Downloading Electron {version}',
  runtimeExtracting: 'Extracting Electron {version}',
  runtimeFailed: 'The runtime is not ready: {reason}',
  runtimeUnsupported: 'This computer\'s operating system or processor is not supported, so the companion app cannot run.',
  runtimeBytes: '{received} of {total} ({percent}%)',
  runtimeBytesUnknown: '{received} downloaded',
  runtimeWaitingOther: 'Another dsh process is downloading the runtime; it will be used here once the download finishes.',
  runtimeSourcePart: 'Source: {source}',
  sourceMirror: 'China mirror',
  sourceOfficial: 'Official source',
  runtimeDir: 'Runtime folder: {dir}',
  runtimeProgressLabel: 'Runtime download progress',
  download: 'Download',
  retry: 'Retry',
  deleteRuntime: 'Delete runtime',
  deleteRuntimeConfirm: 'The companion app quits first. After deleting, automatic download stays paused until you click Download or the plugin starts again.',
  deleteRuntimeConfirmButton: 'Delete',
  cancel: 'Cancel',
  deleteAbandoned: 'The companion app is still running, so the runtime was not deleted. Quit the app from the menu bar or tray menu first, then delete.',
  runtimeInUse: 'These versions are in use by the companion app and were not deleted: {list}',

  runtimeSourceLabel: 'Download source',
  runtimeSourceAuto: 'Automatic (China mirror first, then the official source)',
  runtimeSourceMirror: 'China mirror only',
  runtimeSourceOfficial: 'Official source (GitHub) only',
  runtimeSourceHint: 'Applies from the next download.',

  modelLabel: 'Model',
  modelLine: 'Will send to: {profile} · {model}',
  modelThisProfile: 'Model in this profile: {profile} · {model}',
  modelDefaultName: 'default model',
  modelUnavailable: 'No model is available in dsh yet. Set one up in the dsh settings first.',
  modelOtherTarget: 'The companion app currently sends conversations, reviews, and plans to {profile}. You can switch it in the app.',
  modelTargetOffline: 'The companion app sends conversations, reviews, and plans to another profile, which is not connected right now. Wait for it to connect, or switch in the app.',
  budgetLabel: 'Material budget',
  budgetHint: 'Estimated tokens, {min} to {max}; the default is {default}. The next preview uses the new budget.',
  toolsLabel: 'Tools and skill',
  toolsLine: 'Tools for the dsh Agent: {tools}',
  skillLine: 'Coaching skill: {skill} (you can also type /{skill} in a session)',
  scopeRule: 'These tools can read materials only in earlier conversations opened from the companion app with a task or project attached; in other dsh sessions they see only project and task titles. To talk things over, write on the "Today" page of the companion app, or choose "Talk it over" on a task or project page.',
  approvalRule: 'In an earlier coaching session opened from the companion app, the Agent asks for your approval before using any tool outside daybook (reading files, running commands, and so on).',
  proposalRule: 'Tasks, time blocks, and notes the Agent proposes are suggestions; nothing is written until you confirm them on the "To confirm" page of the companion app.',

  dataDir: 'Data folder: {dir}',
  launcherPath: 'Launcher: {path} (starts the companion app when dsh is not running)',
  launcherPending: 'The launcher is created once the runtime is ready.',
  permissionWarning: 'The permissions of the data folder could not be restricted, so other accounts on this computer may be able to read your daybook data.',
  otherSettings: 'Other settings are in the companion app\'s Settings: global shortcuts, launch at login, hiding after saving, the prompt to add a note after a focus session ends, week start, language and appearance, the send target, external agents (MCP), export and restore, and clearing all data.',

  save: 'Save',
  saving: 'Saving…',
  saveFailedFields: 'Some settings did not pass the checks. Your changes are kept; correct them and save again.',
  saveFailed: 'Could not save: {reason}. Your changes are kept; try again.',
  actionFailed: 'The action did not complete: {reason}',
  fieldBudgetInvalid: 'Enter a whole number from {min} to {max}.',
  fieldRuntimeSourceInvalid: 'Choose Automatic, China mirror, or Official source.',

  errWithDetail: '{message} ({detail})',
  errUnknown: 'Error {code}',
  errNameUnknown: 'unknown',

  chipLabel: 'daybook scope',
  chipAttached: 'Attached: {scopeLabel} · {entryCount} notes',
  chipAttachedOne: 'Attached: {scopeLabel} · {entryCount} note',
  chipViewScope: 'View scope',
  chipOpenFailed: 'Could not open: {reason}',
})

/** `daybook` 命名空间的全部键。 */
export type DaybookLocaleKey = keyof typeof CLIENT_STRINGS.zh

/** 注册给 dsh 的两份字典。 */
export const zh: Record<DaybookLocaleKey, string> = CLIENT_STRINGS.zh
export const en: Record<DaybookLocaleKey, string> = CLIENT_STRINGS.en

// 按 dsh 官方的类型合并方式声明本插件的文案命名空间（dsh-client-ui-slots 的 LocaleNamespaceMap）：
// 这样 ctx.locale.register 会逐键核对两份字典，slot 注入的 `t` 也按这些键收窄。
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** daybook 配置页与范围芯片的文案。 */
    daybook: DaybookLocaleKey
  }
}

/**
 * 组件用到的翻译函数：dsh 注入的 `t`（`TranslateNS<'daybook'>`）可以直接当它用。
 * 单独写出这个窄类型，是为了让组件和测试不依赖 dsh 的运行时，只依赖键名。
 */
export type DaybookTranslate = (key: DaybookLocaleKey, params?: Record<string, unknown>) => string

/**
 * dsh 的界面语言（zh-CN、en-US、ja…）→ 错误文案用的语言。认语言标签用 shared 的 mapLocaleTag（和 Host、小程序同一套规则），
 * 认不出的（ja 之类）跟 dsh 自己一样退到英文（dsh-client-locale 的 FALLBACK_LOCALE）。
 */
export function resolveLanguage(active: string | null | undefined): Locale {
  return mapLocaleTag(active) ?? 'en'
}

function isKnownCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_STRINGS.zh, code)
}

/**
 * 错误的显示文案。错误码的文案取 shared/i18n/errors.ts（和小程序同一份）；detail 是系统错误信息之类的补充
 * （按约定不含用户内容），有就跟在后面。模板里带 `{name}` 的（「可能与系统快捷键冲突：{name}」）用 detail 填进去，
 * 不再重复跟一遍。不认识的错误码（例如更新版本的小程序报来的）显示错误码本身，便于排查。
 */
export function errorText(t: DaybookTranslate, language: Locale, info: ErrorInfo): string {
  const detail = info.detail?.trim() ?? ''
  if (!isKnownCode(info.code)) {
    const message = t('errUnknown', { code: info.code })
    return detail === '' ? message : t('errWithDetail', { message, detail })
  }
  if (placeholders(ERROR_STRINGS[language][info.code]).includes('name')) {
    return errorMessage(language, info, { name: detail === '' ? t('errNameUnknown') : detail })
  }
  const message = errorMessage(language, info)
  return detail === '' ? message : t('errWithDetail', { message, detail })
}

/** 字段级错误（Host 的校验结果或页面自己的检查）的文案。 */
export function fieldErrorText(
  t: DaybookTranslate,
  field: keyof DaybookConfig,
  _error: ConfigFieldError,
  range: { min: string; max: string },
): string {
  // ConfigFieldError 目前只有 value-invalid 一种；按字段给出具体要求比一句「值不合法」有用。
  return field === 'materialBudget' ? t('fieldBudgetInvalid', range) : t('fieldRuntimeSourceInvalid')
}
