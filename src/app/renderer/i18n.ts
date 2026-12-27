// 界面取文案的 hook。两个窗口各自把当前语言放进 LocaleContext，组件经 useT 取 shared/i18n/ui.ts 里的文案。

import { createContext, useCallback, useContext } from 'react'
import type { ErrorInfo } from '../../shared/errors.ts'
import { errorMessage } from '../../shared/i18n/errors.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { tTalk, type TalkKey } from '../../shared/i18n/talk.ts'
import { tUi, type UiKey } from '../../shared/i18n/ui.ts'
import { TITLE_MAX_LENGTH } from '../../shared/limits.ts'

export type Vars = Readonly<Record<string, string | number>>
export type Translate = (key: UiKey, vars?: Vars) => string
export type TalkTranslate = (key: TalkKey, vars?: Vars) => string

export const LocaleContext = createContext<Locale>('zh')

export function useLocale(): Locale {
  return useContext(LocaleContext)
}

export function useT(): Translate {
  const locale = useLocale()
  return useCallback((key: UiKey, vars?: Vars) => tUi(locale, key, vars), [locale])
}

/** 「今天」页和对话的文案（shared/i18n/talk.ts）。 */
export function useTalkT(): TalkTranslate {
  const locale = useLocale()
  return useCallback((key: TalkKey, vars?: Vars) => tTalk(locale, key, vars), [locale])
}

/**
 * 错误的可读说明（N-02）：错误码的文案，后面附上系统错误信息（detail 只有系统错误信息，不带用户内容）。
 * 带 {name} 的文案（「可能与系统快捷键冲突：{name}」）用 detail 填进去，不再重复附在后面。
 */
export function describeError(locale: Locale, info: ErrorInfo): string {
  const detail = info.detail ?? ''
  // 界面里标题、名称这两个字段在空值和类型上已经拦过，主进程仍报 invalid-params 的只剩超过字数上限：
  // 直接说上限，不让用户对着「请求参数不正确（name）」猜。
  if (info.code === 'daybook/invalid-params' && /(^|\.)(title|name)$/.test(detail)) return tUi(locale, 'error.titleTooLong', { max: TITLE_MAX_LENGTH })
  const message = errorMessage(locale, info, { name: detail })
  // 找不到时带的是「block」「task」这种内部的类型名，给人看没有用
  if (info.code === 'daybook/not-found' && /^[a-zA-Z]+$/.test(detail)) return message
  if (detail === '' || message.includes(detail)) return message
  return tUi(locale, 'error.withDetail', { message, detail })
}
