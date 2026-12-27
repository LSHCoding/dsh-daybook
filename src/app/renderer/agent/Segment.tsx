// 展开的一段，分成两截：
// - SegmentBody 是对话正文：来回的话、它在做什么、预览、给你点的删掉和开始专注。
// - SegmentAsk 是输入框上面紧挨着的：按钮（写入、先放着、算了）和它的问题。
// 「今天」里正文在上面一块自己滚，SegmentAsk 和输入框在固定的那一块（HomePage.tsx），所以按钮和问题一直看得见。
// Segment 把两截和输入框接在一起，给浮窗、小窗用：你的话只留一行，它刚回的话写全，点那一行看前面的来回；段尾吸底。
// History 是同一套东西的只读样子：点开折起的记录时看过程。

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { pluralTalkKey } from '../../../shared/i18n/talk.ts'
import { formatLocalTime, localDateOf } from '../../../shared/time.ts'
import { run } from '../api.ts'
import { useController, useMain, useNow, useToday } from '../main/hooks.ts'
import { labelOf } from '../ai.ts'
import { useLocale, useT, useTalkT } from '../i18n.ts'
import { Button } from '../ui/Button.tsx'
import { canWrite, choose, drop, IN_CAPTURE, leave, offer, offerKey, openDsh, resume, retry, retryWithDefault, stop, tryWrite, undo, undoOffer, unseen, useAgent, useDraft, useTalk } from './client.ts'
import { Composer } from './Composer.tsx'
import { useEnv, useKeys } from './env.ts'
import { useShortWindow } from './float-room.ts'
import { useGoneFocus, useNextFocus } from './next-focus.ts'
import { OffAction, useSettings } from './OffAction.tsx'
import { Preview } from './Preview.tsx'
import { Refused } from './Refused.tsx'
import type { Message, Preview as PreviewData, Talk } from './types.ts'
import { askedWord, buttonWord, gapOf, isReady, labelWord, lastPreview, livePreview, messageWord, nth, offerWord, pendingWord, problemWord, stepWord, type AskedOption } from './words.ts'

type OnDay = ((date: string) => void) | undefined

/** 浮窗、小窗里的一整段。外层要能自己滚动，带 data-tk-scroll。 */
export function Segment({ talkId, onDay }: { talkId: string; onDay?: OnDay }): ReactElement | null {
  const t = useTalkT()
  const talk = useTalk(talkId)
  const [whole, setWhole] = useState(false)
  // 小窗的高度跟着内容走，不用压
  const tight = useShortWindow() && !IN_CAPTURE
  if (talk === null) return null
  const messages = whole ? talk.messages : talk.messages.slice(talk.messages.findLastIndex(message => message.role === 'user') + 1)
  return (
    <section className="db-tk-seg" data-talk={talk.id} data-compact="" aria-label={t('talk.seg')}>
      <Told talk={talk} whole={whole} onToggle={() => { setWhole(!whole) }} />
      <Lines talk={talk} messages={messages} tight={tight} onDay={onDay} />
      <div className="db-tk-foot">
        <SegmentAsk talk={talk} />
        <Composer talkId={talk.id} variant="float" />
      </div>
    </section>
  )
}

/** 「今天」里的对话正文，左边一条细线，一直连到 SegmentAsk。 */
export function SegmentBody({ talk, onDay }: { talk: Talk; onDay?: OnDay }): ReactElement {
  const t = useTalkT(), locale = useLocale()
  const root = useRef<HTMLElement>(null)
  const cut = useCut(root, talk.messages)
  return (
    <section ref={root} className="db-tk-seg" data-talk={talk.id} aria-label={t('talk.seg')}>
      {cut.count > 0 ? <div className="db-tk-line"><span /><button type="button" className="db-ag-fold" onClick={cut.show}>{t(pluralTalkKey(locale, 'talk.seg.before', cut.count), { count: cut.count })}</button></div> : null}
      <Lines talk={talk} messages={talk.messages.slice(cut.count)} onDay={onDay} />
    </section>
  )
}

