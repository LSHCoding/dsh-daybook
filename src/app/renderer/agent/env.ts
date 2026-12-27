// 拼句子要的语言、时区、现在（words.ts 的 Env）。

import { useMemo } from 'react'
import { useLocale } from '../i18n.ts'
import { useController, useMain } from '../main/hooks.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, MAIN_SHORTCUTS, TALK_SHORTCUTS } from '../shortcuts.ts'
import type { Env } from './words.ts'

/** now 是这一次画的时候，不自己走：要跟着时间变的地方另用 useNow。 */
export function useEnv(): Env {
  const locale = useLocale(), tz = useMain(s => s.tz)
  return { locale, tz, now: useController().now() }
}

export interface TalkKeys { send: string; note: string; undo: string; pick: string; esc: string }
/** 按钮旁的键标，按平台写。 */
export function useKeys(): TalkKeys {
  const { platform } = useController().api
  return useMemo(() => ({
    send: formatShortcut(TALK_SHORTCUTS.send, platform),
    note: formatShortcut(TALK_SHORTCUTS.note, platform),
    undo: formatShortcut(MAIN_SHORTCUTS.undo, platform),
    pick: formatShortcut(CAPTURE_SHORTCUTS.picker, platform),
    esc: formatShortcut('Escape', platform),
  }), [platform])
}
