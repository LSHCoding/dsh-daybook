// 那天的页：一天里商量过的（折起的记录）、手动做的、别的日子补记到这天的，按时刻排在一起；正在商量的那一段画在最后，紧挨输入框，
// 早先的一段接着商量时也移到最后，折起后回到原来的位置。不带左右内边距，不管滚动，输入框在外面（HomePage.tsx）。

import { useMemo, type ReactElement } from 'react'
import { formatLocalTime } from '../../../shared/time.ts'
import { colorClass, timeRange } from '../format.ts'
import { useTalkT } from '../i18n.ts'
import { useToday } from '../main/hooks.ts'
import { useEnv } from './env.ts'
import { showTalk, useAgent, useDay, useGuest, useOpenHere, useTalks } from './client.ts'
import { dayBefore, Mark, Record, ResultRow, Tick } from './Record.tsx'
import { SegmentBody } from './Segment.tsx'
import { ThingLink } from './Things.tsx'
import type { Day, Manual, Talk } from './types.ts'
import { dateHead, laterWord, targetWord } from './words.ts'

export interface DayFeedProps {
  date: string
  /** 点预览里的日期：日历换过去看。 */
  onDay?: (date: string) => void
}

type Row = { key: string; at: number } & ({ kind: 'talk'; talk: Talk } | { kind: 'manual'; item: Manual } | { kind: 'late'; late: Day['late'][number] })

export function DayFeed({ date, onDay }: DayFeedProps): ReactElement {
  const t = useTalkT(), today = useToday()
  const day = useDay(date)
  const talks = useTalks(date)
  const open = useOpenHere(date)
  // 在这一页里说的，就在这一页展开、写入；它自己那天的页里照样有记录
  const guest = useGuest(date)
  const ready = useAgent(s => s.ready)
  const rows = useMemo(() => {
    const list: Row[] = talks.map(talk => ({ kind: 'talk', key: talk.id, at: talk.startedAt, talk }))
    for (const item of day?.manual ?? []) list.push({ kind: 'manual', key: item.id, at: item.at, item })
    if (guest !== null) list.push({ kind: 'talk', key: guest.id, at: guest.startedAt, talk: guest })
    for (const late of day?.late ?? []) if (late.talkId !== guest?.id) list.push({ kind: 'late', key: `late:${late.talkId}:${late.at}`, at: late.at, late })
    return list.filter(row => row.key !== open?.id).sort((a, b) => a.at - b.at)
  }, [talks, day, guest, open?.id])
  const read = day !== null && ready
  // 这天的记录还没读到时只画正在商量的那段：过零点换天，它不能闪没了再出来，正在改的格子也还在
  return (
    <div className="db-tk-feed" data-date={read ? date : undefined} aria-busy={read ? undefined : true}>
      {read && rows.length === 0 && open === null ? <p className="db-tk-empty">{t(day.isToday ? 'talk.day.empty' : date > today ? 'talk.day.emptyFuture' : 'talk.day.emptyPast')}</p> : null}
      {read
        ? rows.map(row => (row.kind === 'talk'
          ? <Record key={row.key} talk={row.talk} page={date} />
          : row.kind === 'manual' ? <ManualRow key={row.key} item={row.item} page={date} /> : <LateRow key={row.key} late={row.late} date={date} />))
        : null}
      {open === null ? null : <SegmentBody key={open.id} talk={open} onDay={onDay} />}
    </div>
  )
}

/** 手动排的、手动勾完成的：一行，和商量出来的结果同一种写法，排到别的日子的前面也写日子。 */
function ManualRow({ item, page }: { item: Manual; page: string }): ReactElement {
  const env = useEnv(), t = useTalkT()
  const { locale, tz } = env
  const later = laterWord(env, item), removed = item.later.some(one => one.what === 'removed')
  const [before = '', after = ''] = t('talk.rec.noteIn', { target: '\n' }).split('\n')
  const when = item.startAt === undefined
    ? item.kind === 'task' ? t('talk.day.didTask') : item.kind === 'done' ? t('talk.day.didDone') : ''
    : dayBefore(env, item.startAt, page) + (item.endAt === undefined ? t('talk.day.since', { time: formatLocalTime(item.startAt, tz) }) : timeRange(item.startAt, item.endAt, tz))
  return (
    <div className="db-tk-rec" data-manual="">
      <time>{formatLocalTime(item.at, tz)}</time>
      <div className="db-tk-rec-main">
        {item.kind === 'note'
          ? <><p className="db-tk-own">{item.title}</p><div className="db-tk-tail"><span className="db-tk-dim">{before}<ThingLink target={{ kind: 'entry', id: item.objectId }}>{targetWord(locale, item.target)}</ThingLink>{after}</span></div></>
          : (
            <ul className="db-tk-rows">
              <li className={`db-tk-row ${colorClass(item.project?.color ?? null)}`} data-about={item.objectId}>
                <span className="db-tk-span">{when}</span>
                <Mark kind={item.kind} color={item.project?.color ?? null} />
                <span className="db-tk-row-main">
                  <ThingLink target={removed ? null : { kind: item.objectKind, id: item.objectId, label: item.title, startAt: item.startAt }}>{item.title}{item.done && item.kind !== 'done' ? <Tick /> : null}</ThingLink>
                  {later === null ? null : <span className="db-tk-dim">{later}</span>}
                  {item.kind === 'focus' ? <span className="db-tk-dim">{t(item.endAt === undefined ? 'talk.day.focusing' : 'talk.day.focus')}</span> : null}
                </span>
              </li>
            </ul>
          )}
      </div>
    </div>
  )
}

/** 别的日子补记的：行尾「12-23 补记」，点它跳到原来那段。 */
function LateRow({ late, date }: { late: Day['late'][number]; date: string }): ReactElement {
  const { locale, tz } = useEnv(), t = useTalkT()
  return (
    <div className="db-tk-rec" data-manual="">
      <time>{formatLocalTime(late.at, tz)}</time>
      <div className="db-tk-rec-main db-tk-late">
        <ul className="db-tk-rows">{late.results.map(row => <ResultRow key={row.n} row={row} page={date} />)}</ul>
        <button type="button" className="db-tk-more" title={t('talk.day.lateTip', { day: dateHead(locale, late.saidOn) })} onClick={() => { showTalk(late.talkId, late.saidOn) }}>{t(late.saidOn > date ? 'talk.day.lateAdded' : 'talk.day.latePlanned', { date: late.saidOn.slice(5) })}</button>
      </div>
    </div>
  )
}

/** 摘要：这天专注了多少毫秒；页头写「专注 4 小时 5 分」。 */
export const focusedMs = (day: Day): number => day.manual.filter(item => item.kind === 'focus').reduce((sum, { startAt, endAt }) => sum + (startAt === undefined || endAt === undefined ? 0 : endAt - startAt), 0)