/** 隔了一分钟才再写时刻。 */
const timed = (messages: readonly Message[], index: number): boolean => {
  const at = messages[index]?.at ?? 0
  return index === 0 || at - (messages[index - 1]?.at ?? 0) >= 60_000
}

interface LinesProps { talk: Talk; messages: readonly Message[]; tight?: boolean; onDay: OnDay }
function Lines({ talk, messages, tight = false, onDay }: LinesProps): ReactElement {
  const { locale } = useEnv(), t = useTalkT()
  const preview = livePreview(talk)
  return (
    <>
      {messages.map((message, index) => <Line key={message.id} talk={talk} message={message} first={timed(messages, index)} />)}
      <Busy talk={talk} />
      <Problem talk={talk} />
      {preview === null || talk.results.length === 0 ? null : <div className="db-tk-line"><span /><p className="db-tk-busy">{t('talk.seg.left', { items: nth(locale, talk.results.map(row => row.n)) })}</p></div>}
      {preview === null ? null : <div className="db-tk-line"><span /><Preview talkId={talk.id} preview={preview} live stale={talk.busy !== null} tight={tight} onDay={onDay} /></div>}
      <Offers talk={talk} />
    </>
  )
}

/** 按钮和它的问题；都没有时什么都不画。 */
export function SegmentAsk({ talk }: { talk: Talk }): ReactElement | null {
  const preview = livePreview(talk)
  const asking = talk.question !== null && talk.busy === null
  if (preview === null && !asking) return null
  return (
    <div className="db-tk-ask">
      {preview === null ? null : <Actions talk={talk} preview={preview} />}
      {asking ? <Asked talk={talk} /> : null}
    </div>
  )
}

/** 浮窗、小窗的第一行：你最后说的那句，只留一行；说过几句的点开看全部。 */
function Told({ talk, whole, onToggle }: { talk: Talk; whole: boolean; onToggle: () => void }): ReactElement | null {
  const { locale, tz } = useEnv(), t = useTalkT(), today = useToday()
  const last = talk.messages.findLast(message => message.role === 'user')
  if (last === undefined) return null
  return (
    <button type="button" className="db-tk-told" aria-expanded={whole} title={whole ? t('talk.rec.fold') : t('talk.seg.showSaid')} onMouseDown={(event) => { event.preventDefault() }} onClick={onToggle}>
      {whole ? <span className="db-tk-dim">{labelWord(locale, talk, tz, today)}</span> : <span className="db-truncate">{last.text.replace(/\s*\n+\s*/g, ' ')}</span>}
      <small>{whole ? t('talk.rec.fold') : talk.messages.length > 2 ? `${t('talk.seg.said', { count: talk.messages.length })} ›` : '›'}</small>
    </button>
  )
}

/** 长谈：你又说了一句、前面的话已经从上面一块滚出去了，才收成一行；点开以后不再自动收。 */
function useCut(root: { current: HTMLElement | null }, messages: readonly Message[]): { count: number; show: () => void } {
  const [count, setCount] = useState(0)
  const opened = useRef(false)
  const said = messages.filter(message => message.role === 'user').length
  const before = useRef(said)
  useLayoutEffect(() => {
    if (said <= before.current || opened.current) { before.current = said; return }
    before.current = said
    const box = root.current?.closest('[data-tk-scroll]')?.getBoundingClientRect()
    if (box === undefined) return
    const out = [...root.current?.querySelectorAll('[data-message]') ?? []].filter(line => line.getBoundingClientRect().bottom < box.top).length
    if (count + out >= 3) setCount(count + out)
  }, [said])
  return { count, show: () => { opened.current = true; setCount(0) } }
}

