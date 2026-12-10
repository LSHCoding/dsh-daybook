// 小程序的语言与明暗（design-spec 12，需求 S-03）。改编自 dsh-promptx 的 src/app/main/appearance.ts（同一维护者，MIT）。
//
// 偏好里「语言」「明暗」各自是：跟随 dsh（默认）/ 跟随系统 / 固定。
// - 跟随 dsh：用当前选定的 Host 经 host.state 推来的值，并记进偏好（lastDshAppearance）；dsh 离线时用记下的值；
//   从未同步过、或 dsh 自己也没有偏好（语言为 null、明暗为 system）时跟随系统。
// - 跟随系统：语言看 app.getPreferredSystemLanguages()，明暗看 nativeTheme.shouldUseDarkColors。
// 只采用选定 Host 的值（HostHub.activeHostState()），别的 profile 的 dsh 语言不影响小程序。

import { mapLocaleTag, type Locale } from '../../shared/i18n/index.ts'
import type { HostState } from '../../shared/protocol.ts'
import type { Prefs } from '../../shared/types.ts'

export type Theme = 'light' | 'dark'

export type DshAppearance = HostState['appearance']

/**
 * 系统外观的来源。Electron 的 app 和 nativeTheme 组成的对象就满足它：
 * `{ getPreferredSystemLanguages: () => app.getPreferredSystemLanguages(), nativeTheme }`。
 */
export interface SystemAppearanceSource {
  getPreferredSystemLanguages: () => readonly string[]
  nativeTheme: { readonly shouldUseDarkColors: boolean }
}

export interface ResolvedAppearance {
  locale: Locale
  theme: Theme
}

/** 系统首选语言里第一个能映射到 zh / en 的；都不认识时用英文。 */
export function systemLocale(languages: readonly string[]): Locale {
  for (const tag of languages) {
    const locale = mapLocaleTag(tag)
    if (locale !== null) return locale
  }
  return 'en'
}

/** 跟随 dsh 时用的 dsh 外观：选定的 Host 在线就用它推来的，否则用上次记下的，都没有时为 null。 */
function dshAppearance(active: DshAppearance | null, last: Prefs['lastDshAppearance']): DshAppearance | null {
  return active ?? last
}

export function resolveLocale(
  preference: Prefs['locale'],
  active: DshAppearance | null,
  last: Prefs['lastDshAppearance'],
  languages: readonly string[],
): Locale {
  if (preference === 'zh' || preference === 'en') return preference
  if (preference === 'dsh') {
    const locale = dshAppearance(active, last)?.locale ?? null
    if (locale !== null) return locale
  }
  return systemLocale(languages)
}

export function resolveTheme(
  preference: Prefs['theme'],
  active: DshAppearance | null,
  last: Prefs['lastDshAppearance'],
  systemDark: boolean,
): Theme {
  if (preference === 'light' || preference === 'dark') return preference
  if (preference === 'dsh') {
    const theme = dshAppearance(active, last)?.theme ?? 'system'
    if (theme !== 'system') return theme
  }
  return systemDark ? 'dark' : 'light'
}

/**
 * 生效的语言和明暗。prefs 只用到 locale、theme、lastDshAppearance；active 是选定 Host 的 host.state.appearance（离线时为 null）。
 */
export function resolveAppearance(
  prefs: Pick<Prefs, 'locale' | 'theme' | 'lastDshAppearance'>,
  active: DshAppearance | null,
  system: SystemAppearanceSource,
): ResolvedAppearance {
  return {
    locale: resolveLocale(prefs.locale, active, prefs.lastDshAppearance, system.getPreferredSystemLanguages()),
    theme: resolveTheme(prefs.theme, active, prefs.lastDshAppearance, system.nativeTheme.shouldUseDarkColors),
  }
}

/**
 * 选定的 Host 推来新外观时，要不要更新偏好里的 lastDshAppearance：值变了才更新（返回新值），没变或离线时返回 null。
 * 不管偏好是不是「跟随 dsh」都记：用户之后切回「跟随 dsh」、而 dsh 恰好离线时，用的是最近一次的真实值。
 */
export function nextLastDshAppearance(active: DshAppearance | null, last: Prefs['lastDshAppearance']): DshAppearance | null {
  if (active === null) return null
  if (last?.locale === active.locale && last.theme === active.theme) return null
  return { locale: active.locale, theme: active.theme }
}

/**
 * 主窗口底色：`--db-bg` 的浅色和深色值（renderer/styles/tokens.css）。
 * 窗口在界面第一次绘制前就用这个颜色，显示时不会先闪一下白底。
 */
export const WINDOW_BACKGROUND: Readonly<Record<Theme, string>> = {
  light: '#FBFAF7',
  dark: '#1C1B19',
}

/** 快速记录小窗底色：`--db-surface`。 */
export const CAPTURE_BACKGROUND: Readonly<Record<Theme, string>> = {
  light: '#FFFFFF',
  dark: '#2B2A26',
}

/** Windows / Linux 的 titleBarOverlay 上三枚系统按钮的图标色（spec 3.2）；底色同 WINDOW_BACKGROUND。 */
export const TITLE_BAR_SYMBOL: Readonly<Record<Theme, string>> = {
  light: '#23211D',
  dark: '#EDE9E2',
}

/** titleBarOverlay 的高度，等于页头高 --db-topbar-height。 */
export const TITLE_BAR_HEIGHT = 52
