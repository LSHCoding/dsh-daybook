// 小程序的语言和明暗跟随 dsh（需求 S-03，design-spec 4.1 第 10 点、12）。改编自 dsh-promptx 的 src/web/appearance.ts（同一维护者，MIT）。
//
// Host 用 settings.describe({ redactSecrets: true }) 只读两个命名空间的偏好：`locale`（dsh-client-locale，字段 preference，
// 没有时表示跟随浏览器）和 `ui-theme`（dsh-client-ui-theme，字段 preference：light、dark、system）。结果不进日志。
// dsh 没有设语言偏好时界面跟随浏览器的语言列表，Host 看不到，只能用页面经 client-state 上报的生效语言；
// 从没有页面上报过时为 null，由小程序跟随系统语言（12）。结果经 host.state 推给小程序，工具和教练技能的语言也取它。

import { mapLocaleTag, type Locale } from '../shared/i18n/index.ts'
import type { HostState } from '../shared/protocol.ts'

export type HostAppearance = HostState['appearance']
export type AppearanceTheme = HostAppearance['theme']

/**
 * settings 服务里用到的部分（dsh-settings lib/types/index.d.ts 的 SettingsForms.describe；SettingsNamespace 是带品牌的字符串）。
 * 读不到（服务不在、抛异常）时按没有偏好处理。
 */
export interface SettingsDescriber {
  describe(options?: { redactSecrets?: boolean }): ReadonlyArray<{ readonly ns: string; readonly value: unknown }>
}

/** dsh 设置里的两项偏好。locale 为 null 表示 dsh 没有语言偏好（界面跟随浏览器）。 */
export interface AppearancePreferences {
  locale: Locale | null
  theme: AppearanceTheme
}

/** dsh-client-locale 的命名空间和字段（0.2.2-rc.1 的 LOCALE_SETTINGS_NAMESPACE、LOCALE_PREFERENCE_FIELD）。 */
export const LOCALE_NAMESPACE = 'locale'
/** dsh-client-ui-theme 的命名空间（THEME_SETTINGS_NAMESPACE）。 */
export const THEME_NAMESPACE = 'ui-theme'
const PREFERENCE_FIELD = 'preference'

const THEMES: readonly AppearanceTheme[] = ['light', 'dark', 'system']

const NO_PREFERENCES: AppearancePreferences = { locale: null, theme: 'system' }

/** 读两项偏好。只取 locale.preference 和 ui-theme.preference，别的命名空间、别的字段一概不看。 */
export function readAppearancePreferences(settings: SettingsDescriber | undefined): AppearancePreferences {
  if (settings === undefined) return { ...NO_PREFERENCES }
  let rows: ReadonlyArray<{ readonly ns: string; readonly value: unknown }>
  try {
    rows = settings.describe({ redactSecrets: true })
  } catch {
    // settings 服务正在卸载等：当作没有偏好。
    return { ...NO_PREFERENCES }
  }
  const result: AppearancePreferences = { ...NO_PREFERENCES }
  for (const row of rows) {
    if (row.ns !== LOCALE_NAMESPACE && row.ns !== THEME_NAMESPACE) continue
    const value = row.value
    if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, PREFERENCE_FIELD)) continue
    const preference = (value as Record<string, unknown>)[PREFERENCE_FIELD]
    if (row.ns === LOCALE_NAMESPACE) result.locale = typeof preference === 'string' ? mapLocaleTag(preference) : null
    else result.theme = THEMES.find(theme => theme === preference) ?? 'system'
  }
  return result
}

/** 合成推给小程序的外观：语言先看 dsh 的偏好，再看页面上报的生效语言；明暗只看 dsh 的偏好。 */
export function resolveAppearance(preferences: AppearancePreferences, reportedLocale: string | null): HostAppearance {
  return { locale: preferences.locale ?? mapLocaleTag(reportedLocale), theme: preferences.theme }
}

/**
 * Host 一侧的外观状态：settings 服务出现、消失或 dsh 设置变化时 refresh()，页面上报语言时 setReportedLocale()，
 * 结果变了才通知监听者（Host 据此推 host.state）。
 */
export class AppearanceSync {
  #settings: SettingsDescriber | undefined
  #preferences: AppearancePreferences = { ...NO_PREFERENCES }
  #reported: string | null = null
  #current: HostAppearance = resolveAppearance(NO_PREFERENCES, null)
  readonly #listeners = new Set<() => void>()

  /** settings 服务出现（或消失时传 undefined）：换掉来源并重读偏好。 */
  setSettings(settings: SettingsDescriber | undefined): void {
    this.#settings = settings
    this.refresh()
  }

  /** dsh 的语言或明暗设置变了：重读偏好。 */
  refresh(): void {
    this.#preferences = readAppearancePreferences(this.#settings)
    this.#update()
  }

  /** 页面上报的生效语言（StatusStore.reportedLocale() 的结果）。 */
  setReportedLocale(tag: string | null): void {
    if (tag === this.#reported) return
    this.#reported = tag
    this.#update()
  }

  get(): HostAppearance {
    return { ...this.#current }
  }

  /** dsh 当前的界面语言；还不知道时为 null（工具的错误说明就中英文都给）。 */
  locale(): Locale | null {
    return this.#current.locale
  }

  /** 页面最近上报、能认出来的语言（教练技能在 dsh 没有语言偏好时用它）。 */
  reportedLocale(): Locale | null {
    return mapLocaleTag(this.#reported)
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #update(): void {
    const next = resolveAppearance(this.#preferences, this.#reported)
    if (next.locale === this.#current.locale && next.theme === this.#current.theme) return
    this.#current = next
    for (const listener of [...this.#listeners]) {
      try {
        listener()
      } catch {
        // 监听者自己记日志；这里不能让一次通知失败打断其余的。
      }
    }
  }
}
