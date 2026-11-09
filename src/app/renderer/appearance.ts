// 明暗、平台和语言写到页面上（需求 S-03，design-spec 12）。dsh-theme.css 按 body[data-ds-dark-theme] 切换深色、
// 按 html[data-platform=darwin] 取 macOS 的菜单底色，和 dsh 页面用的是同一套选择器。
// applyAppearance、isComposingKey 改编自 dsh-promptx 的 src/app/renderer/appearance.ts（同一维护者，MIT）。

import { mapLocaleTag, type Locale } from '../../shared/i18n/index.ts'
import type { AppStatus, Prefs } from '../../shared/types.ts'

export type Theme = 'light' | 'dark'

export interface Appearance {
  theme: Theme
  platform: string
  locale: Locale
}

export function applyAppearance(doc: Document, appearance: Appearance): void {
  doc.documentElement.setAttribute('data-platform', appearance.platform)
  doc.documentElement.lang = appearance.locale === 'zh' ? 'zh-CN' : 'en'
  doc.body.toggleAttribute('data-ds-dark-theme', appearance.theme === 'dark')
}

/** 外观和页面上已有的一致时不改 DOM：两个窗口的状态每次变化（包括每次按键）都会调用它。 */
export function syncAppearance(doc: Document, appearance: Appearance): void {
  const root = doc.documentElement
  const lang = appearance.locale === 'zh' ? 'zh-CN' : 'en'
  const dark = doc.body.hasAttribute('data-ds-dark-theme')
  if (root.getAttribute('data-platform') === appearance.platform && root.lang === lang && dark === (appearance.theme === 'dark')) return
  applyAppearance(doc, appearance)
}

/**
 * 这次按键属于输入法组字：组字中的 Enter 用来选词、Esc 用来取消组字，界面的快捷键都不处理（A-02、N-08）。
 * Chromium 在组字开始的那一下只给 keyCode 229，isComposing 还是 false，所以两个条件都要看。
 * 参数写成结构类型：直接读 DOM 的 keyCode 会被 lint 判为用了已废弃的属性。
 */
export function isComposingKey(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229
}

/** 系统是否深色。jsdom 和极少数环境没有 matchMedia，这时按浅色。 */
export function systemPrefersDark(): boolean {
  try {
    const media: unknown = Reflect.get(window, 'matchMedia')
    return typeof media === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

/** 系统语言：主进程的状态还没到时用它（认不出时用英文）。 */
export function systemLocale(): Locale {
  try {
    return mapLocaleTag(navigator.language) ?? 'en'
  } catch {
    return 'en'
  }
}

/**
 * 界面实际使用的语言和明暗（design-spec 12）。固定的偏好立即生效；跟随 dsh、跟随系统时以主进程解析好的
 * status.appearance 为准（它知道 Host 推来的值、上次同步的值和系统设置）；状态还没到时退到上次同步的 dsh 外观或系统。
 */
export function resolveAppearance(
  prefs: Prefs | null,
  status: AppStatus | null,
  system: { dark: boolean; locale: Locale },
): { locale: Locale; theme: Theme } {
  const localePref = prefs?.locale ?? 'dsh'
  const themePref = prefs?.theme ?? 'dsh'
  const lastDsh = prefs?.lastDshAppearance ?? null
  let locale: Locale
  if (localePref === 'zh' || localePref === 'en') locale = localePref
  else locale = status?.appearance.locale ?? (localePref === 'dsh' ? lastDsh?.locale : null) ?? system.locale
  let theme: Theme
  if (themePref === 'light' || themePref === 'dark') theme = themePref
  else {
    const systemTheme: Theme = system.dark ? 'dark' : 'light'
    // 上次同步的 dsh 明暗可能是「跟随系统」，那就照样跟随系统。
    const lastTheme = themePref === 'dsh' ? lastDsh?.theme : undefined
    const dshFallback = lastTheme === 'light' || lastTheme === 'dark' ? lastTheme : systemTheme
    theme = status?.appearance.theme ?? (themePref === 'dsh' ? dshFallback : systemTheme)
  }
  return { locale, theme }
}
