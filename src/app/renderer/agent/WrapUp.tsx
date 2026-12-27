// 收个尾，画在上面一块；输入框一直在下面，「写一句」把那段时间带进框里，清单留着看。
// 列的是：过去了、任务还没完成的块，一小时以上的空白，今天到期没完成的。每行点一下就地变成结果，能撤。不调模型，dsh 没开也能用。

import type { MouseEvent, ReactElement } from 'react'
import { run } from '../api.ts'
import { timeRange } from '../format.ts'
import { useTalkT } from '../i18n.ts'
import { useMain, useToday } from '../main/hooks.ts'
import { Icon } from '../ui/icons.tsx'
import { focusComposer, openWrap, pointAt, useDay, wrapAct, wrapKey } from './client.ts'
import { useNextFocus } from './next-focus.ts'
import { Refused } from './Refused.tsx'
import { LinkButton } from './Things.tsx'
import type { WrapItem } from './types.ts'
import { rangePointed } from './words.ts'

export function WrapUp(): ReactElement | null {
  const t = useTalkT(), today = useToday()
  const day = useDay(today)
  const press = useNextFocus('.db-ag-wu-item:not([data-solved])', id => day?.wrap.done.some(one => one.itemId === id) === true)
  if (day === null) return null
  const { items, done } = day.wrap
  const left = items.filter(item => !done.some(one => one.itemId === item.id))
  return (
    <section className="db-ag-wu" aria-label={t('talk.wrap')}>
      <div className="db-ag-wu-head">
        <h3>{t('talk.wrap')}</h3>
        <button type="button" className="db-btn db-btn-icon db-btn-sm" aria-label={t('talk.wrap.fold')} title={t('talk.wrap.fold')} onClick={() => { openWrap(false) }}><Icon name="close" className="db-icon-12" /></button>
      </div>
      {items.length + done.length === 0 ? <p className="db-tk-empty">{t('talk.wrap.none')}</p> : null}
      <ul className="db-ag-wu-list">
        {left.map(item => <li key={item.id} data-row={item.id}><Open item={item} date={today} onAct={press} /></li>)}
        {done.map(item => <li key={item.itemId} className="db-ag-wu-item" data-solved=""><div className="db-ag-wu-line"><span className="db-ag-fact-text">{t(`talk.wrap.did.${item.action}`, { title: item.title })}</span><LinkButton label={t('talk.undo')} onClick={(event) => { press(event, item.itemId); run(wrapAct(today, item.itemId, 'undo')) }} /></div><Refused of={wrapKey(today, item.itemId)} onForce={() => { run(wrapAct(today, item.itemId, 'undo', true)) }} /></li>)}
      </ul>
    </section>
  )
}

interface OpenProps { item: WrapItem; date: string; onAct: (event: MouseEvent<HTMLElement>, id: string) => void }
function Open({ item, date, onAct }: OpenProps): ReactElement {
  const t = useTalkT(), tz = useMain(s => s.tz)
  const { startAt, endAt } = item
  const act = (id: WrapItem['actions'][number]): void => {
    if (id !== 'write') { run(wrapAct(date, item.id, id)); return }
    if (startAt !== undefined && endAt !== undefined) pointAt(rangePointed(startAt, endAt))
    setTimeout(focusComposer, 0)
  }
  return (
    <div className="db-ag-wu-item">
      <div className="db-ag-wu-line"><span className="db-ag-fact-when">{startAt === undefined || endAt === undefined ? t('talk.wrap.dueToday') : timeRange(startAt, endAt, tz)}</span><span className={item.kind === 'gap' ? 'db-ag-dim' : ''}>{item.title === '' ? t('talk.wrap.gap') : item.title}</span></div>
      <div className="db-ag-wu-acts">{item.actions.map(action => <button key={action} type="button" className="db-ag-option" onClick={(event) => { if (action !== 'write') onAct(event, item.id); act(action) }}>{t(`talk.wrap.${action}`)}</button>)}</div>
    </div>
  )
}
