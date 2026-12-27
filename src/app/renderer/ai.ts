// AI 入口的可用性（design-spec 6、10.11，需求 A-05、A-07、4.8）：按 app.status 判断「和教练聊」「生成复盘」「生成规划」
// 现在能不能发送、发到哪里。发送目标是用户选定的 Host（D30）：选定的 profile 不在线时只提示并提供切换，
// 从不自动换用别的 profile。这里只放纯函数，界面组件和测试共用。

import type { ErrorInfo } from '../../shared/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { DEEPSEEK_ACCOUNT, DEEPSEEK_API } from '../../shared/model-pick.ts'
import type { AppStatus, ConnectionState, HostView, ModelNow, ModelSource } from '../../shared/types.ts'
import { describeError, type Translate } from './i18n.ts'

export type AiAvailability =
  /** 选定的 Host 在线且有模型：可以发送。 */
  | { kind: 'ready'; host: HostView }
  /** 选定的 Host 在线，但它报告 dsh 里还没有可用的模型。 */
  | { kind: 'no-model'; host: HostView }
  /** 选定的 profile 不在线，别的在线：提示并提供切换（hosts 是在线的那些）。profile 为 null 表示还没选过。 */
  | { kind: 'target-offline'; profile: string | null; hosts: HostView[] }
  /** 没有已认证的 Host：dsh 没有运行（或正在连接、连接异常）。 */
  | { kind: 'no-host'; connection: ConnectionState; error: ErrorInfo | null }

export function aiAvailability(status: AppStatus | null): AiAvailability {
  if (status === null || status.hosts.length === 0) {
    return { kind: 'no-host', connection: status?.connection ?? 'offline', error: status?.connectionError ?? null }
  }
  const active = status.activeHostId === null ? undefined : status.hosts.find(host => host.id === status.activeHostId)
  if (active === undefined) return { kind: 'target-offline', profile: status.preferredProfile, hosts: status.hosts }
  if (!active.modelAvailable) return { kind: 'no-model', host: active }
  return { kind: 'ready', host: active }
}

/**
 * 没有已认证的 Host 时的说明：正在连接、连接异常（带原因）、dsh 没有运行（4.8）。入口旁的提示、发送目标行、
 * 点了不可用的入口后弹出的说明都用这一句，三处不会说法不一。
 */
export function noHostText(t: Translate, locale: Locale, connection: ConnectionState, error: ErrorInfo | null): string {
  if (connection === 'connecting') return t('ai.connecting')
  if (connection === 'error') return t('ai.connectionError', { reason: describeError(locale, error ?? { code: 'daybook/internal' }) })
  return t('ai.offline.title')
}

/** dsh 默认模型的显示名；Host 报告了有模型、但没给名字时用「dsh 默认模型」。 */
export function modelName(t: Translate, host: HostView): string {
  return host.modelName === null || host.modelName === '' ? t('ai.modelUnknown') : labelOf(t, host.modelName, host.modelSource)
}

/** 这一处真会用的模型（说话、复盘和规划各选各的，app.status.models）；没选过就是 dsh 的默认。 */
export function chosenName(t: Translate, now: ModelNow | null, host: HostView): string {
  return now === null || now.name === null ? modelName(t, host) : labelOf(t, now.name, now.source)
}

/** 这一家怎么叫。用账号登录的那一家，dsh 自己的菜单也不用适配器给的英文名。 */
export function sourceName(t: Translate, source: ModelSource): string {
  return source.provider === DEEPSEEK_ACCOUNT ? t('model.account') : source.providerName
}

/** 模型的名字；别家也有同名的（source 有值）时后面写上是哪一家。 */
export function labelOf(t: Translate, name: string, source: ModelSource | undefined): string {
  if (source === undefined) return name
  const from = source.provider === DEEPSEEK_ACCOUNT ? t('model.from.account') : source.provider === DEEPSEEK_API ? t('model.from.api') : source.providerName
  return t('model.from', { name, source: from })
}

/** 发送目标选择里的一项（profile、模型、插件版本是否一致）：设置页的发送目标和 AI 入口旁的切换共用。 */
export function hostOptionLabel(t: Translate, host: HostView): string {
  const model = host.modelAvailable && host.modelName !== null ? host.modelName : t('settings.target.noModel')
  const label = t('settings.target.option', { profile: host.profile, model })
  return host.outdated === null ? label : `${label} · ${t('settings.target.outdated')}`
}

const GROUPED = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

/**
 * 估算的 token 数，按千分位写全（3,212 / 24,000），界面另外写明是估算（design-spec 10.2）。
 * 不缩写成「24k」：估算 24,010、预算 24,000 时两边都会写成 24k，界面却说超出预算，用户看不懂。
 */
export function tokenText(value: number): string {
  return GROUPED.format(Math.max(0, Math.round(value)))
}
