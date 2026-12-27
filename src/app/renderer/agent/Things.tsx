// 小东西：文字按钮、点了会跳过去的名字、来处那一行。

import type { MouseEvent, ReactElement, ReactNode } from 'react'
import { formatLocalTime } from '../../../shared/time.ts'
import { run } from '../api.ts'
import { useTalkT } from '../i18n.ts'
import { useController, useToday } from '../main/hooks.ts'
import { showTalk, useOrigin } from './client.ts'
import { openTarget, type Target } from './jump.ts'
import type { Origin } from './types.ts'
import { useEnv } from './env.ts'
import { dayWord } from './words.ts'

export function LinkButton({ label, main = false, title, tabbable = true, onClick }: {
  label: string
  main?: boolean
  title?: string
  tabbable?: boolean
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}): ReactElement {
  return (
    <button
      type="button"
      className="db-ag-link"
      data-main={main ? '' : undefined}
      title={title}
      tabIndex={tabbable ? undefined : -1}
      onClick={(event) => { event.stopPropagation(); onClick(event) }}
    >
      {label}
    </button>
  )
}

export function ThingLink({ target, children }: { target: Target | null; children: ReactNode }): ReactElement {
  const controller = useController()
  if (target === null) return <span className="db-ag-name">{children}</span>
  return <button type="button" className="db-ag-name" onClick={(event) => { event.stopPropagation(); run(openTarget(controller, target)) }}>{children}</button>
}

/** 「周三 15:20 商量的　看这段」。没有来处时不画。onOpen：开着的详情先让开。 */
export function OriginLine({ origin, onOpen, tabbable = true }: {
  origin: Origin | null
  onOpen?: () => void
  tabbable?: boolean
}): ReactElement | null {
  const { locale, tz } = useEnv(), t = useTalkT()
  const today = useToday()
  if (origin === null) return null
  return (
    <div className="db-ag-origin" title={origin.text}>
      {t('talk.origin', { day: dayWord(locale, origin.date, today), time: formatLocalTime(origin.at, tz) })}
      <LinkButton label={t('talk.origin.show')} tabbable={tabbable} onClick={() => { onOpen?.(); showTalk(origin.talkId, origin.date) }} />
    </div>
  )
}
/** 想法下面的来处。 */
export function EntryOrigin({ id, onOpen, tabbable = true }: { id: string; onOpen?: () => void; tabbable?: boolean }): ReactElement | null {
  return <OriginLine origin={useOrigin(id)} tabbable={tabbable} {...(onOpen === undefined ? {} : { onOpen })} />
}
