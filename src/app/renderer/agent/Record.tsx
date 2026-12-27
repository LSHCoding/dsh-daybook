// 折起的一段：结果在前（正文色），原话压成一行（次要色）；想法和问题反过来，它们自己就是内容。
// 没确认的也在这里处理：条目、［写入 2 条］［不要了］。点别处展开：没确认的接着商量，定了的看过程。

import { Fragment, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { pluralTalkKey, tTalk } from '../../../shared/i18n/talk.ts'
import { formatLocalTime, localDateOf } from '../../../shared/time.ts'
import type { LocalDate } from '../../../shared/types.ts'
import { run } from '../api.ts'
import { colorClass, timeRange } from '../format.ts'
import { useTalkT } from '../i18n.ts'
import { useMain, useNow, useToday } from '../main/hooks.ts'
import { Button } from '../ui/Button.tsx'
import { Glyph } from '../ui/Glyph.tsx'
import { Icon } from '../ui/icons.tsx'
import { useEnv, useKeys } from './env.ts'
import { drop, resume, toggleShown, undo, useAgent, useDraft, useUndoKey, write } from './client.ts'
import { useGoneFocus } from './next-focus.ts'
import { Refused } from './Refused.tsx'
import { History, Problem } from './Segment.tsx'
import { LinkButton, ThingLink } from './Things.tsx'
import type { Item, Manual, Result, Talk } from './types.ts'
import { actWord, askedWord, buttonWord, dayTag, dueLine, dueShown, dueWord, howWord, differWord, isArchive, isLive, isReady, kindWord, laterWord, lastPreview, messageWord, nth, stepWord, spanChanged, targetWord, wroteWord, type Env } from './words.ts'

/** 别的日子的、没有时段的，最多先列这么多。 */
const REST = 3
/** 一次说了这么多条，原话和上面的结果就是一回事，只留「原话 ›」。 */
const LONG = 5

/** page 是画在哪天的页里：时段前面写不写日子按它算。 */
export function Record({ talk, page = talk.date }: { talk: Talk; page?: string }): ReactElement {
  const env = useEnv(), t = useTalkT()
  const { tz } = env
  const shown = useAgent(s => s.shown[talk.id] === true)
  const fresh = useAgent(s => s.flash[talk.id] ?? 0)
  const live = isLive(talk) && !talk.expired
  const press = useGoneFocus()
  const toggle = (): void => { if (live || talk.busy !== null || (talk.question !== null && talk.state === 'talking')) run(resume(talk.id)); else toggleShown(talk.id) }
  return (
    <article key={fresh} className="db-tk-rec" data-talk={talk.id} data-flash={fresh === 0 ? undefined : ''} data-fresh={talk.fresh ? '' : undefined} data-live={live ? '' : undefined}>
      <time>{formatLocalTime(talk.startedAt, tz)}{live || (talk.question !== null && talk.state === 'talking') ? <span className="db-ag-ask-dot" title={t('talk.rec.unconfirmed')} /> : null}</time>
      <div className="db-tk-rec-main" onClick={(event) => { if (event.target instanceof Element && event.target.closest('button, a, .db-tk-history') === null && getSelection()?.isCollapsed !== false) toggle() }}>
        <Body talk={talk} page={page} live={live} shown={shown} onToggle={toggle} onPress={press} />
        <Refused of={talk.id} onForce={(n) => { run(undo(talk.id, n ?? undefined, true)) }} />
        {shown ? <History talk={talk} /> : null}
      </div>
    </article>
  )
}

/** 最初那句，和带来新条目的那几句；只做修改的收进「聊了 5 句」。 */
const wordsOf = (talk: Talk): string => talk.messages.filter((message, index) => message.role === 'user' && (index === 0 || message.addedItems === true)).map(message => message.text.replace(/\s*\n+\s*/g, ' ')).join('；')

/** 按完就没了的按钮按下时调（useGoneFocus）；next 是键盘接着该去哪。 */
type OnPress = (event: MouseEvent<HTMLElement>, next?: string) => void
interface BodyProps { talk: Talk; page: LocalDate; live: boolean; shown: boolean; onToggle: () => void; onPress: OnPress }
function Body({ talk, page, live, shown, onToggle, onPress }: BodyProps): ReactElement {
  const { locale } = useEnv(), t = useTalkT()
  const preview = lastPreview(talk)
  if (live && preview !== null) return <Pending talk={talk} page={page} items={preview.items} onToggle={onToggle} onPress={onPress} />
  if (talk.state === 'talking' && !talk.expired) return <Asking talk={talk} shown={shown} onToggle={onToggle} />
  const real = talk.results.filter(row => !row.undone)
  const onlyNotes = real.length > 0 && real.every(row => row.kind === 'note')
  // 想法自己就是内容：正文在前，记在哪在后
  if (onlyNotes) {
    const bodies = real.flatMap(row => (row.body === undefined ? [] : [row]))
    const [before = '', after = ''] = t('talk.rec.noteIn', { target: '\n' }).split('\n')
    return (
      <>
        {talk.kind === 'note' || bodies.length === 0 ? <p className="db-tk-own">{talk.messages[0]?.text}</p> : bodies.map(row => <p key={row.n} className="db-tk-own">{row.body}</p>)}
        <Tail talk={talk} shown={shown} onToggle={onToggle}>
          <span>{before}{real.map((row, index) => <Fragment key={row.n}>{index === 0 ? '' : t('talk.sep.list')}<ThingLink target={targetOf(row)}>{targetWord(locale, row.target)}</ThingLink></Fragment>)}{after}</span>
        </Tail>
      </>
    )
  }
  const state = real.length > 0 ? null : talk.expired ? t('talk.rec.expired') : talk.state === 'dropped' ? t('talk.rec.dropped') : talk.results.length > 0 || talk.state === 'undone' ? t('talk.rec.undone') : null
  return (
    <>
      <Results talk={talk} page={page} rows={real} shown={shown} onPress={onPress} />
      <Tail talk={talk} shown={shown} onToggle={onToggle}>
        {state === null ? null : <span className="db-tk-state">{state}</span>}
        <button type="button" className="db-tk-words" title={shown ? t('talk.rec.fold') : t('talk.rec.showHow')} aria-expanded={shown} onClick={onToggle}>{real.length >= LONG ? t('talk.rec.words') : wordsOf(talk)}</button>
      </Tail>
    </>
  )
}

/** 原话那一行的行尾：刚写入时是「已写入 2 条　撤回 ⌘Z」，之后是「聊了 5 句」。 */
interface TailProps { talk: Talk; shown: boolean; onToggle: () => void; children: ReactNode }
function Tail({ talk, shown, onToggle, children }: TailProps): ReactElement {
  const { locale } = useEnv(), t = useTalkT(), keys = useKeys()
  const count = talk.results.filter(row => !row.undone).length
  const byKey = useUndoKey(talk)
  return (
    <div className="db-tk-tail">
      {children}
      {talk.notWritten.length === 0 || talk.state !== 'written' ? null : <button type="button" className="db-tk-more" title={t('talk.act.again')} onClick={() => { run(resume(talk.id, talk.notWritten)) }}>{t('talk.rec.notWritten', { items: nth(locale, talk.notWritten) })}</button>}
      {talk.fresh && talk.state === 'written' && count > 0
        ? <span className="db-tk-wrote">{wroteWord(locale, talk)}<button type="button" className="db-ag-link" onClick={() => { run(undo(talk.id)) }}>{t('talk.undo')}{byKey ? <kbd>{keys.undo}</kbd> : null}</button></span>
        : talk.messages.length > 1 || shown ? <button type="button" className="db-tk-more" onClick={onToggle}>{shown ? t('talk.rec.fold') : t(pluralTalkKey(locale, 'talk.seg.said', talk.messages.length), { count: talk.messages.length })}</button> : null}
    </div>
  )
}

interface ResultsProps { talk: Talk; page: string; rows: readonly Result[]; shown: boolean; onPress: OnPress }
function Results({ talk, page, rows, shown, onPress }: ResultsProps): ReactElement | null {
  const t = useTalkT()
  const [all, setAll] = useState(false)
  const tz = useMain(s => s.tz)
  // 属于这一天、有时段的全部列出，别的最多三行
  const sorted = rows.toSorted((a, b) => (a.startAt ?? Infinity) - (b.startAt ?? Infinity) || a.n - b.n)
  const here = sorted.filter(row => row.startAt !== undefined && localDateOf(row.startAt, tz) === page)
  const rest = sorted.filter(row => !here.includes(row))
  const some = all || rest.length <= REST + 1 ? rest : rest.slice(0, REST)
  if (rows.length === 0) return null
  // 结果里没有「这一条就是归档」，照写入时的那一版
  const archived = new Set(lastPreview(talk)?.items.filter(isArchive).map(item => item.n))
  return (
    <ul className="db-tk-rows">
      {[...here, ...some].map(row => (
        <ResultRow
          key={row.n}
          row={row}
          page={page}
          archived={archived.has(row.n)}
          fresh={talk.fresh}
          onUndo={shown ? (event) => { onPress(event, `[data-talk="${talk.id}"] .db-tk-row .db-ag-link`); run(undo(talk.id, row.n)) } : undefined}
        />
      ))}
      {some.length < rest.length ? <li className="db-tk-row"><span /><span /><button type="button" className="db-ag-fold" onClick={() => { setAll(true) }}>{t('talk.rec.more', { count: rest.length - some.length })}</button></li> : null}
    </ul>
  )
}

const targetOf = (row: Result): Parameters<typeof ThingLink>[0]['target'] =>
  (row.objectId === null || row.objectKind === 'rule' || row.later.some(one => one.what === 'removed') ? null : { kind: row.objectKind, id: row.objectId, label: row.title, startAt: row.startAt })

export interface ResultRowProps {
  row: Result
  page: LocalDate
  /** 这一条写入的就是归档。 */
  archived?: boolean
  /** 刚写入，你还没再开口。 */
  fresh?: boolean
  onUndo?: ((event: MouseEvent<HTMLElement>) => void) | undefined
}

/** 一条结果：时段、小图形、标题，后来的变化接在后面。 */
export function ResultRow({ row, page, archived = false, fresh = false, onUndo }: ResultRowProps): ReactElement {
  const env = useEnv(), t = useTalkT()
  const { tz } = env
  const later = laterWord(env, archived ? { ...row, later: row.later.filter(one => one.what !== 'archived') } : row)
  // 改动标记留到你下一次开口
  const was = fresh ? row.editedFrom : undefined
  const oldTitle = was?.title !== undefined && was.title !== row.title ? was.title : null
  const oldSpan = spanChanged(was) && row.startAt !== undefined
    ? timeRange(was?.startAt ?? row.startAt, was?.endAt ?? row.endAt ?? row.startAt, tz)
    : null
  return (
    <li className={`db-tk-row ${colorClass(row.project?.color ?? null)}`} data-about={row.objectId ?? undefined}>
      <span className="db-tk-span">{whenOf(env, row, page)}</span>
      <Mark kind={row.kind} color={row.project?.color ?? null} />
      <span className="db-tk-row-main">
        {oldTitle === null ? null : <s>{oldTitle}</s>}
        <ThingLink target={targetOf(row)}>{row.title}{row.done ? <Tick /> : null}</ThingLink>
        {archived ? <span className="db-tk-dim">{t('talk.rec.archived')}</span> : null}
        {later === null ? null : <span className="db-tk-dim">{later}</span>}
        {oldSpan === null ? oldTitle === null ? null : <span className="db-tk-dim">{t('talk.rec.edited')}</span> : <span className="db-tk-dim">{t('talk.rec.before')} <s>{oldSpan}</s></span>}
        {onUndo === undefined ? null : <LinkButton label={t('talk.undo')} onClick={onUndo} />}
      </span>
    </li>
  )
}
/** 时段前面的日子：和这一页是同一天时不写。 */
export function dayBefore({ locale, tz }: Env, startAt: number, page: LocalDate): string {
  const date = localDateOf(startAt, tz)
  return date === page ? '' : `${dayTag(locale, date, page)} `
}
/** 时段那一格：别的日子的前面写日子；没有时段的写截止，或者是什么。 */
function whenOf(env: Env, row: Result, page: LocalDate): string {
  const { locale, tz } = env
  if (row.startAt !== undefined) {
    const time = row.endAt === undefined ? formatLocalTime(row.startAt, tz) : timeRange(row.startAt, row.endAt, tz)
    return dayBefore(env, row.startAt, page) + time
  }
  if (row.kind === 'note' || row.kind === 'rule') return tTalk(locale, row.kind === 'note' ? 'talk.kind.note' : 'talk.rec.rule')
  if (row.due == null) return row.kind === 'task' ? tTalk(locale, 'talk.rec.todo') : ''
  return row.due.date === page ? tTalk(locale, 'talk.rec.dueToday') : tTalk(locale, 'talk.rec.dueOn', { day: dayTag(locale, row.due.date, page) })
}

/** 完成的对勾，放在标题里面、最后一个字后面：标题是个按钮，折成几行时是一整块，放在外面就会单独占一行。 */
export const Tick = (): ReactElement => <span className="db-tk-end-tick"><Icon name="check" /></span>

/** 小图形：计划块、专注、日常，和日历上的样子一样；虚线的是还没确认。 */
export function Mark({ kind, color, dashed = false }: { kind: Item['kind'] | Manual['kind']; color: number | null; dashed?: boolean }): ReactElement {
  const pc = colorClass(color)
  return (
    <span className="db-tk-mark" aria-hidden="true">
      {dashed
        ? <i className={`db-tk-mark-open ${kind === 'routine' && color === null ? 'db-ag-ghost-routine' : pc}`} />
        : kind === 'focus' ? <Glyph kind="actual" pc={pc} standalone={color === null} /> : kind === 'note' ? <Glyph kind="note" /> : kind === 'rule' ? null : kind === 'task' || kind === 'edit_task' || kind === 'status' || kind === 'done' ? <span className={`db-dot ${pc}`} /> : <Glyph kind="plan" pc={pc} routine={(kind === 'routine' || kind === 'edit_routine') && color === null} />}
    </span>
  )
}

/** 下一段没确认的，停在它的原话上：停在［写入］上的话，按住回车会一路写下去。 */
const NEXT = '.db-tk-rec[data-live] .db-tk-words'
/** 放着没确认的：条目照样列出，不展开也能定。它还在回话时写它在做什么。 */
interface PendingProps { talk: Talk; page: LocalDate; items: readonly Item[]; onToggle: () => void; onPress: OnPress }
function Pending({ talk, page, items, onToggle, onPress }: PendingProps): ReactElement {
  const env = useEnv(), t = useTalkT(), today = useToday()
  const { locale, tz, now } = env
  const draft = useDraft(talk.id).trim() !== ''
  const preview = lastPreview(talk)
  const busy = talk.busy !== null
  const time = (at: number, end: number | undefined): string => (
    dayBefore(env, at, page) + (end === undefined ? t('talk.rec.openEnd', { start: formatLocalTime(at, tz) }) : timeRange(at, end, tz))
  )
  // 不展开就能写入，所以动作写在最前面：「归档」「标为完成」「挪到 19:00–20:00」
  const when = (item: Item): string => actWord(locale, item) ?? (item.startAt === undefined
    ? kindWord(locale, item)
    : item.kind === 'move' ? t('talk.rec.moveTo', { when: time(item.startAt, item.endAt) }) : time(item.startAt, item.endAt))
  const more = (item: Item): string => {
    const { was } = item, due = dueShown(item, items)
    if (item.kind === 'move' && was?.startAt != null) return [t('talk.was', { when: time(was.startAt, was.endAt ?? undefined) }), due === null ? '' : dueLine(env, item, due)].filter(Boolean).join(t('talk.sep.clause'))
    if (item.kind === 'status') return [item.status === 'done' ? '' : howWord(locale, item), item.startAt === undefined ? '' : time(item.startAt, item.endAt)].filter(Boolean).join('　')
    if (item.kind === 'edit_task' || item.kind === 'edit_routine') {
      return [
        was?.title === undefined ? '' : t('talk.rec.oldTitle', { title: was.title }),
        was?.due === undefined ? '' : `${item.due == null ? t('talk.rec.noDue') : dueWord(locale, item.due, today)}${was.due === null ? '' : t('talk.due.was', { due: dueWord(locale, was.due, today) })}`,
        was?.project === undefined ? '' : t('talk.rec.toProject', { project: item.project?.name ?? t('talk.noProject') }),
      ].filter(Boolean).join('　')
    }
    return due === null ? '' : dueLine(env, item, due)
  }
  // 写之前重查出和刚才不一样：不写，在这一条后面说出来，看过了再点才写
  const differs = (item: Item): string => (preview?.differs ?? []).filter(row => row.n === item.n).map(row => differWord(locale, row, tz)).join(t('talk.sep.sentence'))
  return (
    <>
      <ul className="db-tk-rows">
        {items.map(item => (
          <li key={item.n} className="db-tk-row" data-about={item.blockId ?? item.taskId}>
            <span className="db-tk-span">{when(item)}</span><Mark kind={item.kind} color={item.project?.color ?? null} dashed />
            <span className="db-tk-row-main" data-line=""><span className="db-truncate">{item.kind === 'note' ? item.body ?? item.title : item.title}</span>{more(item) === '' ? null : <span className="db-tk-dim">{more(item)}</span>}</span>
            {differs(item) === '' ? null : <span className="db-tk-tell" data-bad="">{t('talk.differ', { reason: differs(item) })}</span>}
          </li>
        ))}
      </ul>
      {talk.problem !== null ? <Problem talk={talk} folded /> : null}
      <div className="db-tk-tail">
        <button type="button" className="db-tk-words" title={t('talk.rec.goOn')} onClick={onToggle}>{items.length >= LONG ? t('talk.rec.goOnMore') : wordsOf(talk)}</button>
        {draft ? <span className="db-tk-dim">{t('talk.rec.draft')}</span> : null}
        {busy
          ? <span className="db-tk-dim">{stepWord(locale, talk.busy?.step ?? 'thinking')}</span>
          : (
            <span className="db-tk-rec-acts">
              {preview === null ? null : <Button size="sm" label={buttonWord(env, talk, preview)} onClick={isReady(preview, now) ? (event) => { onPress(event, NEXT); run(write(talk.id)) } : onToggle} />}
              <LinkButton label={t('talk.rec.discard')} onClick={(event) => { onPress(event, NEXT); run(drop(talk.id)) }} />
            </span>
          )}
      </div>
    </>
  )
}

/** 只问不写的：问题正文色，回答一行；来回两次以上只留最初那句。还没回完的写它在做什么。 */
function Asking({ talk, shown, onToggle }: { talk: Talk; shown: boolean; onToggle: () => void }): ReactElement {
  const env = useEnv(), t = useTalkT()
  const { locale } = env
  useNow(talk.busy === null ? null : 1000)
  const said = talk.messages.findLast(message => message.role === 'agent' && messageWord(locale, message) !== '')
  const answer = said === undefined ? '' : messageWord(locale, said)
  const rounds = talk.messages.filter(message => message.role === 'user').length
  const draft = useDraft(talk.id).trim() !== ''
  const text = talk.busy !== null ? stepWord(locale, talk.busy.step) : talk.question !== null ? askedWord(env, talk, talk.question).text : rounds >= 2 ? '' : answer.split('\n')[0] ?? ''
  return (
    <>
      <p className="db-tk-own">{talk.messages[0]?.text}</p>
      {talk.problem !== null ? <Problem talk={talk} folded /> : null}
      <div className="db-tk-tail">
        {text === '' ? null : <button type="button" className="db-tk-words" aria-expanded={shown} onClick={onToggle}>{text}</button>}
        {draft ? <span className="db-tk-dim">{t('talk.rec.draft')}</span> : null}
        {rounds >= 2 || shown ? <button type="button" className="db-tk-more" onClick={onToggle}>{shown ? t('talk.rec.fold') : `${t('talk.seg.said', { count: talk.messages.length })} ›`}</button> : text === '' ? null : <button type="button" className="db-tk-more" aria-label={t('talk.rec.showAll')} onClick={onToggle}>›</button>}
      </div>
    </>
  )
}
