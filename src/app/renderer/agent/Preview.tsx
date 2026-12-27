// 预览清单。每条固定两行：编号、时段、标题；项目 · 写入方式。时段、标题、项目点了就地改，× 去掉，都立刻生效。
// 只有 live 的能改；「当时的预览」只读。清单和日历两边指着哪条，另一边描边（store 的 hot）。

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { formatDuration } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import type { TalkDue } from '../../../shared/talk.ts'
import { formatLocalTime, localDateOf } from '../../../shared/time.ts'
import { run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass, timeRange } from '../format.ts'
import { describeError, useLocale, useTalkT } from '../i18n.ts'
import { useMain, useQuery, useToday } from '../main/hooks.ts'
import { Icon } from '../ui/icons.tsx'
import { Popover } from '../ui/Popover.tsx'
import { edit, endEdit, focusComposer, remove, restore, setHot, startEdit, useAgent } from './client.ts'
import { useEnv } from './env.ts'
import type { Item, ItemPatch, ItemValues, Preview as Data, Talk } from './types.ts'
import {
  actWord, capital, dateHead, dateOf, dayTag, differWord, dueLine, dueShown, dueWord, gapOf, groupItems, headingWord, howWord, isPlaced,
  isWaiting, itemAloud, kindWord, nth, oldHow, parseSpan, pileWord, ruleAbout, sameDue, spanChanged, summaryWord,
  targetWord, warnedItems, warnWord, weekday,
} from './words.ts'

export interface PreviewProps {
  talkId: string
  preview: Data
  /** 还没确认、能改。 */
  live?: boolean
  /** 话发出去了，等新的一版：变淡，照样能动手改。 */
  stale?: boolean
  /** 地方矮（窗口不够高的浮窗）：每条一行，跨几天时日期写在时段前面，不另起组头。 */
  tight?: boolean
  /** 点组头的日期：日历换过去看那天。 */
  onDay?: ((date: string) => void) | undefined
}

export function Preview({ talkId, preview, live = false, stale = false, tight = false, onDay }: PreviewProps): ReactElement {
  const t = useTalkT(), env = useEnv()
  const { locale, tz } = env
  const today = useToday()
  const groups = groupItems(preview.items, tz)
  const dated = groups.filter(group => group.date !== null)
  const many = dated.length > 1
  // 说了以后又手改过它提到的那行，那句就收起：主进程已经去掉了（preview.ts 的 shownRemarks）
  const notes = preview.remarks
  // 撞上别的安排、晚于截止：写在那一条下面；多过三条就收成一行，不把清单撑长
  const [warned, setWarned] = useState(false)
  const pile = warnedItems(preview).length > 3
  const list = useRef<HTMLOListElement>(null)
  const asked = useAgent(s => (live ? askedAt(s.talks.find(talk => talk.id === talkId)) : null))
  const changed = useAgent(s => (live ? firstChanged(preview, s.talks.find(talk => talk.id === talkId)?.previews.at(-2)) : null))
  const { above, below, page } = useEdges(list, live, `${preview.version}:${preview.items.length}:${warned}`, gapOf(preview)?.n ?? asked ?? changed)
  const first = dated[0]?.date ?? null
  // 跨几天时每天自己有组头，条数按钮上有，这里只留改了什么
  const head = many ? '' : headingWord(locale, preview, tz), summary = summaryWord(locale, preview)
  return (
    <div className="db-tk-preview" data-live={live ? '' : undefined} data-stale={stale ? '' : undefined} data-tight={tight ? '' : undefined} data-days={many ? '' : undefined} onMouseDown={keepFocus}>
      {many && summary === ''
        ? null
        : (
          <div className="db-tk-head">
            {head === '' ? null : <span data-other={first !== null && first !== today ? '' : undefined}>{head}</span>}
            {summary === '' ? null : <span className="db-tk-sum">{summary}</span>}
          </div>
        )}
      <div className="db-tk-list-box">
        <ol ref={list} className="db-tk-list" aria-label={t('talk.preview')} data-more={below.count > 0 ? '' : undefined} data-up={above.count > 0 ? '' : undefined}>
          {groups.map(group => (
            <li key={group.date ?? 'none'} className="db-tk-group">
              {many && !tight && group.date !== null
                ? <button type="button" className="db-tk-day" data-other={group.date === today ? undefined : ''} title={t('talk.preview.seeDay')} disabled={onDay === undefined} onClick={() => { onDay?.(group.date ?? today) }}>{dateHead(locale, group.date)}{onDay === undefined ? null : <i aria-hidden="true"> ›</i>}</button>
                : null}
              <ol>
                {group.items.map(item => (
                  <Row
                    key={item.n}
                    talkId={talkId}
                    item={item}
                    items={preview.items}
                    live={live}
                    tight={tight}
                    day={tight && many ? <DayName date={group.date} onDay={onDay} /> : null}
                    warn={pile && !warned ? null : warnWord(env, preview, item.n)}
                    differs={(preview.differs ?? []).filter(row => row.n === item.n).map(row => differWord(locale, row, tz)).join(t('talk.sep.sentence'))}
                  />
                ))}
              </ol>
            </li>
          ))}
          {preview.removed.map(row => (
            <li key={`x${row.n}`} className="db-tk-removed">
              <span className="db-tk-n">{row.n}</span><span className="db-truncate">{t('talk.preview.removed', { title: row.title })}</span>
              {live ? <button type="button" className="db-ag-link" onClick={() => { run(restore(talkId, row.n)) }}>{t('talk.preview.restore')}</button> : null}
            </li>
          ))}
        </ol>
        {above.count > 0 ? <button type="button" className="db-tk-above" tabIndex={-1} style={{ height: above.height }} onClick={() => { page(-1) }}>{t('talk.preview.above', { count: above.count })}</button> : null}
        {below.count > 0 ? <button type="button" className="db-tk-below" tabIndex={-1} style={{ height: below.height }} onClick={() => { page(1) }}>{t('talk.preview.below', { count: below.count })}</button> : null}
      </div>
      {notes.length === 0 && !pile
        ? null
        : (
          <div className="db-tk-notes">
            {pile ? <p><button type="button" aria-expanded={warned} onClick={() => { setWarned(!warned) }}>{pileWord(locale, preview)} {warned ? t('talk.preview.fold') : '›'}</button></p> : null}
            {notesOf(preview, notes, items => capital(t('talk.preview.noteOn', { items: nth(locale, items), text: '' }))).map(text => <p key={text}>{text}</p>)}
          </div>
        )}
    </div>
  )
}

