// 界面取文案的 hook。两个窗口各自把当前语言放进 LocaleContext，组件经 useT 取 shared/i18n/ui.ts 里的文案。

import { createContext, useCallback, useContext } from 'react'
import type { ErrorInfo } from '../../shared/errors.ts'
import { errorMessage } from '../../shared/i18n/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { tUi, type UiKey } from '../../shared/i18n/ui.ts'

export type Vars = Readonly<Record<string, string | number>>
export type Translate = (key: UiKey, vars?: Vars) => string

export const LocaleContext = createContext<Locale>('zh')

export function useLocale(): Locale {
  return useContext(LocaleContext)
}

export function useT(): Translate {
  const locale = useLocale()
  return useCallback((key: UiKey, vars?: Vars) => tUi(locale, key, vars), [locale])
}

/**
 * 错误的可读说明（N-02）：错误码的文案，后面附上系统错误信息（detail 只有系统错误信息，不带用户内容）。
 * 带 {name} 的文案（「可能与系统快捷键冲突：{name}」）用 detail 填进去，不再重复附在后面。
 */
export function describeError(locale: Locale, info: ErrorInfo): string {
  const detail = info.detail ?? ''
  const message = errorMessage(locale, info, { name: detail })
  if (detail === '' || message.includes(detail)) return message
  return tUi(locale, 'error.withDetail', { message, detail })
}
