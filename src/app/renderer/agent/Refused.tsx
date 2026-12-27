// 撤不了的说明：后来手改过什么，［仍然撤回］［留着］。写进去的一段、对话里的按钮、收个尾的一件共用。
// 硬撤也没撤成的只写原因，没有第二次可点。

import type { ReactElement } from 'react'
import { describeError, useTalkT } from '../i18n.ts'
import { keepWritten, useAgent } from './client.ts'
import { useEnv } from './env.ts'
import { useGoneFocus } from './next-focus.ts'
import { LinkButton } from './Things.tsx'
import { refusedWord } from './words.ts'

/** of 是 refused 里的键；onForce 的 n 是当时要撤的那一条，null 是整段。 */
export function Refused({ of, onForce }: { of: string; onForce: (n: number | null) => void }): ReactElement | null {
  const env = useEnv(), t = useTalkT()
  const press = useGoneFocus()
  const refused = useAgent(s => s.refused[of])
  if (refused === undefined) return null
  const { rows, failed = [], n } = refused
  const left = failed.slice(0, 3).map(({ title, error }) => t('talk.undo.left', { title, why: describeError(env.locale, error) }))
  return (
    <div className="db-ag-refused" role="status">
      <span>{[...rows.length === 0 ? [] : [refusedWord(env, rows)], ...left].join(t('talk.sep.sentence'))}</span>
      {rows.length === 0 ? null : <LinkButton label={t('talk.rec.forceUndo')} onClick={(event) => { press(event); onForce(n) }} />}
      <LinkButton label={t('talk.rec.keep')} onClick={(event) => { press(event); keepWritten(of) }} />
    </div>
  )
}