/** 它正在问的是哪一条：清单滚到那里。 */
function askedAt(talk: Talk | undefined): number | null {
  const question = talk?.question ?? null
  if (question === null || !('items' in question)) return null
  const [first = null] = question.items as readonly number[]
  return first
}

/** 它的说明写上是第几条；几条说的一样就合成一句。它自己写了「第几条」的原样。 */
function notesOf(preview: Data, notes: Data['remarks'], lead: (items: number[]) => string): string[] {
  const by = new Map<string, number[]>()
  for (const note of notes) by.set(note.text, [...by.get(note.text) ?? [], ...note.items])
  return [...by].map(([text, items]) => (preview.items.length < 2 || items.length === 0 || /^(?:第|items? \d)/i.test(text) ? text : `${lead([...new Set(items)].toSorted((a, b) => a - b))}${text}`))
}
/** 上下沿那一条「还有几条」的高度。 */
const EDGE = 22
interface Edge { count: number; height: number }
interface Edges { above: Edge; below: Edge; page: (way: 1 | -1) => void }
const NONE: Edge = { count: 0, height: EDGE }
/**
 * 清单放不下时，按整条露：
 * - 上下沿各写还有几条，中间露的都是完整的一条；清单收到正好放下这几条，不留半截字，也不留空。
 * - aim 是眼下该看的那一条：还缺东西的、它正在问的，或者这一版刚改的，要整条露出来。
 * - 你自己滚过、点过清单，就不再替你摆，直到换了 aim 或来了新的一版；滚到半条时上下沿把那半条盖住。
 */