/** 一句话。你的正文色，它的次要色，左对齐；时刻隔了一分钟才再写。 */
function Line({ talk, message, first }: { talk: Talk; message: Message; first: boolean }): ReactElement | null {
  const { locale } = useEnv(), t = useTalkT()
  const tz = useMain(s => s.tz)
  const [open, setOpen] = useState(false)
  const text = messageWord(locale, message)
  if (text === '' && message.role === 'agent') return null
  // 「当时的预览」写在引出它的那句话后面；现在活着的那一版就在下面，不写
  const mine = message.role === 'user'
  // 昨天说的、今天接着商量：写上那天
  const date = localDateOf(message.at, tz)
  const current = livePreview(talk)
  const old = mine && message.previewVersion !== undefined
    ? talk.previews.find(preview => preview.version === message.previewVersion && preview !== current)
    : undefined
  return (
    <div className="db-tk-line" data-message="" data-role={message.role}>
      <time>{mine && first ? <>{date === talk.date ? null : <>{date.slice(5)}<br /></>}{formatLocalTime(message.at, tz)}</> : ''}</time>
      <div className="db-tk-said">
        {mine
          ? <div className="db-tk-own-words">{text}{old === undefined ? null : <button type="button" className="db-tk-then" aria-expanded={open} onClick={() => { setOpen(!open) }}>{t('talk.seg.then')} {open ? t('talk.rec.fold') : '›'}</button>}</div>
          : <Paragraphs id={`${talk.id}:${message.id}`} at={message.at} text={text} whole={talk.live} />}
        {open && old !== undefined ? <Preview talkId={talk.id} preview={old} /> : null}
      </div>
    </div>
  )
}

/** 从头出过的回答，不再一段一段来。消息的编号每段对话都从 m1 起，所以连着对话的 ID 记。 */
const seen = new Set<string>()
/** 没有预览的长回答一段一段出来，每段一次；有预览时整段出现。同一句的字是陆续到的，后来的段落接着往下出。 */
function Paragraphs({ id, at, text, whole }: { id: string; at: number; text: string; whole: boolean }): ReactElement {
  const parts = text.split(/\n{2,}/)
  const [count, setCount] = useState(() => (whole || seen.has(id) || Date.now() - at > 3000 ? parts.length : 1))
  useEffect(() => {
    seen.add(id)
    if (count >= parts.length) return undefined
    const timer = setTimeout(() => { setCount(count + 1) }, 260)
    return () => { clearTimeout(timer) }
  }, [count, parts.length])
  return <>{parts.slice(0, count).map((part, index) => <p key={index}>{part}</p>)}</>
}

/** 1 秒内什么都不加；之后一行灰字，一直有［停］；8 秒后「可以先去忙」。 */
function Busy({ talk }: { talk: Talk }): ReactElement | null {
  const { locale } = useEnv(), t = useTalkT()
  const { busy } = talk
  const now = useNow(busy === null ? null : 500)
  if (busy === null || now - busy.since < 1000) return null
  return (
    <div className="db-tk-line">
      <span />
      <div className="db-tk-busy">
        <span>{stepWord(locale, busy.step)}</span>
        <button type="button" className="db-ag-link" onClick={() => { run(stop(talk.id)) }}>{t('talk.busy.stop')}</button>
        {now - busy.since > 8000 ? <span className="db-tk-dim">{t('talk.busy.leave')}</span> : null}
      </div>
    </div>
  )
}

