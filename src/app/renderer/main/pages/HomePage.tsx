// 「今天」：左边是这一天的记录、输入框、没定时间，右边是这天和后一天的格子。
// 有别的日子的新安排时，后一天那列换成涉及的日子；窄窗口里左页占满，日程收成页头的开关，有预览时自动出来一列。

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'
import { addDays, formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { pluralTalkKey } from '../../../../shared/i18n/talk.ts'
import { Composer } from '../../agent/Composer.tsx'
import { DayFeed, focusedMs } from '../../agent/DayFeed.tsx'
import { useEnv } from '../../agent/env.ts'
import { carryOver, drop, focusComposer, openDay, openWrap, park, placeOf, restick, resume, seekTalk, useAgent, useDay, useOpenHere, useOpenTalk, useParked, viewing } from '../../agent/client.ts'
import { DayGrid, type DayGridHandle } from '../../agent/grid/DayGrid.tsx'
import { lostFocus, useGoneFocus } from '../../agent/next-focus.ts'
import { SegmentAsk } from '../../agent/Segment.tsx'
import { useStick } from '../../agent/stick.ts'
import { WrapUp } from '../../agent/WrapUp.tsx'
import type { Day, Item, Talk } from '../../agent/types.ts'
import { between, capital, dateOf, daysWord, dayTag, dayWord, isLive, isNear, isPlaced, lastPreview, monthDay, nth, weekday } from '../../agent/words.ts'
import { run } from '../../api.ts'
import { formatDuration } from '../../format.ts'
import { useLocale, useTalkT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { HeadSeparator, PageHead } from '../../ui/PageHead.tsx'
import { homeOf, homeStore, showGrid } from '../home-state.ts'
import { useBack, useController, useMain, useMinute, useToday } from '../hooks.ts'
import { CalendarHeadActions, useNarrowWindow } from './CalendarHeadActions.tsx'
import { Loose } from './Loose.tsx'

/** 写入以后，加出来的几列再留这么久。 */
const LINGER_MS = 3000

export function HomePage({ date: given }: { date?: string | undefined }): ReactElement {
  const controller = useController()
  const t = useTalkT(), locale = useLocale()
  const back = useBack()
  const now = useToday()
  const narrow = useNarrowWindow()
  const wanted = useSyncExternalStore(homeStore.subscribe, () => homeStore.getState().grid)
  const wrapOpen = useAgent(s => s.wrapOpen)
  const grid = useRef<DayGridHandle>(null)
  // 快速新建开着时过了零点，等它关掉再换天。正在商量的那段一起跟过去：和换天在同一次绘制里，框里的字不会闪没
  const [busy, setBusy] = useState(false)
  const [today, setToday] = useState(now)
  useLayoutEffect(() => {
    if (busy || now === today) return
    carryOver(today, now)
    setToday(now)
  }, [busy, now, today])
  const date = given ?? today
  const wrap = wrapOpen && date === today
  const go = (to: LocalDate): void => { controller.navigate(homeOf(to, today), { keepBack: true }) }

  useEffect(() => {
    viewing(date === today ? null : date)
    if (date !== today) openWrap(false)
  }, [date, today])
  useEffect(() => () => { viewing(null); openWrap(false) }, [])

  const open = useOpenHere(date)
  const live = open !== null && isLive(open)
  // 窄窗口里日程是跟着预览出来的：写入后多留一会儿，看得见虚线变成实线
  const [lingering, setLingering] = useState(false)
  useEffect(() => {
    if (live) { setLingering(true); return undefined }
    const timer = setTimeout(() => { setLingering(false) }, LINGER_MS)
    return () => { clearTimeout(timer) }
  }, [live])
  const previewing = live || (narrow && lingering)
  const shown = useColumns(date, today, narrow, open)
  // 点预览里的日期：换过去，再滚到那天的虚线块
  const look = (day: LocalDate): void => { shown.look(day); grid.current?.reveal(day) }
  const word = dayWord(locale, date, today), full = monthDay(locale, date)
  // 标题写「今天」时后面是日期和星期；写「周五」时只补日期；标题就是日期时只补星期
  const sub = word === full ? weekday(locale, date) : isNear(locale, date, today) ? `${full} ${weekday(locale, date)}` : full
  const side = !narrow || wanted || previewing
  return (
    <section className="db-week db-home" aria-label={t('talk.home.label')}>
      <PageHead
        back={back}
        title={capital(word)}
        sub={sub}
        titleGroup="db-week-title"
        actions={(
          <CalendarHeadActions
            view="day"
            prevLabel={t('talk.home.prev')}
            nextLabel={t('talk.home.next')}
            onPrev={() => { go(addDays(date, -1)) }}
            onNext={() => { go(addDays(date, 1)) }}
            onToday={() => { go(today) }}
            onSwitch={(view) => {
              controller.navigate(view === 'month' ? { name: 'month', date } : view === 'three' ? (date === today ? { name: 'week', days: 3 } : { name: 'week', days: 3, date }) : { name: 'week', date }, { keepBack: true })
            }}
            onSchedule={() => {
              if (!side) showGrid(true)
              // 格子刚打开时还没挂上，等一拍
              setTimeout(() => { grid.current?.schedule() }, side ? 0 : 60)
            }}
            lead={narrow
              ? <><Button variant="quiet" icon="sidebar" label={t('talk.home.schedule')} aria-pressed={side} onClick={() => { showGrid(!wanted) }} /><HeadSeparator /></>
              : null}
          />
        )}
      />
      <div className="db-home-body" data-side={side ? '' : undefined} data-previewing={previewing ? '' : undefined}>
        <Page date={date} today={today} wrap={wrap} onDay={look} />
        {side
          ? (
            <DayGrid
              days={shown.days}
              handle={grid}
              onDay={go}
              onShowDay={go}
              onBusy={setBusy}
              lead={<Lead shown={shown} talk={live ? open : null} today={today} narrow={narrow} onLook={look} />}
            />
          )
          : null}
      </div>
    </section>
  )
}

interface Columns { days: string[]; added: string[]; look: (date: LocalDate) => void; fold: () => void }

/** 没画出来的日子最多列这么多，再多写共几天：这一行放不下会折行，不能占掉好几行格子。 */
const AWAY_MAX = 2
/** 列头上方的一行：加了哪几天来对照；还有几条在没画出来的日子里，点了换过去。都没有就不占地方。 */
interface LeadProps { shown: Columns; talk: Talk | null; today: LocalDate; narrow: boolean; onLook: (date: LocalDate) => void }
function Lead({ shown, talk, today, narrow, onLook }: LeadProps): ReactElement | null {
  const { locale, tz } = useEnv(), t = useTalkT()
  const away = new Map<string, number[]>()
  for (const item of talk === null ? [] : lastPreview(talk)?.items ?? []) {
    const day = isPlaced(item) ? dateOf(item, tz) : null
    if (day !== null && !shown.days.includes(day)) away.set(day, [...away.get(day) ?? [], item.n])
  }
  if (shown.added.length === 0 && away.size === 0) return null
  const others = [...away].toSorted(([a], [b]) => a.localeCompare(b))
  return (
    <div className="db-tk-lead">
      {narrow || shown.added.length === 0 ? null : <span>{t('talk.home.added', { days: between(locale, daysWord(locale, shown.added, today)) })}</span>}
      {others.slice(0, AWAY_MAX).map(([day, items]) => <button key={day} type="button" className="db-ag-link" title={t('talk.home.seeDay', { day: between(locale, dayTag(locale, day, today)) })} onClick={() => { onLook(day) }}>{t('talk.home.awayOn', { items: capital(nth(locale, items)), day: between(locale, dayTag(locale, day, today)) })}</button>)}
      {others.length > AWAY_MAX ? <span>{t('talk.home.awayMore', { count: others.length })}</span> : null}
      {shown.added.length === 0 || (narrow && away.has(today)) ? null : <button type="button" className="db-ag-link" onClick={shown.fold}>{t(narrow ? 'talk.home.backToDay' : 'talk.home.fold')}</button>}
    </div>
  )
}

/**
 * 右边画哪几天。平时这天和后一天（窄窗口一天）；新的一版预览里有新增或挪动的块落在别的日子，就把后一天换成那几天，最多三天。
 * 只在新预览到达时换；这一段里你自己收起、换过，就不再自动换。talk 是正在这一页里商量的那段。
 * 今天的页里今天始终在最左；别的日子的页从早到晚排。
 */
function useColumns(date: LocalDate, today: LocalDate, narrow: boolean, talk: Talk | null): Columns {
  const tz = useMain(s => s.tz)
  const [more, setMore] = useState<string[] | null>(null)
  const mine = useRef(false)
  const version = talk === null || !talk.live || talk.busy !== null ? null : `${talk.id}:${talk.previews.length}`
  const seen = useRef<string | null>(null)
  const talkId = talk?.id ?? null
  useEffect(() => { mine.current = false }, [talkId])
  // 翻去别的日子再回来，这一版涉及的几天还要在
  useEffect(() => { setMore(null); seen.current = null }, [date, narrow])
  useEffect(() => {
    if (version === null || talk === null || seen.current === version || mine.current) return
    seen.current = version
    const daysOf = (item: Item): LocalDate[] => {
      const day = dateOf(item, tz)
      // 挪走的，原来那天也留着对照
      const from = !narrow && item.kind === 'move' && item.was?.startAt != null ? localDateOf(item.was.startAt, tz) : null
      return [day, from].filter(one => one !== null)
    }
    const asked = [...new Set((lastPreview(talk)?.items ?? []).filter(isPlaced).flatMap(daysOf))].toSorted()
    if (narrow) setMore(asked.length === 0 || asked.includes(date) ? null : asked.slice(0, 1))
    else {
      const other = asked.filter(day => day !== date)
      setMore(other.some(day => day !== addDays(date, 1)) ? other.slice(0, 3) : null)
    }
  }, [version, date, narrow])
  // 定了或放下了：停一会儿再回到今天、明天；手正放在日历上、开着浮层就等着
  useEffect(() => {
    if (talkId !== null || more === null) return undefined
    const timer = setInterval(() => {
      if (document.querySelector('.db-week-grid:hover, .db-popover, [aria-modal="true"], .db-block-ghost') === null) setMore(null)
    }, LINGER_MS)
    return () => { clearInterval(timer) }
  }, [talkId, more])
  return useMemo(() => {
    const base = narrow ? [date] : [date, addDays(date, 1)]
    const line = (other: readonly string[]): string[] => (date === today ? [date, ...other.toSorted()] : [date, ...other].toSorted())
    const days = more === null ? base : narrow ? more : line(more)
    return {
      days,
      added: days.filter(day => !base.includes(day)),
      look: (to: LocalDate) => {
        if (days.includes(to)) return
        mine.current = true
        setMore(narrow ? (to === date ? null : [to]) : [...(more ?? base.slice(1)).slice(0, 2), to].toSorted())
      },
      fold: () => { mine.current = true; setMore(null) },
    }
  }, [date, today, narrow, more])
}

/**
 * 左页，固定的三块：上面是记录和正在商量的那段，中间是输入框，下面是没定时间。上面、下面各自滚。
 * 输入框的下沿离页底是固定的比例（样式里的 --db-home-below），会变高的东西都往上长，所以说话、改、写入时它一个像素都不动。
 */
// 换日子、过零点时整页不重新挂载：输入框得是同一个，不然光标没了，接着打的字没处去，正在组的字也断了。
interface PageProps { date: LocalDate; today: LocalDate; wrap: boolean; onDay: (date: LocalDate) => void }
function Page({ date, today, wrap, onDay }: PageProps): ReactElement {
  const day = useDay(date)
  const ready = useAgent(s => s.ready) && day !== null
  const open = useOpenHere(date)
  const top = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const away = useStick(top, column, !wrap, ready, date)
  const openId = useAgent(s => s.openId)
  const press = useGoneFocus()
  // 焦点原来在记录、没定时间里，翻走以后那一处没了：回到输入框
  const first = useRef(date)
  useEffect(() => {
    if (first.current === date) return
    first.current = date
    if (lostFocus()) focusComposer()
  }, [date])
  const isToday = date === today
  const t = useTalkT(), locale = useLocale()
  const focused = day === null ? 0 : focusedMs(day)
  const stale = day === null ? [] : day.stale.filter(one => one.talkId !== openId)
  return (
    <div className="db-home-page" data-other={isToday ? undefined : ''}>
      <div ref={top} className="db-home-top" data-tk-scroll="" data-more={away ? '' : undefined}>
        <div ref={column} className="db-home-column">
          {wrap
            ? <WrapUp />
            : (
              <>
                {stale.map(one => <Stale key={one.talkId} one={one} today={today} onPress={press} />)}
                {focused < 30_000 ? null : <p className="db-home-sum">{t('talk.day.focused', { duration: formatDuration(locale, focused) })}</p>}
                <DayFeed date={date} onDay={onDay} />
              </>
            )}
        </div>
      </div>
      <div className="db-home-box" data-talking={open === null ? undefined : ''}>
        <Arrived away={away && !wrap} />
        <div className="db-home-box-in">
          {open === null ? <Unsaid date={date} today={today} /> : <SegmentAsk talk={open} />}
          <div className="db-home-row">
            <Clock on={isToday} />
            <Composer talkId={open?.id ?? null} variant="page" />
          </div>
        </div>
      </div>
      {isToday
        ? (
          <div className="db-home-below">
            {/* 正商量着点它：那一段先放着，上面换成收尾的清单 */}
            {ready && day.wrap.ready && day.wrap.items.length > 0
              ? <button type="button" className="db-home-wrap" aria-expanded={wrap} onClick={() => { park(); openWrap(!wrap) }}>{t('talk.home.wrap', { count: day.wrap.items.length })}</button>
              : null}
            {ready ? <Loose /> : null}
          </div>
        )
        : null}
    </div>
  )
}

/** 输入框左边的时刻。别的日子的页空着，位置留着。 */
function Clock({ on }: { on: boolean }): ReactElement {
  const tz = useMain(s => s.tz)
  const clock = useMinute()
  return <time>{on ? formatLocalTime(clock, tz) : ''}</time>
}

/** 前一天没确认的：合成一行，永远不自动写入。 */
interface StaleProps { one: Day['stale'][number]; today: LocalDate; onPress: ReturnType<typeof useGoneFocus> }
function Stale({ one, today, onPress }: StaleProps): ReactElement {
  const t = useTalkT(), locale = useLocale()
  return (
    <div className="db-tk-stale">
      <span>{t('talk.home.stale', { day: dayWord(locale, one.date, today) })}<span className="db-tk-dim">{one.title}</span></span>
      <button type="button" className="db-ag-link" onClick={() => { run(resume(one.talkId)) }}>{t('talk.home.look')}</button>
      <button type="button" className="db-ag-link" onClick={(event) => { onPress(event); run(drop(one.talkId)) }}>{t('talk.home.discard')}</button>
    </div>
  )
}

/** 往上翻着看的时候来了新预览：输入框上沿说一声，点了滚下去。 */
function Arrived({ away }: { away: boolean }): ReactElement | null {
  const t = useTalkT()
  const version = useAgent((s) => {
    const talk = s.talks.find(one => one.id === s.openId)
    return talk === undefined || !talk.live || talk.busy !== null ? 0 : talk.previews.length
  })
  const known = useRef(version)
  if (!away) known.current = version
  if (!away || version <= known.current) return null
  return <div className="db-tk-arrived"><button type="button" onClick={restick}>{t('talk.home.arrived')}</button></div>
}

/** 没在这页商量时，输入框上面：还有几段没确认、哪一段还没说完。 */
function Unsaid({ date, today }: { date: LocalDate; today: LocalDate }): ReactElement | null {
  const { locale, tz } = useEnv(), t = useTalkT()
  const parked = useParked()
  const open = useOpenTalk(), place = useAgent(s => (open === null ? date : placeOf(s, open)))
  // 刚写完：先让「已写入 2 条　撤回」落在眼前，别的没确认的等你下一次开口再提
  const fresh = useAgent(s => s.talks.some(talk => talk.fresh && talk.state === 'written'))
  const first = parked[0]
  const jump = (): void => { if (first !== undefined) seekTalk(first.id, first.date) }
  const some = parked.length > 0 && !fresh
  if (!some && open === null) return null
  return (
    <div className="db-home-unsaid">
      {some ? <button type="button" className="db-tk-parked" onClick={jump}><span className="db-ag-ask-dot" aria-hidden="true" />{t(pluralTalkKey(locale, 'talk.home.parked', parked.length), { count: parked.length })}</button> : null}
      {open !== null ? <button type="button" className="db-tk-parked" onClick={() => { openDay(place) }}>{t(place === open.date ? 'talk.home.openStill' : 'talk.home.openStillIn', { page: dayWord(locale, place, today), day: dayWord(locale, open.date, today), time: formatLocalTime(open.startedAt, tz) })}</button> : null}
    </div>
  )
}