function useEdges(list: { current: HTMLElement | null }, on: boolean, key: string, aim: number | null): Edges {
  const [edges, setEdges] = useState({ above: NONE, below: NONE })
  const start = useRef(0)
  const page = useRef<Edges['page']>(() => {})
  useLayoutEffect(() => {
    const box = list.current
    if (!on || box === null) return undefined
    let follow = true, cap = 0
    /** 每一条在清单里的上下沿；一天的第一条连着上面的日期头算。 */
    const measure = (): { n: number; top: number; bottom: number }[] => {
      const zero = box.getBoundingClientRect().top - box.scrollTop
      return [...box.querySelectorAll<HTMLElement>('.db-tk-item')].map((row) => {
        const at = row.getBoundingClientRect(), day = row.previousElementSibling === null ? row.closest('.db-tk-group')?.querySelector(':scope > .db-tk-day') : null
        return { n: Number(row.dataset.n), top: (day ?? row).getBoundingClientRect().top - zero, bottom: at.bottom - zero }
      })
    }
    type Rows = ReturnType<typeof measure>
    /** 从第 i 条露起，能整条露到第几条。 */
    const lastFrom = (rows: Rows, i: number): number => {
      const from = (rows[i]?.top ?? 0) - (i > 0 ? EDGE : 0)
      let last = i
      const bottomOf = (n: number): number => (n === rows.length - 1 ? box.scrollHeight : (rows[n]?.bottom ?? 0) + EDGE)
      while (last + 1 < rows.length && bottomOf(last + 1) - from <= cap) last++
      return last
    }
    /** 最少往下滚几条，才露得出第 to 条。 */
    const startFor = (rows: Rows, to: number): number => { let i = 0; while (i < to && lastFrom(rows, i) < to) i++; return i }
    const place = (rows: Rows, i: number): void => {
      start.current = i
      if (box.scrollHeight <= cap + 3) { box.style.maxHeight = ''; return }
      const last = lastFrom(rows, i)
      const from = i > 0 ? (rows[i]?.top ?? 0) - EDGE : 0
      const to = last === rows.length - 1 ? box.scrollHeight : (rows[last]?.bottom ?? 0) + EDGE
      box.style.maxHeight = `${Math.ceil(Math.min(cap, to - from))}px`
      box.scrollTop = from
    }
    const read = (): void => {
      const rows = measure(), high = box.clientHeight
      const up = box.scrollTop > 3 ? EDGE : 0, down = box.scrollHeight - box.scrollTop - high > 3 ? EDGE : 0
      const top = box.scrollTop + up, bottom = box.scrollTop + high - down
      // 比清单还高的一条（长的想法、改规则）露不全，不盖
      const cut = (row: Rows[number], left: number): boolean => row.bottom - row.top <= bottom - top || left <= 0
      const over = rows.filter(row => row.top < top - 2 && cut(row, row.bottom - top))
      const under = rows.filter(row => row.bottom > bottom + 2 && cut(row, bottom - row.top))
      const height = (px: number): number => Math.round(Math.max(EDGE, Math.min(px, high - EDGE)))
      const next = {
        above: up === 0 ? NONE : { count: over.length, height: height((over.at(-1)?.bottom ?? 0) - box.scrollTop) },
        below: down === 0 ? NONE : { count: under.length, height: height(box.scrollTop + high - (under[0]?.top ?? Infinity)) },
      }
      setEdges(old => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
    }
    /** 地方有多大：先放开自己收的高度再量。 */
    const room = (): number => { const { maxHeight } = box.style, { scrollTop } = box; box.style.maxHeight = ''; const high = box.clientHeight; box.style.maxHeight = maxHeight; box.scrollTop = scrollTop; return high }
    const settle = (): void => {
      const was = cap
      cap = room()
      const rows = measure(), at = rows.findIndex(row => row.n === aim)
      if (follow) place(rows, Math.min(rows.length - 1, at >= 0 ? startFor(rows, at) : start.current))
      else if (cap !== was) box.style.maxHeight = ''
      read()
    }
    page.current = (way) => {
      follow = false
      const rows = measure(), top = box.scrollTop + EDGE - 2, bottom = box.scrollTop + box.clientHeight - EDGE + 2
      const i = way === 1 ? rows.findIndex(row => row.bottom > bottom) : rows.findLastIndex(row => row.top < top)
      if (i >= 0) place(rows, way === 1 ? Math.min(i, startFor(rows, rows.length - 1)) : startFor(rows, i))
      read()
    }
    const mine = (): void => { follow = false }
    settle()
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(settle)
    sizes?.observe(box)
    for (const row of box.children) sizes?.observe(row)
    box.addEventListener('scroll', read, { passive: true })
    const own = ['wheel', 'touchmove', 'keydown', 'mousedown'] as const
    for (const name of own) box.addEventListener(name, mine, { passive: true })
    return () => { sizes?.disconnect(); box.removeEventListener('scroll', read); for (const name of own) box.removeEventListener(name, mine) }
  }, [on, key, aim])
  return {
    ...edges,
    page: (way) => {
      page.current(way)
    },
  }
}

/** 这一版改了、加了的第一条；头一版没有。 */
function firstChanged(preview: Data, before: Data | undefined): number | null {
  if (before === undefined) return null
  const old = new Set(before.items.map(item => item.n))
  return preview.items.find(item => !old.has(item.n) || Object.keys(item.changed ?? {}).length > 0)?.n ?? null
}

/** 压成一行时写在时段前面的日期；没有时段的空着，时段照样对齐。 */
function DayName({ date, onDay }: { date: string | null; onDay: ((date: string) => void) | undefined }): ReactElement {
  const today = useToday(), locale = useLocale(), t = useTalkT()
  if (date === null) return <span />
  return <button type="button" className="db-tk-day" tabIndex={-1} data-other={date === today ? undefined : ''} title={t('talk.preview.seeDay')} disabled={onDay === undefined} onClick={() => { onDay?.(date) }}>{dateHead(locale, date)}</button>
}

/** 点 ×、恢复、格子时光标留在输入框里，点完接着说；正在改的那一格先存下。 */
function keepFocus(event: MouseEvent): void {
  if (!(event.target instanceof Element) || event.target.closest('input, .db-popover') !== null) return
  event.preventDefault()
  const active = document.activeElement
  if (active instanceof HTMLElement && active.closest('[data-tk-edit]') !== null) active.blur()
}

interface RowProps {
  talkId: string
  item: Item
  items: readonly Item[]
  live: boolean
  tight: boolean
  /** 压成一行时写在时段前面的日期。 */
  day: ReactNode
  warn: string | null
  /** 和你刚才看到的不一样在哪；空串是一样。 */
  differs: string
}

function Row({ talkId, item, items, live, tight, day, warn, differs }: RowProps): ReactElement {
  const t = useTalkT(), env = useEnv()
  const { locale, tz, now } = env
  const row = useRef<HTMLLIElement>(null)
  const hot = useAgent(s => s.hot?.talkId === talkId && s.hot.n === item.n)
  const field = useAgent(s => (s.editing?.talkId === talkId && s.editing.n === item.n ? s.editing.field : null))
  const { n, changed, was } = item
  const canTitle = live && titleOpen(item)
  // 截止连着旧值写不进第二行，另占一行；改截止那一条没有写入方式，放得下
  const due = dueShown(item, items), ownLine = due !== null && ((was?.due !== undefined && item.kind !== 'edit_task') || item.kind === 'move')
  const how = howWord(locale, item), before = oldHow(locale, item)
  // 改规则：标题已经是文件名，第二行写这个文件管什么
  const about = item.kind === 'rule' ? ruleAbout(locale, item.file) : null
  const old = field !== 'when' && changed !== undefined && item.startAt !== undefined && spanChanged(changed) && oldSpan(item, changed, tz) !== span(item.startAt ?? 0, item.endAt, tz) ? oldSpan(item, changed, tz) : null
  // 日历上点了虚线块：清单滚到它
  useEffect(() => { if (hot && live) row.current?.scrollIntoView({ block: 'nearest' }) }, [hot])

  /** 这一条里能打开菜单的那个：换项目，或者想法记在哪。 */
  const picker = (): HTMLElement | null => row.current?.querySelector<HTMLElement>('button[aria-haspopup="menu"]') ?? null
  /** 不用鼠标去掉这一条：焦点先移到旁边那条，只剩这一条就回输入框。 */
  const dropByKey = (): void => {
    const rows = [...row.current?.closest('.db-tk-preview')?.querySelectorAll<HTMLElement>('.db-tk-item') ?? []]
    const at = rows.findIndex(one => one === row.current)
    if (rows.length === 1) focusComposer(); else (rows[at + 1] ?? rows[at - 1])?.focus()
    run(remove(talkId, n))
  }
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.target !== event.currentTarget) {
      // 停在换项目的按钮上：Esc 退回这一条。菜单、就地改的格子自己先接住 Esc
      if (event.key === 'Escape' && event.target === picker()) { event.preventDefault(); event.stopPropagation(); event.currentTarget.focus() }
      return
    }
    const rows = [...event.currentTarget.closest('.db-tk-preview')?.querySelectorAll<HTMLElement>('.db-tk-item') ?? []]
    const at = rows.indexOf(event.currentTarget)
    const done = (): void => { event.preventDefault(); event.stopPropagation() }
    if (event.key === 'ArrowUp') { done(); rows[Math.max(0, at - 1)]?.focus() }
    else if (event.key === 'ArrowDown') { done(); if (at === rows.length - 1) focusComposer(); else rows[at + 1]?.focus() }
    else if (event.key === 'Escape') { done(); focusComposer() }
    else if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) { done(); if (hasWhen(item)) startEdit(talkId, n, 'when'); else if (canTitle) startEdit(talkId, n, 'title'); else picker()?.click() }
    // 没有标题可改的让 Tab 照常走：换项目、「记在哪」的按钮，再是下一条
    else if (event.key === 'Tab' && !event.shiftKey && canTitle) { done(); startEdit(talkId, n, 'title') }
    else if (event.key === 'Backspace' || event.key === 'Delete') { done(); dropByKey() }
  }
  const back = (): void => { endEdit(); setTimeout(() => { row.current?.focus({ preventScroll: true }) }, 0) }
  const toPicker = (): void => { endEdit(); setTimeout(() => { (picker() ?? row.current)?.focus({ preventScroll: true }) }, 0) }

  return (
    <li
      ref={row}
      className={`db-tk-item ${colorClass(item.project?.color ?? null)}`}
      data-n={n}
      data-kind={item.kind}
      data-hot={hot ? '' : undefined}
      data-filling={live && field === 'when' && item.endAt === undefined ? '' : undefined}
      tabIndex={live ? 0 : undefined}
      aria-label={live ? `${itemAloud(locale, item, tz)}${t('talk.sep.sentence')}${how}` : undefined}
      onKeyDown={live ? onKeyDown : undefined}
      onFocus={live ? () => { setHot(talkId, n) } : undefined}
      onBlur={live ? () => { setHot(null) } : undefined}
      onMouseEnter={live ? () => { setHot(talkId, n) } : undefined}
      onMouseLeave={live ? () => { setHot(null) } : undefined}
    >
      <span className="db-tk-n" data-box={isPlaced(item) ? '' : undefined}>{n}</span>
      {day}
      <span className="db-tk-when">
        {live && field === 'when' && item.startAt !== undefined
          ? <WhenInput talkId={talkId} item={item} onDone={back} onNext={canTitle ? () => { startEdit(talkId, n, 'title') } : toPicker} />
          : <When item={item} live={live} onEdit={() => { startEdit(talkId, n, 'when') }} />}
        {old === null || tight ? null : <span className="db-tk-old"><OldWhen item={item} changed={changed ?? {}} /></span>}
      </span>
      <span className="db-tk-what">
        {item.kind === 'note'
          ? <Target talkId={talkId} item={item} live={live} />
          : live && field === 'title'
            ? <TitleInput talkId={talkId} item={item} onDone={back} onNext={toPicker} />
            : (
              <span className="db-tk-title">
                {(was?.title ?? changed?.title) ? <s>{was?.title ?? changed?.title}</s> : null}
                <Edit on={canTitle} title={t('talk.preview.editTitle')} onClick={() => { startEdit(talkId, n, 'title') }}>{item.title === '' ? <b className="db-tk-gap">{t('talk.preview.noTitle')}</b> : item.title}</Edit>
                {(item.byUser?.length ?? 0) > 0 ? <span className="db-tk-mine">{t('talk.preview.mine')}</span> : null}
              </span>
            )}
        {item.kind === 'note' || (item.kind === 'rule' && about === null && item.note === undefined) ? null : (
          <span className="db-tk-how" title={tight || before !== null ? [about ?? how, due === null ? '' : dueLine(env, item, due), item.note].filter(Boolean).join(' · ') : undefined}>
            {old === null || !tight ? null : <s className="db-tk-keep">{old}</s>}
            {was?.startAt === undefined ? null : <span className="db-tk-keep">{t('talk.was', { when: wasSpan(locale, item, was, tz) })}</span>}
            {item.kind === 'rule'
              ? null
              : <Project talkId={talkId} item={item} live={live && (item.kind === 'task_block' || item.kind === 'task' || item.kind === 'routine' || item.kind === 'focus')} />}
            {/* 没有时段的那几种，时段那一格已经写了做什么 */}
            {item.startAt === undefined && actWord(locale, item) === how ? null : item.kind === 'rule' ? about === null ? null : <span>{about}</span> : before === null ? <span className="db-tk-keep">{how}</span> : <NewHow item={item} old={before} now={how} />}
            {item.kind === 'edit_task' && item.estimateMinutes != null ? <span className="db-tk-keep">{t('talk.estimate', { duration: formatDuration(locale, item.estimateMinutes * 60_000) })}</span> : null}
            {ownLine ? null : <Due item={item} due={due} />}
            {item.note === undefined ? null : <span className="db-tk-more">{item.note}</span>}
          </span>
        )}
        {item.body !== undefined && item.kind === 'note' ? <span className="db-tk-text">{changed?.body === undefined ? null : <s>{changed.body}{'\n'}</s>}{item.body}</span> : null}
        {item.lines === undefined ? null : <Lines item={item} />}
        {isWaiting(item, now) ? <span className="db-tk-tell">{t('talk.preview.waitUntil', { time: formatLocalTime(item.waitUntil ?? 0, tz) })}</span> : null}
        {item.failed === undefined ? null : <span className="db-tk-tell" data-bad="">{t('talk.preview.failed', { reason: describeError(locale, item.failed) })}</span>}
        {ownLine ? <span className="db-tk-tell"><Due item={item} due={due} /></span> : null}
        {warn === null ? null : <span className="db-tk-tell" data-warn="">{warn}</span>}
        {differs === '' ? null : <span className="db-tk-tell" data-bad="">{t('talk.differ', { reason: differs })}</span>}
      </span>
      {live ? <button type="button" className="db-tk-x" tabIndex={-1} aria-label={t('talk.preview.removeItem', { n })} title={t('talk.preview.remove')} onClick={(event) => { if (event.detail === 0) dropByKey(); else run(remove(talkId, n)) }}><Icon name="close" className="db-icon-12" /></button> : null}
    </li>
  )
}