/** folded：折起的记录里，写上没看的是哪一句，这里没有输入框，不写键标。 */
export function Problem({ talk, folded = false }: { talk: Talk; folded?: boolean }): ReactElement | null {
  const { locale } = useEnv(), t = useTalkT(), ui = useT(), keys = useKeys()
  const { off, profile, model } = useAgent(s => s.status)
  const typed = useDraft(talk.id).trim() !== ''
  const key = folded || typed ? null : <kbd>{keys.send}</kbd>
  const toSettings = useSettings()
  const { problem } = talk
  if (problem === null || talk.busy !== null) return null
  const said = talk.messages.filter(message => message.role === 'user')
  const word = problemWord(locale, problem, off, profile), last = said.at(-1)?.text ?? ''
  // 规则文件夹没了：再试多少次都一样，要去设置里换
  const rules = problem.kind === 'failed' && problem.error.code === 'daybook/rules/unavailable'
  // 那一家不认，再试也一样：自己选过的，给一个换成 dsh 默认的；默认就是那一家、或者没选过，去 dsh 里检查
  const refused = problem.kind === 'failed' && problem.error.code === 'daybook/llm/auth' ? problem : null
  const other = refused === null ? undefined : model?.instead
  const instead = other === undefined || other.source.provider === refused?.source?.provider ? null : other
  const line = (
    <div className="db-tk-busy">
      <span>{folded && unseen(talk) && said.length > 1 ? t('talk.problem.said', { text: last, problem: word }) : word}</span>
      {instead === null
        ? null
        : (
          <button type="button" className="db-ag-link" data-main="" onClick={() => { run(retryWithDefault(talk.id)) }}>
            {t('talk.problem.instead', { model: labelOf(ui, instead.name, instead.source) })}
          </button>
        )}
      {problem.kind === 'offline' && off !== null
        ? <OffAction main />
        : problem.kind === 'stopped' ? null : <button type="button" className="db-ag-link" data-main={instead === null ? '' : undefined} onClick={() => { run(retry(talk.id)) }}>{t(problem.kind === 'offline' ? 'talk.problem.now' : 'talk.problem.retry')}{key}</button>}
      {refused !== null && instead === null ? <button type="button" className="db-ag-link" onClick={() => { run(openDsh()) }}>{t('talk.problem.openDsh')}</button> : null}
      {rules ? <button type="button" className="db-ag-link" onClick={() => { toSettings('rules') }}>{t('talk.problem.rules')}</button> : null}
    </div>
  )
  return folded ? line : <div className="db-tk-line"><span />{line}</div>
}

