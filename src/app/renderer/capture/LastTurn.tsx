// 小窗空框上面的一行：「上一段：周五 审稿，2 条还没确认　看看」。点了才接着聊；没有没说完的就不出现（talk-spec 8）。

import type { ReactElement } from 'react'
import { resume, useAgent } from '../agent/client.ts'
import { useEnv } from '../agent/env.ts'
import { labelWord, pendingWord } from '../agent/words.ts'
import { run } from '../api.ts'
import { useTalkT } from '../i18n.ts'
import { useToday } from '../main/hooks.ts'

export function LastTurn(): ReactElement | null {
  const { locale, tz } = useEnv()
  const t = useTalkT()
  const today = useToday()
  const talk = useAgent(s => s.talks.findLast(one => pendingWord(locale, one) !== null) ?? null)
  if (talk === null) return null
  return (
    <div className="db-tk-last" role="status">
      <p className="db-truncate">{t('talk.capture.last', { label: labelWord(locale, talk, tz, today) })}</p>
      <span>{pendingWord(locale, talk)}</span>
      <button type="button" className="db-ag-link" data-main="" onClick={() => { run(resume(talk.id)) }}>{t('talk.capture.look')}</button>
    </div>
  )
}