/** 标题能不能就地改：日历上、任务里已经有的，到它自己那里改。 */
const titleOpen = (item: Item): boolean => (item.kind === 'edit_task' && item.archived === undefined) || item.kind === 'edit_routine' || item.kind === 'task' || item.kind === 'routine' || ((item.kind === 'task_block' || item.kind === 'focus') && item.taskId === undefined)
const hasWhen = (item: Item): boolean => item.startAt !== undefined && item.kind !== 'status' && item.kind !== 'edit_task' && item.kind !== 'edit_routine'

/** 写入方式变了：新的正文色，旧的划掉。两边都只留括号前的几个字，一行放得下；只有括号里变了就写全。 */
function NewHow({ item, old, now }: { item: Item; old: string; now: string }): ReactElement {
  const t = useTalkT()
  const bare = (how: string): string => how.replace(/\s*[（(].*$/, '')
  const undone = item.changed?.done === true && item.done !== true
  return bare(old) === bare(now) ? <span className="db-tk-keep db-tk-new">{now}{undone ? t('talk.preview.notDone') : ''}</span> : <span className="db-tk-keep"><s>{bare(old)}</s> → <span className="db-tk-new">{bare(now)}</span></span>
}
const span = (startAt: number, endAt: number | undefined, tz: string): string => (endAt === undefined ? `${formatLocalTime(startAt, tz)}–` : timeRange(startAt, endAt, tz))
function oldSpan(item: Item, changed: ItemValues, tz: string): string {
  const startAt = changed.startAt ?? item.startAt ?? 0, endAt = 'endAt' in changed ? changed.endAt ?? undefined : item.endAt
  const date = localDateOf(startAt, tz)
  return `${date === dateOf(item, tz) ? '' : `${date.slice(5)} `}${span(startAt, endAt, tz)}`
}
/** 时段下面那一行小字：只写变了的。同一天的划掉旧时段；换了天写「原 周三」，钟点也变了再带上开始的时刻。 */
function OldWhen({ item, changed }: { item: Item; changed: ItemValues }): ReactElement {
  const { locale, tz } = useEnv(), t = useTalkT()
  const startAt = changed.startAt ?? item.startAt ?? 0, date = localDateOf(startAt, tz), now = dateOf(item, tz) ?? date
  if (date === now) return <s>{oldSpan(item, changed, tz)}</s>
  const clock = formatLocalTime(startAt, tz), sameWeek = dayTag(locale, date, now) === weekday(locale, date)
  // 这一格放不下「12-22 周二 15:00」：不在同一周的只写日期
  return <>{t('talk.was', { when: clock === formatLocalTime(item.startAt ?? 0, tz) ? dayTag(locale, date, now) : `${sameWeek ? weekday(locale, date) : date.slice(5)} ${clock}` })}</>
}
function wasSpan(locale: Locale, item: Item, was: ItemValues, tz: string): string {
  const startAt = was.startAt ?? 0, date = localDateOf(startAt, tz)
  return `${date === dateOf(item, tz) ? '' : `${dayTag(locale, date, dateOf(item, tz) ?? date)} `}${span(startAt, was.endAt ?? undefined, tz)}`
}

/** 截止。旧值照实写：这一版刚改的划掉；动的是任务原来的截止，写「（原 周五 18:00）」。 */
function Due({ item, due }: { item: Item; due: TalkDue | null }): ReactElement | null {
  const env = useEnv(), t = useTalkT(), today = useToday()
  const { changed, was } = item
  const bare = (value: TalkDue): string => dueWord(env.locale, value, today)
  // 「去掉截止」：写出原来是哪天
  if (due === null) return item.kind === 'edit_task' && was?.due != null ? <span className="db-tk-keep">{t('talk.due.old', { due: bare(was.due) })}</span> : null
  const old = changed?.due != null && !sameDue(changed.due, due) && item.dueFollows !== true ? changed.due : null
  return (
    <span className="db-tk-keep">
      {old === null ? dueLine(env, item, due) : <>{t('talk.due.label')} <s>{bare(old)}</s> → <span className="db-tk-new">{bare(due)}</span></>}
      {/* 跟着时段挪的不写旧值，时段的旧值已经在了 */}
      {was?.due === undefined || item.dueFollows === true ? null : was.due === null ? t('talk.due.wasNone') : t('talk.due.was', { due: bare(was.due) })}
    </span>
  )
}

function When({ item, live, onEdit }: { item: Item; live: boolean; onEdit: () => void }): ReactElement {
  const { locale, tz } = useEnv(), t = useTalkT()
  const act = item.startAt === undefined ? actWord(locale, item) : null
  if (act !== null) return <span>{act}</span>
  if (item.startAt === undefined) return <span className="db-tk-dim">{kindWord(locale, item)}</span>
  const can = live && hasWhen(item)
  if (item.endAt === undefined) return <span className="db-tk-span">{formatLocalTime(item.startAt, tz)}–{can ? <button type="button" className="db-tk-gap" onClick={onEdit}>{t('talk.preview.howLong')}</button> : <b className="db-tk-gap">{t('talk.preview.howLong')}</b>}</span>
  return <Edit on={can} title={t('talk.preview.editWhen')} className="db-tk-span" onClick={onEdit}>{timeRange(item.startAt, item.endAt, tz)}</Edit>
}

/** 能改的字：看上去是普通的字，指着时下面一条线。 */
function Edit({ on, title, className = '', onClick, children }: { on: boolean; title: string; className?: string; onClick: () => void; children: ReactNode }): ReactElement {
  return on
    ? <button type="button" className={`db-tk-edit ${className}`} title={title} tabIndex={-1} onClick={onClick}>{children}</button>
    : <span className={className}>{children}</span>
}

function WhenInput({ talkId, item, onDone, onNext }: { talkId: string; item: Item; onDone: () => void; onNext: () => void }): ReactElement {
  const tz = useMain(s => s.tz)
  const t = useTalkT()
  const startAt = item.startAt ?? 0
  const [bad, setBad] = useState(false)
  return (
    <CellInput
      initial={item.endAt === undefined ? '' : timeRange(startAt, item.endAt, tz)}
      label={item.endAt === undefined ? t('talk.preview.length') : t('talk.preview.when')}
      placeholder={item.endAt === undefined ? t('talk.preview.lengthHint', { time: formatLocalTime(startAt + 60 * 60_000, tz) }) : ''}
      prefix={item.endAt === undefined ? `${formatLocalTime(startAt, tz)}–` : ''}
      bad={bad}
      onSave={(text) => {
        const patch = parseSpan(text, { startAt, endAt: item.endAt }, tz)
        if (patch === null) { setBad(true); return false }
        run(edit(talkId, item.n, patch))
        return true
      }}
      onDone={onDone}
      onNext={onNext}
    />
  )
}
interface TitleInputProps { talkId: string; item: Item; onDone: () => void; onNext: () => void }
function TitleInput({ talkId, item, onDone, onNext }: TitleInputProps): ReactElement {
  const t = useTalkT()
  return <CellInput initial={item.title} label={t('talk.preview.title')} onSave={(text) => { if (text !== item.title) run(edit(talkId, item.n, { title: text })); return true }} onDone={onDone} onNext={onNext} />
}

/** 就地改一格：↩ 和离开时存，Tab 存下到下一格（时段 → 标题 → 换项目，没有项目可换就回到这一条），Esc 不改，清空等于没改。看不懂时留在格子里标红。 */
function CellInput({ initial, label, placeholder = '', prefix = '', bad = false, onSave, onDone, onNext }: { initial: string; label: string; placeholder?: string; prefix?: string; bad?: boolean; onSave: (text: string) => boolean; onDone: () => void; onNext: () => void }): ReactElement {
  const input = useRef<HTMLInputElement>(null)
  const over = useRef(false)
  useEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); input.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const save = (leave: boolean, then = onDone): void => {
    if (over.current) return
    const text = input.current?.value.trim() ?? ''
    if (text === '' || text === initial || onSave(text) || leave) { over.current = true; if (leave) endEdit(); else then() }
  }
  return (
    <span className="db-tk-cell" data-tk-edit="" data-bad={bad ? '' : undefined}>
      {prefix === '' ? null : <span>{prefix}</span>}
      <input
        ref={input}
        defaultValue={initial}
        aria-label={label}
        aria-invalid={bad}
        placeholder={placeholder}
        spellCheck={false}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) { event.preventDefault(); event.stopPropagation(); save(false) }
          if (event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); save(false, event.shiftKey ? onDone : onNext) }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); over.current = true; onDone() }
        }}
        onBlur={() => { save(true) }}
      />
    </span>
  )
}