/** 它找到了、但只能由你来做的：删掉、开始专注。 */
function Offers({ talk }: { talk: Talk }): ReactElement | null {
  const env = useEnv(), t = useTalkT()
  const press = useNextFocus('li:not([data-done])', id => talk.offers.some(one => one.id === id && one.done))
  if (talk.offers.length === 0 || talk.busy !== null) return null
  return (
    <div className="db-tk-line">
      <span />
      <ul className="db-tk-offers">
        {talk.offers.map(one => (
          <li key={one.id} data-row={one.id} data-done={one.done ? '' : undefined}>
            <span>{offerWord(env, one)}</span>
            {one.done
              ? <><span className="db-tk-dim">{t('talk.offer.done')}</span><button type="button" className="db-ag-link" onClick={(event) => { press(event, one.id); run(undoOffer(talk.id, one.id)) }}>{t('talk.undo')}</button></>
              : <Button size="sm" label={t(`talk.offer.${one.action}`)} onClick={(event) => { press(event, one.id); run(offer(talk.id, one.id)) }} />}
            <Refused of={offerKey(talk.id, one.id)} onForce={() => { run(undoOffer(talk.id, one.id, true)) }} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function Actions({ talk, preview }: { talk: Talk; preview: PreviewData }): ReactElement {
  const env = useEnv(), t = useTalkT(), keys = useKeys()
  const nag = useAgent(s => s.nag), { platform } = useController().api
  const typed = useDraft(talk.id).trim() !== ''
  const busy = talk.busy !== null
  const missing = gapOf(preview) !== null, off = busy || !isReady(preview, env.now)
  // 「还差第 1 条的时长」是要你去点的，画成能点的次级按钮
  const gap = !busy && missing
  return (
    <div className="db-tk-acts" data-tk-write={talk.id}>
      <button
        type="button"
        className={`db-btn db-tk-write ${gap || typed || unseen(talk) ? '' : 'db-btn-primary'}`}
        aria-disabled={off && !gap}
        aria-keyshortcuts={typed ? undefined : platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'}
        onMouseDown={(event) => { event.preventDefault() }}
        onClick={() => { tryWrite(talk.id, 'button') }}
      >
        {busy ? t('talk.write.busy') : buttonWord(env, talk, preview)}{canWrite(talk) && !typed ? <kbd>{keys.send}</kbd> : null}
      </button>
      {nag && typed
        ? <span className="db-tk-nag" role="status">{t('talk.act.unsent')}</span>
        : (
          <>
            {unseen(talk) ? <span className="db-tk-nag">{t('talk.act.unread')}</span> : null}
            {/* 主窗口里不用先放着：下一句还是接着说这一份。小窗里是连窗口一起收起 */}
            {IN_CAPTURE ? <button type="button" className="db-ag-link" title="Esc" onMouseDown={(event) => { event.preventDefault() }} onClick={leave}>{t('talk.act.park')}<kbd>{keys.esc}</kbd></button> : null}
            <button type="button" className="db-ag-link" onMouseDown={(event) => { event.preventDefault() }} onClick={() => { run(drop(talk.id)) }}>{t('talk.act.drop')}</button>
          </>
        )}
    </div>
  )
}

/** 要你回答的：紧挨输入框。 */
function Asked({ talk }: { talk: Talk }): ReactElement | null {
  const env = useEnv(), talks = useAgent(s => s.talks), { question } = talk
  if (question === null) return null
  const asked = askedWord(env, talk, question)
  // 「是哪一段？」：说这话的时刻和条数写在后面，分得清
  const more = ({ id }: AskedOption): string | undefined => {
    const one = question.kind === 'which-talk' ? talks.find(item => item.id === question.options.find(option => option.id === id)?.talkId) : undefined
    return one === undefined ? undefined : [formatLocalTime(one.startedAt, env.tz), pendingWord(env.locale, one)].filter(part => part !== null).join('　')
  }
  const options = asked.options.slice(0, 4).map((option) => {
    const detail = option.detail ?? more(option)
    return detail === undefined ? option : { ...option, detail }
  })
  const rows = options.some(option => option.detail !== undefined || option.label.length > (env.locale === 'zh' ? 9 : 18))
  return (
    <div className="db-tk-asked" role="group" aria-label={asked.text}>
      <p><span className="db-ag-ask-dot" aria-hidden="true" />{asked.text}</p>
      {options.length === 0
        ? null
        : (
          <div className="db-tk-options" data-rows={rows ? '' : undefined}>
            {options.map(option => (
              <button key={option.id} type="button" onMouseDown={(event) => { event.preventDefault() }} onClick={() => { run(choose(talk.id, option.id)) }}>
                <i>{option.id}</i><span>{option.label}</span>{option.detail === undefined ? null : <small>{option.detail}</small>}
              </button>
            ))}
          </div>
        )}
    </div>
  )
}

/** 过程：点开折起的一段看到的。没有输入框，最后一版预览只读；没写入的可以重新提出来。 */
export function History({ talk }: { talk: Talk }): ReactElement {
  const t = useTalkT()
  const press = useGoneFocus()
  const preview = lastPreview(talk)
  const back = talk.state === 'dropped' || talk.state === 'undone' || talk.expired
  const last = talk.messages.findLast(message => message.role === 'user' && message.previewVersion !== undefined)
  // 没写入的最后一版画在下面，引出它的那句后面就不再写「当时的预览」
  const shown = { ...talk, live: true }
  return (
    <div className="db-tk-history">
      {talk.messages.map((message, index) => (
        <Line key={message.id} talk={message === last && back ? shown : talk} message={message} first={timed(talk.messages, index)} />
      ))}
      {back && preview !== null
        ? (
          <div className="db-tk-line">
            <span />
            <div>
              <Preview talkId={talk.id} preview={preview} />
              <div className="db-tk-acts"><Button size="sm" label={t('talk.act.again')} onClick={() => { run(resume(talk.id)) }} /></div>
            </div>
          </div>
        )
        : null}
      {talk.state === 'written' && talk.results.some(row => !row.undone) ? <div className="db-tk-line"><span /><div><button type="button" className="db-ag-link db-tk-whole" onClick={(event) => { press(event); run(undo(talk.id)) }}>{t('talk.undo.all')}</button></div></div> : null}
      {talk.state === 'talking' && !back ? <div className="db-tk-line"><span /><div className="db-tk-acts"><Button size="sm" label={t('talk.act.goOn')} onClick={() => { run(resume(talk.id)) }} /></div></div> : null}
    </div>
  )
}