function Project({ talkId, item, live }: { talkId: string; item: Item; live: boolean }): ReactElement {
  const t = useTalkT()
  const [open, setOpen] = useState(false)
  const old = item.changed?.project ?? (item.kind === 'edit_task' || item.kind === 'edit_routine' ? item.was?.project : undefined)
  const name = (
    <>
      {old === undefined ? null : <s>{old?.name ?? t('talk.noProject')}</s>}
      <span className="db-dot" aria-hidden="true" /><span className="db-truncate">{item.project?.name ?? t('talk.noProject')}</span>
    </>
  )
  if (!live) return <span className="db-tk-project">{name}</span>
  return (
    <Popover open={open} onClose={() => { setOpen(false) }} label={t('talk.preview.pickProject')} role="menu" className="db-tk-menu" trigger={<button type="button" className="db-tk-edit db-tk-project" title={t('talk.preview.projectTip', { name: item.project?.name ?? t('talk.noProject') })} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(!open) }}>{name}</button>}>
      <Projects current={item.project?.id ?? null} onPick={(projectId) => { setOpen(false); run(edit(talkId, item.n, { projectId })) }} />
    </Popover>
  )
}
/** 菜单里的键盘：打开时停在现在选着的那一项（没有就第一项），↑ ↓ 走，到头绕回来。ready 之前里面是空的：先给了别的项焦点，再按一次回车就选错了。 */
function Menu({ ready, children }: { ready: boolean; children: ReactNode }): ReactElement {
  const list = useRef<HTMLDivElement>(null)
  const items = (): HTMLElement[] => [...list.current?.querySelectorAll<HTMLElement>('button') ?? []]
  useEffect(() => { if (ready) (items().find(item => item.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus() }, [ready])
  return (
    <div
      ref={list}
      onKeyDown={(event) => {
        const way = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
        if (way === 0) return
        event.preventDefault()
        const all = items(), at = all.findIndex(item => item === document.activeElement)
        all.at((at + way) % all.length)?.focus()
      }}
    >
      {ready ? children : null}
    </div>
  )
}
function Projects({ current, onPick }: { current: string | null; onPick: (id: string | null) => void }): ReactElement {
  const t = useTalkT()
  const list = useQuery('projects.list', { includeArchived: false }, ['projects'])
  return (
    <Menu ready={list.data !== null || list.error !== null}>
      {(list.data ?? []).map(project => (
        <button key={project.id} type="button" role="menuitemradio" aria-checked={project.id === current} className={`db-menu-item ${colorClass(project.color)}`} onClick={() => { onPick(project.id) }}><span className="db-dot" aria-hidden="true" /><span className="db-truncate">{project.name}</span></button>
      ))}
      <button type="button" role="menuitemradio" aria-checked={current === null} className="db-menu-item db-pc-none" onClick={() => { onPick(null) }}><span className="db-dot" aria-hidden="true" /><span>{t('talk.noProject')}</span></button>
    </Menu>
  )
}

/** 想法记在哪：点着换。 */
function Target({ talkId, item, live }: { talkId: string; item: Item; live: boolean }): ReactElement {
  const t = useTalkT(), locale = useLocale()
  const [open, setOpen] = useState(false)
  const text = t('talk.how.note', { target: targetWord(locale, item.target) })
  if (!live) return <span className="db-tk-title"><span>{text}</span></span>
  return (
    <span className="db-tk-title">
      <Popover open={open} onClose={() => { setOpen(false) }} label={t('talk.preview.pickTarget')} role="menu" className="db-tk-menu" trigger={<button type="button" className="db-tk-edit" aria-haspopup="menu" aria-expanded={open} title={t('talk.preview.targetTip')} onClick={() => { setOpen(!open) }}>{text}</button>}>
        <Targets onPick={(target) => { setOpen(false); run(edit(talkId, item.n, { target })) }} />
      </Popover>
      {(item.byUser?.length ?? 0) > 0 ? <span className="db-tk-mine">{t('talk.preview.mine')}</span> : null}
    </span>
  )
}
function Targets({ onPick }: { onPick: (target: NonNullable<ItemPatch['target']>) => void }): ReactElement {
  const t = useTalkT()
  const projects = useQuery('projects.list', { includeArchived: false }, ['projects'])
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks'])
  return (
    <Menu ready>
      <button type="button" role="menuitem" className="db-menu-item" onClick={() => { onPick({ kind: 'inbox' }) }}><Icon name="inbox" /><span>{t('talk.inbox')}</span></button>
      <div className="db-tk-menu-head">{t('talk.preview.projects')}</div>
      {(projects.data ?? []).map(project => <button key={project.id} type="button" role="menuitem" className={`db-menu-item ${colorClass(project.color)}`} onClick={() => { onPick({ kind: 'project', id: project.id }) }}><span className="db-dot" aria-hidden="true" /><span className="db-truncate">{project.name}</span></button>)}
      <div className="db-tk-menu-head">{t('talk.preview.tasks')}</div>
      {(tasks.data ?? []).map(({ task, projectColor }) => <button key={task.id} type="button" role="menuitem" className={`db-menu-item ${colorClass(projectColor)}`} onClick={() => { onPick({ kind: 'task', id: task.id }) }}><span className="db-dot" aria-hidden="true" /><span className="db-truncate">{task.title}</span></button>)}
    </Menu>
  )
}

/** 规则只画加了、去掉了哪句，不带文件里的标记。 */
function Lines({ item }: { item: Item }): ReactElement {
  const lines = (item.lines ?? []).filter(line => line.text.trim() !== '' && line.type !== 'same' && !line.text.startsWith('#'))
  const plain = (text: string): string => text.replace(/^\s*[-*]\s+/, '').replace(/`/g, '')
  return <span className="db-tk-lines">{lines.map((line, index) => <span key={index} data-type={line.type}><i aria-hidden="true">{line.type === 'add' ? '+' : '−'}</i>{plain(line.text)}</span>)}</span>
}
