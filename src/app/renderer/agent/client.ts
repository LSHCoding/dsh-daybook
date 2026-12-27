// 对话状态的唯一来源（V0.1.9 design-spec 4）：模块级 store + hooks + 动作。组件不直接调 talk.*，都从这里走。
// 展开与否、谁有焦点、草稿是界面自己的状态；一段话说了什么、预览是什么以主进程的 Talk 为准，事件来了整段替换。
// 主窗口和小窗各是一个渲染进程，各有一份 store，各调一次 startAgent（MainApp、CaptureApp 挂载时）。

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { AppMethod, AppParams, AppResult } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { tTalk } from '../../../shared/i18n/talk.ts'
import type { TalkChat, TalkUndone, TalkWrapAction } from '../../../shared/talk.ts'
import { addDays, dayRange, localDateOf, systemTimeZone } from '../../../shared/time.ts'
import type { AppStatus, HostView, Id, LocalDate, ModelNow, ModelPick, ModelUse } from '../../../shared/types.ts'
import { aiAvailability } from '../ai.ts'
import type { Api } from '../api.ts'
import { errorInfoOf } from '../api.ts'
import { createStore } from '../store.ts'
import type { AgentOff, Day, Item, ItemPatch, Origin, Pointed, Talk, TalkContext } from './types.ts'
import { askedWord, countWord, dayPointed, gapOf, isLive, isReady, isWrapPhrase, lastPreview, livePreview, messageWord, problemWord, summaryWord, wroteWord, type Env } from './words.ts'

/** 「现在」那个新输入框的草稿用的键；展开的一段用它自己的 ID。 */
export const NEW = 'new'

/** 能不能说给 Agent。 */
export interface AgentStatus {
  /** null 是能说。 */
  off: AgentOff | null
  /** 选定的 profile；没选过是空串。 */
  profile: string
  /** 选定的不在线时，在线的那几个。 */
  others: readonly HostView[]
  /** 说话此刻用哪个模型；没有在线的发送目标时是 null。 */
  model: ModelNow | null
}

export interface Refusal { n: number | null; rows: TalkUndone['refused']; failed?: NonNullable<TalkUndone['failed']> }
export const offerKey = (talkId: string, offerId: string): string => `${talkId}:${offerId}`
export const wrapKey = (date: LocalDate, itemId: string): string => `${date}:${itemId}`

export interface AgentState {
  ready: boolean
  /** 读到的段，按开始的先后：没定的、最近两天的、正在看的那些天的；不含收走的和并掉的。 */
  talks: readonly Talk[]
  days: Readonly<Record<string, Day>>
  status: AgentStatus
  /** 当天的对话：它记得的是这里面说过的，和页面上的一段一段无关。 */
  chat: TalkChat
  /** 正在商量的那一段（输入框说进它）；null 时说的是新的一段。同一时刻只有一个。 */
  openId: string | null
  /** 上一次在哪天的页里展开的是哪一段：在哪一页说，就在哪一页展开；写完、放下以后还在那一页，直到展开别的。没有时按它说的那天算。 */
  here: { talkId: string; date: string } | null
  /** 点开来看的记录，只读。 */
  shown: Readonly<Record<string, true>>
  /** 每段各自的半句，换页、放下都不丢。 */
  drafts: Readonly<Record<string, string>>
  focus: readonly Pointed[]
  /** 正在看哪天的页；null 是今天。 */
  viewDate: string | null
  /** 要去哪天的页（点日期、点来处）；seq 变了就是又一次。 */
  visit: { date: string; seq: number } | null
  /** 指着预览的哪一条：清单和日历一起描边。 */
  hot: { talkId: string; n: number } | null
  /** 清单里正在就地改的格子。 */
  editing: { talkId: string; n: number; field: 'when' | 'title' } | null
  /** 框里有半句时点了「写入」。 */
  nag: boolean
  /** 撤不了的：手动改过，等你说要不要硬撤；键是段、按钮（offerKey）、收尾的一件（wrapKey）。failed 是硬撤也没撤成的。 */
  refused: Readonly<Record<string, Refusal>>
  spotlight: { ids: readonly string[]; talkId: string | null } | null
  /** 要滚到眼前的那一段；它那天的页画出来、滚到了就清掉（stick.ts）。 */
  seek: { talkId: string; date: LocalDate } | null
  /** 闪一下的对象（日历块、专注、任务、一段话），值是第几次闪。 */
  flash: Readonly<Record<string, number>>
  wrapOpen: boolean
  /** 从「收个尾」里开始说的：这段写完、算了以后，收尾的清单再出来，接着处理剩下的。 */
  wrapNext: boolean
  /** 框里打过字了，⌘Z 归文字：「撤回」旁边不写 ⌘Z。 */
  typed: boolean
  floatOpen: boolean
  /** 加一：首页上面一块重新贴到最底下（stick.ts）。 */
  stick: number
  /** 读屏播报的一句。 */
  aloud: string
  /** 商量出来的全部对象、说过话的日子（talk.index）：日历翻到很早以前，那天的段没有读进来，标记也要对。 */
  index: { objectIds: ReadonlySet<Id>; days: ReadonlyMap<LocalDate, number> }
}

/** 快速记录小窗也用这一份代码，各有各的展开、草稿：同一段话不在两个窗口里同时展开（见 tell）。 */
export const IN_CAPTURE = (globalThis as { daybook?: { view?: string } }).daybook?.view === 'capture'
const DRAFT_KEY = `daybook.talkDrafts${IN_CAPTURE ? '.capture' : ''}`, OPEN_KEY = `daybook.talkOpen${IN_CAPTURE ? '.capture' : ''}`
function stored<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(globalThis.localStorage.getItem(key) ?? 'null') as T | null) ?? fallback
  } catch {
    return fallback
  }
}
function keep(key: string, value: unknown): void {
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 存不下就只留在内存里
  }
}

const blank = (): AgentState => ({
  ready: false, talks: [], days: {}, status: { off: null, profile: '', others: [], model: null }, chat: { started: false, back: false }, openId: null, here: null, shown: {},
  drafts: {}, focus: [], viewDate: null, visit: null, hot: null, editing: null, nag: false, refused: {},
  spotlight: null, seek: null, flash: {}, wrapOpen: false, wrapNext: false, typed: true, floatOpen: false, stick: 0, aloud: '', index: { objectIds: new Set(), days: new Map() },
})
export const agentStore = createStore<AgentState>(blank())
const set = (patch: Partial<AgentState> | ((s: AgentState) => Partial<AgentState>)): void => {
  agentStore.update(s => ({ ...s, ...(typeof patch === 'function' ? patch(s) : patch) }))
}
const get = agentStore.getState

let api: Api | null = null
/** 窗口自己要做的事：弹提示、说一声写入了、收起小窗。 */
export interface AgentHooks {
  /** 此刻的语言、时区、时间：界面状态在各窗口的总控里，这里不另存一份。 */
  env: () => Env
  /** 没做成，说一句。 */
  error?: (error: ErrorInfo) => void
  /** 正展开的这一段写入了。talkId 是撤回时用的那一段（改的是上一段时，就是上一段）。 */
  wrote?: (talk: Talk, talkId: string) => void
  /** 只记下，存好了。 */
  noted?: (talk: Talk | null) => void
  /** 小窗里的「先放着」：收起窗口。 */
  leave?: () => void
  /** 第一次说给 Agent 之前的说明（N-03、AT-41）：null 是不用问；答应了才发，不答应话留在框里。 */
  consent?: () => Promise<boolean> | null
  /**
   * 小窗：新框的「只记下」和 dsh 没开时的「存成想法」走它自己的保存（capture.save：明确的归属、幂等键、默认归属变了不悄悄存），
   * 不走 talk.note。有它的窗口新框的半句也由它落盘（主进程的草稿），这里不从 localStorage 恢复。
   */
  record?: () => void
}
const NO_HOOKS: AgentHooks = { env: () => ({ locale: 'zh', tz: systemTimeZone(), now: Date.now() }) }
let hooks = NO_HOOKS
function today(): LocalDate {
  const { now, tz } = hooks.env()
  return localDateOf(now, tz)
}
const talkOf = (id: string | null): Talk | null => (id === null ? null : get().talks.find(talk => talk.id === id) ?? null)
/** 并进了上一段：不再单独显示。 */
const gone = (talk: Talk): boolean => talk.mergedInto !== undefined

// ───────────────────────────── 读和订阅 ─────────────────────────────

let clock = 0
/** 每段最近一次由事件更新的序号：重读回来时，比请求晚的事件不能被旧结果盖掉。 */
const touched = new Map<string, number>()
/** 新的一版画出来的时刻：0.6 秒以后才接受 ⌘↩。 */
const drawn = new Map<string, number>()
/** 正拖着虚线块时到的，松手再放进来。 */
let held: Map<string, Talk> | null = null

/** 收走了：第一句就按了停。正开着的就折起，浮着的框留着（话要放回框里）。 */
function onGone(id: Id): void {
  held?.delete(id)
  touched.set(id, ++clock)
  const open = get().openId === id, mine = open || (!IN_CAPTURE && openThere !== id)
  set(s => ({ talks: s.talks.filter(item => item.id !== id) }))
  if (open) {
    const { floatOpen } = get()
    fold()
    if (floatOpen) set({ floatOpen: true })
  }
  // 「停」的回信可能比这件事先到，退回来的话已经放在这一段的框里：接到新的框，不留在看不见的地方
  if (mine) moveHalf(id)
}

/** 要你重新看一眼的几样变了没有：新的一版、回完话、写之前重查出「和刚才不一样」（重查不加版数）。 */
const waiting = (talk: Talk): string => `${talk.previews.length}:${talk.busy !== null}:${JSON.stringify(lastPreview(talk)?.differs ?? [])}`
/** 写入、算了、撤回、并走了：这一段不再有输入框。 */
const settled = (talk: Talk): boolean => gone(talk) || talk.state !== 'talking'

function onTalk(talk: Talk): void {
  if (held !== null) {
    held.set(talk.id, talk)
    return
  }
  touched.set(talk.id, ++clock)
  const before = talkOf(talk.id)
  if (before === null || waiting(before) !== waiting(talk)) drawn.set(talk.id, performance.now())
  set((s) => {
    const rest = s.talks.filter(item => item.id !== talk.id)
    if (gone(talk)) return { talks: rest }
    const index = s.talks.findIndex(item => item.id === talk.id)
    return { talks: index < 0 ? [...rest, talk].sort((a, b) => a.startedAt - b.startedAt) : s.talks.with(index, talk) }
  })
  // 只记下的一来就是写好的，之前没有它
  if (!gone(talk) && talk.state === 'written' && talk.fresh && (before === null ? talk.kind === 'note' : before.state !== 'written')) didWrite(talk.id)
  // 刚写完又改、并回上一段的：撤回归那一段
  if (talk.mergedInto !== undefined) didWrite(talk.mergedInto)
  // 半句跟着走：展开着它的那个窗口搬，都没展开时主窗口搬，两边不会各搬一份
  const open = get().openId === talk.id, mine = open || (!IN_CAPTURE && openThere !== talk.id)
  // 写入、算了、收走：不管从哪里定的，这一段折起，光标到新的框里
  if (open && settled(talk)) {
    const { wrapNext } = get()
    fold()
    moveHalf(talk.id)
    if (wrapNext && !gone(talk)) set({ wrapOpen: true })
    if (talk.state === 'written') hooks.wrote?.(talk, talk.mergedInto ?? talk.id)
    else if (!gone(talk)) hooks.leave?.()
  } else if (mine && settled(talk)) moveHalf(talk.id)
  if (talk.mergedInto !== undefined) flash(talk.mergedInto)
  speak(before, talk)
  refreshSoon(false)
}

function speak(before: Talk | null, talk: Talk): void {
  const preview = lastPreview(talk), env = hooks.env(), { locale } = env
  if (talk.state === 'written' && talk.fresh && before?.state !== 'written') { say(wroteWord(locale, talk)); return }
  if (talk.busy !== null) {
    // 又说了一句：清掉上一句，两次「没有回应」才都念得出来
    if (before?.busy == null) say('')
    return
  }
  if (talk.state !== 'talking' || gone(talk)) return
  // 回答的字是陆续到的，等说完了只念第一段
  const over = before === null || before.busy !== null
  const parts: string[] = []
  if (talk.live && preview !== null && (before === null || before.previews.length !== talk.previews.length)) {
    const sep = tTalk(locale, 'talk.sep.clause')
    parts.push([tTalk(locale, before !== null && before.previews.length > 0 ? 'talk.aloud.next' : 'talk.aloud.first'), countWord(locale, preview), summaryWord(locale, preview)].filter(Boolean).join(sep))
  }
  const last = talk.messages.at(-1)
  if (last?.role === 'agent' && (over || before.messages.at(-1)?.id !== last.id)) parts.push(messageWord(locale, last).split(/\n{2,}/)[0] ?? '')
  const asked = (one: Talk | null): string => (one === null || one.question === null ? '' : askedWord(env, one, one.question).text)
  // 没回应时那个问题是上一轮问过的
  if (talk.problem === null && (over || asked(before) !== asked(talk))) parts.push(asked(talk))
  // 停下是你自己按的，不用说
  if (talk.problem !== null && talk.problem.kind !== 'stopped' && (over || before.problem === null)) parts.push(problemWord(locale, talk.problem, get().status.off, get().status.profile))
  const text = parts.filter(Boolean).join('\n')
  if (text !== '') say(text)
}
const say = (aloud: string): void => { set({ aloud }) }

/** talk.list 不带日期时给没定的和最近两天的；更早的那天翻到了才读。 */
async function readTalks(): Promise<void> {
  if (api === null) return
  // 过了零点就是新的对话，没有事件，跟着一起重读
  quiet(api.call('talk.chat', {}).then((chat) => { set({ chat }) }))
  const asked = clock, source = api, recent = addDays(today(), -1)
  const lists = await Promise.all([source.call('talk.list', {}), ...[...watched.keys()].filter(date => date < recent).map(date => source.call('talk.list', { date }))])
  const list = [...new Map(lists.flat().filter(talk => !gone(talk)).map(talk => [talk.id, talk])).values()]
  // 翻篇的段（过了两天、不再看那天）要从 store 里放走：它们写入的对象得先在索引里，不然日历上会当成 AI 写的
  if (!IN_CAPTURE && get().talks.some(talk => !list.some(one => one.id === talk.id))) await readIndex()
  const { openId } = get()
  set((s) => {
    const kept = new Map(s.talks.filter(talk => (touched.get(talk.id) ?? 0) > asked).map(talk => [talk.id, talk]))
    // 问的时候还在、回来之前收走了的，不放回来
    const next = list.filter(talk => kept.has(talk.id) || (touched.get(talk.id) ?? 0) <= asked).map(talk => kept.get(talk.id) ?? talk)
    for (const [id, talk] of kept) if (!list.some(item => item.id === id)) next.push(talk)
    next.sort((a, b) => a.startedAt - b.startedAt)
    // 上次开着的那段已经定了、不在了：输入框回到「现在」
    const open = next.find(talk => talk.id === s.openId)
    return { talks: next, ready: true, openId: open?.state === 'talking' ? open.id : null }
  })
  if (openId !== null && get().openId === null) {
    // 和 fold 一样要告诉另一个窗口：它还当这一段在这边开着的话，谁都不去搬里面的半句
    keep(OPEN_KEY, null)
    moveHalf(openId)
    tell({ folded: openId })
  }
}
async function readIndex(): Promise<void> {
  if (api === null) return
  const { objectIds, days } = await api.call('talk.index', {})
  set({ index: { objectIds: new Set(objectIds), days: new Map(days.map(({ date, count }) => [date, count])) } })
}

/** 正在被用到的日子（useDay 登记）：数据变了只重读它们。 */
const watched = new Map<LocalDate, number>()
async function readDay(date: LocalDate): Promise<void> {
  if (api === null) return
  const day = await api.call('talk.day', { date })
  set(s => ({ days: { ...s.days, [date]: day } }))
}
const quiet = (task: Promise<unknown>): void => { task.catch((error: unknown) => { console.warn('[daybook] talk', errorInfoOf(error).code) }) }

let timer: ReturnType<typeof setTimeout> | null = null
let wantTalks = false
/** 数据变了：攒一小会儿一起重读（写入一段会连着写好几处）。 */
function refreshSoon(talksToo: boolean): void {
  wantTalks ||= talksToo
  timer ??= setTimeout(() => {
    timer = null
    if (wantTalks) quiet(readTalks())
    wantTalks = false
    for (const date of watched.keys()) quiet(readDay(date))
  }, 60)
}

const IDLE_MS = 10 * 60_000
/** 只问不写的一段，10 分钟没动就自己折起。 */
function foldIdle(): void {
  const talk = talkOf(get().openId)
  if (talk === null || isLive(talk) || talk.busy !== null || talk.question !== null || draftOf(talk.id).trim() !== '') return
  if (hooks.env().now - (talk.messages.at(-1)?.at ?? talk.startedAt) > IDLE_MS) fold(false)
}

// ───────────────────────────── 主窗口和小窗之间 ─────────────────────────────

type Told = { opened: string } | { folded: string } | { started: string | null } | { key: string; text: string } | { forget: true }
/** 另一个窗口里正展开着的那一段。 */
let openThere: string | null = null
let channel: BroadcastChannel | null = null
/** 告诉另一个窗口：这一段在我这里展开了；这一段里的半句写成了这样。两个窗口同是 file:// 页面、同一个会话，BroadcastChannel 直接通，不绕主进程。 */
const tell = (what: Told): void => { channel?.postMessage(what) }
function onTold(what: Told): void {
  if ('opened' in what) {
    openThere = what.opened
    if (get().openId === what.opened) fold(false)
    return
  }
  if ('folded' in what) {
    if (openThere === what.folded) openThere = null
    return
  }
  // 那个窗口刚启动，或者崩溃后重新载入：它原来开着的已经不算了。它也不知道这边开着什么，说一声
  if ('started' in what) {
    openThere = what.started
    const { openId } = get()
    if (openId !== null) tell({ opened: openId })
    return
  }
  if ('forget' in what) {
    forget()
    return
  }
  set((s) => {
    const { [what.key]: _gone, ...rest } = s.drafts
    return { drafts: what.text === '' ? rest : { ...rest, [what.key]: what.text } }
  })
  keep(DRAFT_KEY, get().drafts)
}

/** 段的半句、展开的是哪一段、指着的东西都忘掉。小窗新框里的字归它自己的草稿管（主进程清除时重新载入小窗），这里不动。 */
function forget(): void {
  if (get().openId !== null) fold(false)
  const fresh = IN_CAPTURE ? draftOf(NEW) : ''
  set({ drafts: fresh === '' ? {} : { [NEW]: fresh }, focus: [], here: null, shown: {}, refused: {}, typed: true })
  dids = []
}
/**
 * 清除全部数据之后：两个窗口的半句都不能留。它们存在浏览器的本地存储里，不在主进程删的那些文件里。
 * 小窗的那份也从这里删，小窗没开着时也要删掉。
 */
export function forgetDrafts(): void {
  forget()
  tell({ forget: true })
  for (const name of ['daybook.talkDrafts', 'daybook.talkOpen']) {
    for (const key of [name, `${name}.capture`]) {
      try {
        globalThis.localStorage.removeItem(key)
      } catch {
        // 没有本地存储，也就没有东西要删
      }
    }
  }
}
/**
 * 半句还在、它那一段已经没有输入框了：恢复了别的数据，或者定下来的时候这个窗口没开着。搬到新的框里，看得见、删得掉。
 * 只在主窗口做，免得两个窗口各搬一份。
 */
async function rescueDrafts(): Promise<void> {
  for (const key of Object.keys(get().drafts)) {
    if (key === NEW || key === get().openId || key === openThere) continue
    try {
      if (!settled(await call('talk.get', { id: key }))) continue
    } catch (error: unknown) {
      // 读不到不等于没有了
      if (errorInfoOf(error).code !== 'daybook/not-found') continue
    }
    moveHalf(key)
  }
}

/** 接上主进程。返回断开的函数，断开时状态清空。 */
export function startAgent(source: Api, given: AgentHooks): () => void {
  api = source
  hooks = given
  const { [NEW]: fresh, ...kept } = stored<Record<string, string>>(DRAFT_KEY, {})
  const restored = fresh === undefined || given.record !== undefined ? {} : { [NEW]: fresh }
  set(s => ({ drafts: { ...kept, ...restored, ...s.drafts }, openId: IN_CAPTURE ? null : stored<string | null>(OPEN_KEY, null) }))
  channel = new BroadcastChannel('daybook.talk')
  channel.onmessage = (event: MessageEvent<Told>) => { onTold(event.data) }
  tell({ started: get().openId })
  const offs = [
    source.on('talk.event', (event) => { if ('gone' in event) onGone(event.gone); else if ('chat' in event) set({ chat: event.chat }); else onTalk(event.talk) }),
    // 手动挪了、删了写进去的块不发 talk.event，这里重读才有「后来挪到……」
    source.on('data.changed', ({ kinds }) => { refreshSoon(true); if (kinds.includes('all') && !IN_CAPTURE) { quiet(readIndex()); quiet(rescueDrafts()) } }),
    source.on('app.status', (status) => { setStatus(status) }),
  ]
  quiet(readTalks())
  // 小窗没有日历，用不到
  if (!IN_CAPTURE) { quiet(readIndex()); quiet(rescueDrafts()) }
  // 子组件的 effect 比 MainApp 的先跑：它们要的日子登记了、还没读成，在这里补读
  for (const date of watched.keys()) quiet(readDay(date))
  quiet(source.call('app.status', {}).then(setStatus))
  // 专注结束、时段过去、过了零点：没有事件，隔一会儿重读
  const minute = setInterval(() => {
    foldIdle()
    if (document.visibilityState !== 'hidden') refreshSoon(true)
  }, 30_000)
  return () => {
    for (const off of offs) off()
    clearInterval(minute)
    if (timer !== null) clearTimeout(timer)
    channel?.close()
    timer = null
    wantTalks = false
    channel = null
    api = null
    hooks = NO_HOOKS
    held = null
    dids = []
    sending = 0
    sentAt = -Infinity
    asking = false
    openThere = null
    touched.clear()
    drawn.clear()
    writing.clear()
    halted.clear()
    hints.clear()
    agentStore.update(blank)
  }
}
function offOf(availability: ReturnType<typeof aiAvailability>): AgentOff | null {
  switch (availability.kind) {
    case 'ready': return availability.host.agentAvailable ? null : 'no-agent'
    case 'no-model': return 'no-model'
    case 'target-offline': return availability.profile === null ? 'no-target' : 'profile'
    case 'no-host': return availability.connection === 'connecting' ? 'connecting' : availability.connection === 'error' ? 'error' : 'offline'
  }
}
/** 选中的那个 dsh 能不能说话；说不了时是为什么。 */
function setStatus(given: AppStatus): void {
  const availability = aiAvailability(given)
  const others = availability.kind === 'target-offline' ? availability.hosts : []
  const status: AgentStatus = { off: offOf(availability), profile: given.preferredProfile ?? '', others, model: given.models?.talk ?? null }
  if (JSON.stringify(status) !== JSON.stringify(get().status)) set({ status })
}

// ───────────────────────────── hooks ─────────────────────────────

/** 取状态的一片；选择函数返回 store 里已有的引用或原始值。 */
export function useAgent<T>(select: (state: AgentState) => T): T {
  return useSyncExternalStore(agentStore.subscribe, () => select(get()))
}
export function useTalk(id: string | null): Talk | null {
  return useAgent(s => (id === null ? null : s.talks.find(talk => talk.id === id) ?? null))
}
/** 正在商量的那一段。 */
export const useOpenTalk = (): Talk | null => useAgent(s => (s.openId === null ? null : s.talks.find(talk => talk.id === s.openId) ?? null))
/** 某天说的，按开始的先后。 */
export function useTalks(date: string): Talk[] {
  const talks = useAgent(s => s.talks)
  return useMemo(() => talks.filter(talk => talk.date === date), [talks, date])
}
/** 放着没确认的（不含展开着的、过夜的）。 */
export function useParked(): Talk[] {
  const talks = useAgent(s => s.talks), openId = useAgent(s => s.openId)
  return useMemo(() => talks.filter(talk => talk.id !== openId && !talk.expired && isLive(talk)), [talks, openId])
}
/** 这一段在哪天的页里展开。 */
export const placeOf = (state: AgentState, talk: Talk): string => (state.here?.talkId === talk.id ? state.here.date : talk.date)
/** 正在商量的那一段是不是在这天的页里。 */
export function useOpenHere(date: LocalDate): Talk | null {
  return useAgent((s) => {
    const talk = s.openId === null ? undefined : s.talks.find(one => one.id === s.openId)
    return talk !== undefined && placeOf(s, talk) === date ? talk : null
  })
}
/** 在这天的页里说的、属于别的日子的那一段：写完、放下以后还留在眼前，直到你展开别的。 */
export const useGuest = (date: string): Talk | null => useAgent((s) => {
  const talk = s.here?.date === date ? s.talks.find(one => one.id === s.here?.talkId) : undefined
  // 过夜没确认的放下以后合成页首那一行，不在这里再画一遍
  return talk !== undefined && talk.date !== date && (talk.id === s.openId || talk.busy !== null || (isLive(talk) && !talk.expired) || (talk.fresh && talk.state === 'written')) ? talk : null
})
/** 说过话的日子 → 段数（日期数字旁的小点）。读进来的日子以段为准，别的照索引。 */
export function useSpokenDays(): ReadonlyMap<LocalDate, number> {
  const talks = useAgent(s => s.talks), index = useAgent(s => s.index)
  return useMemo(() => {
    const seen = new Map<LocalDate, number>()
    for (const talk of talks) seen.set(talk.date, (seen.get(talk.date) ?? 0) + 1)
    return new Map([...index.days, ...seen])
  }, [talks, index])
}
/** 商量出来、已经写入的对象：来源记的是建议，但那是用户自己说的，不挂 AI 标记。 */
export const useSaidIds = (): ReadonlySet<Id> => useAgent(saidIds)
/** 内容没变就一直是同一个集合：一段话每动一下都会来事件，日历、专注记录不用跟着重画。 */
let said: { talks: AgentState['talks']; index: AgentState['index']; ids: ReadonlySet<Id> } | null = null
function saidIds({ talks, index }: AgentState): ReadonlySet<Id> {
  if (said !== null && said.talks === talks && said.index === index) return said.ids
  const ids = new Set([...index.objectIds, ...talks.flatMap(talk => talk.results.flatMap(row => row.objectId ?? []))])
  const before = said?.ids
  said = { talks, index, ids: before !== undefined && before.size === ids.size && [...ids].every(id => before.has(id)) ? before : ids }
  return said.ids
}
/** 那天的数据（talk.day）；第一次读到之前是 null，之后跟着数据变。 */
export function useDay(date: LocalDate): Day | null {
  useEffect(() => {
    watched.set(date, (watched.get(date) ?? 0) + 1)
    quiet(readDay(date))
    if (date < addDays(today(), -1)) quiet(readTalks())
    return () => {
      const left = (watched.get(date) ?? 1) - 1
      if (left === 0) watched.delete(date)
      else watched.set(date, left)
    }
  }, [date])
  return useAgent(s => s.days[date] ?? null)
}
/** 现在按 ⌘↩ 会写入（框空着的话）：键标写在写入的按钮上。 */
export function canWrite(talk: Talk | null): boolean {
  const preview = talk === null ? null : livePreview(talk)
  return talk !== null && preview !== null && talk.busy === null && !unseen(talk) && isReady(preview, hooks.env().now)
}
/** 有一句它还没看：没回应，或者 dsh 断了。这时 ⌘↩ 是「再试」，不写入没改过的旧预览。 */
export const unseen = (talk: Talk): boolean => talk.busy === null && talk.problem !== null && talk.problem.kind !== 'stopped'
export const useDraft = (key: string): string => useAgent(s => s.drafts[key] ?? '')
export const draftOf = (key: string): string => get().drafts[key] ?? ''

// ───────────────────────────── 说 ─────────────────────────────

/** 直接调一个方法；失败时抛 ApiError。 */
export async function call<M extends AppMethod>(method: M, params: AppParams<M>): Promise<AppResult<M>> {
  if (api === null) throw new Error('startAgent has not been called')
  return await api.call(method, params)
}
/** 调了失败就说一句，返回 null。undo 是说之前先放回原样的：小窗的说明一改字就收起，后退回来的话会把刚写上的原因冲掉。 */
async function attempt<M extends AppMethod>(method: M, params: AppParams<M>, undo?: () => void): Promise<AppResult<M> | null> {
  try {
    return await call(method, params)
  } catch (error: unknown) {
    undo?.()
    hooks.error?.(errorInfoOf(error))
    return null
  }
}

/** 「指着」的东西换成接口的 context。 */
export function contextOf(focus: readonly Pointed[]): TalkContext {
  const context: TalkContext = {}
  for (const item of focus) {
    if (item.kind === 'blocks') context.blockIds = [...context.blockIds ?? [], ...item.ids]
    else if (item.kind === 'task') context.taskId = item.id
    else if (item.kind === 'project') context.projectId = item.id
    else if (item.kind === 'range') context.range = { startAt: item.startAt, endAt: item.endAt }
    else if (item.kind === 'save') {
      if (item.taskId !== undefined) context.taskId = item.taskId
      else if (item.projectId !== undefined) context.projectId = item.projectId
    } else context.date = item.date
  }
  // 指着过去某天的一段时间说的话，归到那一天
  if (context.range !== undefined && context.date === undefined) {
    const date = localDateOf(context.range.startAt, hooks.env().tz)
    if (date < today()) context.date = date
  }
  return context
}

/**
 * 说一句。into 不给时说进正展开的那段，没有就是新的一段。整句的「确认」「算了」「撤回」也走这里，由服务端判断；
 * 落到哪一段以返回的 talkId 为准。没发出去时话放回框里。
 */
export async function send(text: string, options: { into?: string | null; context?: TalkContext } = {}): Promise<string | null> {
  const { into = get().openId, context } = options
  const key = into ?? NEW
  setDraft(key, '')
  closeSpotlight()
  restick()
  const out = await sent(attempt('talk.send', { talkId: into, text, context: context ?? contextOf(get().focus) }, () => { giveBack(key, text) }))
  if (out === null) return null
  set(s => ({ focus: s.focus.filter(item => item.kind === 'day') }))
  const talk = talkOf(out.talkId)
  // 事件可能比回复晚到：先认它是展开的，定了的那一刻 onTalk 会折起
  if (talk === null || (talk.state === 'talking' && talk.kind === 'say')) {
    // 发出去到展开之间又打的字，跟着输入框走
    const typed = draftOf(NEW)
    if (into === null && typed !== '' && draftOf(out.talkId) === '') {
      setDraft(NEW, '')
      setDraft(out.talkId, typed)
    }
    open(out.talkId)
    // dsh 没开：直接存成了想法
  } else if (talk.kind === 'note' && into === null) hooks.noted?.(talk)
  else if (get().openId !== null) fold()
  return out.talkId
}

/** 话正在发出去的有几句；最近一句是什么时候发完的。发送和写入是同一个键，紧接着的第二下 ⌘↩ 不能落到旧的预览上。 */
let sending = 0, sentAt = -Infinity
async function sent<T>(task: Promise<T>): Promise<T> {
  sending++
  try { return await task } finally { sending--; sentAt = performance.now() }
}
/** 说明还开着没答：再按一次不叠第二个。 */
let asking = false
/** 第一次把话交给模型之前先过说明；不用问时当场就办，不等下一拍（紧跟着的第二下 ⌘↩ 要能认出话已经发了）。 */
function consented(act: () => Promise<unknown>): Promise<unknown> {
  const question = asking ? undefined : hooks.consent?.() ?? null
  if (question === null) return act()
  if (question === undefined) return Promise.resolve()
  asking = true
  return question.finally(() => { asking = false }).then((yes) => {
    if (yes) return act()
    focusSoon()
    return undefined
  })
}
/** 首页上面一块滚回最底下，接着跟。 */
export const restick = (): void => { set(s => ({ stick: s.stick + 1 })) }

/** 把框里的字发出去，或只记下；空的不理。talkId 是这个框说进哪一段。 */
export function submit(talkId: string | null, kind: 'say' | 'note' = 'say'): void {
  const key = talkId ?? NEW, text = draftOf(key).trim()
  if (text === '') return
  // 「收个尾」是页面上已有的入口，直接打开，不当成一件要记的事
  if (kind === 'say' && talkId === null && !IN_CAPTURE && isWrapPhrase(text)) {
    setDraft(key, '')
    closeFloat()
    openDay(today())
    openWrap()
    return
  }
  if (talkId === null && hooks.record !== undefined && (kind === 'note' || get().status.off !== null)) { hooks.record(); return }
  if (kind === 'note') { quiet(note(text, { key })); return }
  // 说明开着的时候可能又改了框里的字：答应以后按那时的发
  quiet(consented(async () => {
    const now = draftOf(key).trim()
    if (now !== '') await send(now, { into: talkId })
  }))
}
/** ⌘↩：框里有字就发送；空着时，上一句它还没看就再试，有能写的预览才写入；别的情况什么都不做。 */
export function commit(talkId: string | null): void {
  if (draftOf(talkId ?? NEW).trim() !== '') submit(talkId)
  else if (talkId !== null) {
    const talk = talkOf(talkId)
    if (talk === null || !unseen(talk)) tryWrite(talkId, 'key')
    // 手快连按两下、dsh 还没开时不管
    else if (sending === 0 && performance.now() - sentAt >= SETTLE_MS && !(talk.problem?.kind === 'offline' && get().status.off !== null)) quiet(retry(talkId))
  }
}
/** 光标在日历、清单上时的 ⌘↩：和在眼前那个输入框里按一样。 */
export function commitVisible(): void {
  const box = composerOf()?.closest<HTMLElement>('.db-tk-composer')
  if (box != null) commit(box.dataset.talk ?? null)
}

/** 只记下：存成想法，不给 Agent。 */
export async function note(text: string, options: { context?: TalkContext; key?: string } = {}): Promise<string | null> {
  const { context, key = get().openId ?? NEW } = options
  setDraft(key, '')
  restick()
  // 键盘按的［只记下］：框空了，按钮就不能按了，焦点会掉
  focusSoon()
  const out = await attempt('talk.note', { text, context: context ?? contextOf(get().focus) }, () => { giveBack(key, text) })
  if (out === null) return null
  set(s => ({ focus: s.focus.filter(item => item.kind === 'day') }))
  hooks.noted?.(talkOf(out.talkId))
  return out.talkId
}

/** 停：你那句话放回输入框。 */
export async function stop(talkId: string): Promise<void> {
  const out = await attempt('talk.stop', { talkId })
  if (out === null) return
  giveBack(talkId, out.text)
  // 第一句就按了停：这段收走了，等它的时候又打的半句也跟着话回到「现在」的框里
  if (boxOf(talkId) === NEW) moveHalf(talkId)
  focusSoon()
}
export async function retry(talkId: string): Promise<void> {
  await consented(async () => {
    restick()
    await sent(attempt('talk.retry', { talkId }))
    // ［再试］按完就没了
    focusSoon()
  })
}
/** 选的那一家不认：换成 dsh 的默认再说给它。强度留着，那个模型没有这一档时主进程按自动算。 */
export async function retryWithDefault(talkId: string): Promise<void> {
  const effort = get().status.model?.effort?.id ?? null
  if (await attempt('models.pick', { use: 'talk', pick: { model: null, effort } }) !== null) await retry(talkId)
}
export async function choose(talkId: string, optionId: string): Promise<void> {
  await consented(async () => {
    restick()
    const out = await sent(attempt('talk.choose', { talkId, optionId }))
    if (out !== null && out.talkId !== talkId) await resume(out.talkId)
    focusSoon()
  })
}
export async function offer(talkId: string, offerId: string): Promise<void> {
  if (await attempt('talk.offer', { talkId, offerId }) !== null) did(() => talkOf(talkId)?.offers.some(one => one.id === offerId && one.done) === true, () => undoOffer(talkId, offerId))
}
export async function undoOffer(talkId: string, offerId: string, force = false): Promise<void> {
  const out = await attempt('talk.undo', { talkId, offerId, ...(force ? { force } : {}) })
  if (out === null) return
  refuse(offerKey(talkId, offerId), { n: null, rows: out.refused, ...(out.failed === undefined ? {} : { failed: out.failed }) })
}
export async function openDsh(): Promise<void> { await attempt('app.openDsh', { target: 'app' }) }
/** dsh 里能选的模型和两处各选了什么。 */
export const listModels = (): Promise<AppResult<'models.list'> | null> => attempt('models.list', {})
/** 记下选的模型和强度，下一次发送起用；按钮上的字等主进程的 app.status 来了才变，写的总是真会用的那个。 */
export async function saveModel(use: ModelUse, pick: ModelPick): Promise<void> { await attempt('models.pick', { use, pick }) }

// ───────────────────────────── 改 ─────────────────────────────

const put = (talk: Talk | null): boolean => { if (talk !== null) onTalk(talk); return talk !== null }
/** 动手改一条：立刻生效，不等 Agent。没改成返回 false。 */
export async function edit(talkId: string, n: number, patch: ItemPatch): Promise<boolean> {
  const itemOf = (): Item | undefined => {
    const talk = talkOf(talkId)
    return talk === null ? undefined : livePreview(talk)?.items.find(item => item.n === n)
  }
  const { startAt, endAt } = itemOf() ?? {}
  const ok = put(await attempt('talk.edit', { talkId, n, patch }))
  // 拖过虚线块、改过时段：⌘Z 放回去
  const now = itemOf()
  if (ok && startAt !== undefined && endAt !== undefined && now !== undefined && (now.startAt !== startAt || now.endAt !== endAt)) {
    did(() => {
      const at = itemOf()
      return at?.startAt === now.startAt && at?.endAt === now.endAt
    }, () => edit(talkId, n, { startAt, endAt }))
  }
  return ok
}
export async function remove(talkId: string, n: number): Promise<void> { put(await attempt('talk.remove', { talkId, n })) }
export async function restore(talkId: string, n: number): Promise<void> { if (put(await attempt('talk.restore', { talkId, n }))) focusSoon() }

/** 正拖着：这时到的新预览先留着，松手（on = false）再放进来。 */
export function hold(on: boolean): void {
  if (on) { held ??= new Map(); return }
  const late = held
  held = null
  for (const talk of late?.values() ?? []) onTalk(talk)
}
export const isHolding = (): boolean => held !== null

// ───────────────────────────── 定 ─────────────────────────────

/** 新的一版画完多久以后才接受 ⌘↩。 */
const SETTLE_MS = 600

/** 正在写的；写之前重查发现不一样、停下来等你再看一眼的，是什么时候。 */
const writing = new Set<string>(), halted = new Map<string, number>()
/**
 * 写入。only 是「只写这几条」。没写成、专注还没结束的留在段里；写之前重查不一样的不写，预览上会标出来。
 * 手快连按、双击的第二下不算：它落在「和刚才不一样」刚标出来的时候，会把你还没看见的变化直接写进去。
 */
export async function write(talkId: string, only?: number[]): Promise<void> {
  if (writing.has(talkId) || performance.now() - (halted.get(talkId) ?? -Infinity) < SETTLE_MS) return
  writing.add(talkId)
  try {
    // 带上界面上画着的是第几版：点下去之前刚好又到了一版，写的就不是你看到的
    const talk = talkOf(talkId), version = talk === null ? undefined : lastPreview(talk)?.version
    const out = await attempt('talk.write', { talkId, ...(only === undefined ? {} : { only }), ...(version === undefined ? {} : { version }) })
    if (out?.differs === true) halted.set(talkId, performance.now())
    if (out?.unseen === undefined) return
    // 有一句它还没看就写了：那句放回框里，不丢。这一段还开着就放回这一段，定了就放进新的框
    giveBack(out.left.length > 0 ? talkId : NEW, out.unseen)
    focusSoon()
  } finally {
    writing.delete(talkId)
  }
}

/**
 * ⌘↩ 和按钮走的同一条路。不能写时说明为什么，不写入：话刚发出去、在等回话、框里有半句、刚画出来、还缺时长、预览不在眼前。
 */
export function tryWrite(talkId: string, from: 'key' | 'button'): void {
  const talk = talkOf(talkId)
  const preview = talk === null ? null : livePreview(talk)
  if (talk === null || preview === null || talk.busy !== null || held !== null || sending > 0) return
  if (draftOf(talkId).trim() !== '') {
    set({ nag: true })
    focusSoon()
    return
  }
  // 手快连按两下：第二下还是发送的那一下
  if (from === 'key' && performance.now() - sentAt < SETTLE_MS) return
  const gap = gapOf(preview)
  if (gap !== null) {
    startEdit(talkId, gap.n, gap.what === 'title' ? 'title' : 'when')
    return
  }
  if (!isReady(preview, hooks.env().now)) return
  if (from === 'key') {
    const button = document.querySelector<HTMLElement>(`[data-tk-write="${talkId}"]`)
    if (button === null) return
    // 新的一版刚画出来，你可能还没看：这一下不算，按钮动一动，免得以为快捷键坏了
    if (performance.now() - (drawn.get(talkId) ?? -Infinity) < SETTLE_MS) {
      // 测试环境的元素没有 animate
      const label: Partial<Animatable> | null = button.querySelector('.db-tk-write')
      label?.animate?.([{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }], { duration: 260 })
      return
    }
    // 要写的东西不在眼前：第一次只滚过去。首页的按钮一直在，看的是预览露出来没有一半；浮窗、小窗里看按钮
    const list = document.querySelector<HTMLElement>(`.db-home-top [data-talk="${talkId}"] .db-tk-preview[data-live]`)
    if (list !== null) {
      const box = list.closest('[data-tk-scroll]')?.getBoundingClientRect(), at = list.getBoundingClientRect()
      const seen = box === undefined ? Infinity : Math.min(at.bottom, box.bottom) - Math.max(at.top, box.top)
      if (box !== undefined && seen < Math.min(at.height, box.height) / 2) {
        restick()
        return
      }
    } else {
      const box = button.closest('[data-tk-scroll]')?.getBoundingClientRect(), at = button.getBoundingClientRect()
      if (box !== undefined && (at.bottom > box.bottom + 1 || at.top < box.top - 1)) {
        button.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        return
      }
    }
  }
  quiet(write(talkId))
}

export async function drop(talkId: string): Promise<void> {
  if (put(await attempt('talk.drop', { talkId }))) did(() => { const talk = talkOf(talkId); return talk?.fresh === true && talk.state === 'dropped' }, () => undo(talkId))
}

/** 撤回一段或其中一条。手改过的先说明，force 才撤。 */
export async function undo(talkId: string, n?: number, force = false): Promise<boolean> {
  const out = await attempt('talk.undo', { talkId, ...(n === undefined ? {} : { n }), ...(force ? { force } : {}) })
  if (out === null) return false
  refuse(talkId, { n: n ?? null, rows: out.refused, ...(out.failed === undefined ? {} : { failed: out.failed }) })
  if (out.refused.length > 0) {
    set(s => ({ shown: { ...s.shown, [talkId]: true } }))
    return false
  }
  if (out.reopened) open(out.talkId)
  return true
}
/** 记下撤不了的；没有撤不了的就收起说明。 */
function refuse(key: string, what: Refusal): void {
  if (what.rows.length === 0 && (what.failed ?? []).length === 0) keepWritten(key)
  else set(s => ({ refused: { ...s.refused, [key]: what } }))
}
/** 「留着」：收起撤不了的说明。 */
export function keepWritten(key: string): void {
  if (get().refused[key] === undefined) return
  set((s) => {
    const { [key]: _gone, ...refused } = s.refused
    return { refused }
  })
}

/** 在对话和收尾里做成的事，按先后：⌘Z 从最近的一件撤起，和手动操作（提示气泡里的撤销）比时刻。框里打过字，⌘Z 就归文字，全部不算。 */
let dids: { at: number; valid: () => boolean; undo: () => Promise<unknown> }[] = []
function did(valid: () => boolean, undoIt: () => Promise<unknown>): void {
  dids.push({ at: hooks.env().now, valid, undo: undoIt })
  if (get().typed) set({ typed: false })
}
function didWrite(talkId: string): void { did(() => keyUndoes(get(), talkOf(talkId)), () => undo(talkId)) }
/** 刚写入的这一段能不能用 ⌘Z 撤：正在商量别的一段时，⌘Z 不去动已经写入的；只记下的随时能撤。 */
const keyUndoes = (s: AgentState, talk: Talk | null): boolean => talk !== null && talk.fresh && talk.state === 'written' && (s.openId === null || talk.kind === 'note')
/** 「撤回」旁边写不写 ⌘Z。 */
export const useUndoKey = (talk: Talk): boolean => useAgent(s => !s.typed && keyUndoes(s, talk))
/** 现在按 ⌘Z 该撤的那一件；已经用别的办法撤了的跳过。 */
export function lastDid(): { at: number; undo: () => Promise<unknown> } | null {
  dids = dids.filter(one => one.valid())
  return dids.at(-1) ?? null
}

// ───────────────────────────── 展开、放下 ─────────────────────────────

/** 在别的页面上：展开的一段就地浮出来，不把人带走。 */
const elsewhere = (): boolean => document.querySelector('.db-home') === null
function open(talkId: string, date = get().viewDate ?? today()): void {
  if (get().openId !== talkId) tell({ opened: talkId })
  keep(OPEN_KEY, talkId)
  set((s) => {
    const { [talkId]: _gone, ...shown } = s.shown
    return {
      openId: talkId, here: { talkId, date }, nag: false, editing: null, shown, floatOpen: elsewhere(), stick: s.stick + 1,
      wrapOpen: false, wrapNext: s.wrapOpen || (s.wrapNext && s.openId === talkId),
    }
  })
  focusSoon()
}

/** 当前这段折起，输入框回到「现在」。浮窗跟着收起，除非接着就要在那里说新的。 */
function fold(focus = true, keepFloat = false): void {
  const { openId, floatOpen } = get()
  if (openId !== null) tell({ folded: openId })
  keep(OPEN_KEY, null)
  set({ openId: null, nag: false, editing: null, hot: null, floatOpen: keepFloat && floatOpen, wrapNext: false })
  if (focus) focusSoon()
}
/** Esc：这一段折起来，只是不占地方。没确认的虚线留在日历上，下一句还是接着说它（主进程定：没确认的预览只有一份）。 */
export function park(): void { if (get().openId !== null) fold() }
/** 「新对话」：它不再记得前面聊过的。记录、没确认的预览都不动。 */
export async function newChat(): Promise<void> {
  const chat = await attempt('talk.chat', { action: 'new' })
  if (chat === null) return
  const open = talkOf(get().openId)
  set({ chat, aloud: tTalk(hooks.env().locale, 'talk.box.newDone') })
  // 一问一答的折起来，换成新的框，框里写了一半的字跟过去；浮窗还开着。没确认的预览不折
  if (open !== null && !isLive(open)) {
    fold(false, true)
    moveHalf(open.id)
  }
  focusSoon()
}
/** 点错了：说下一句之前接回刚才的那个。 */
export async function sameChat(): Promise<void> {
  const chat = await attempt('talk.chat', { action: 'back' })
  if (chat === null) return
  set({ chat, aloud: tTalk(hooks.env().locale, 'talk.box.sameDone') })
  focusSoon()
}
/** Esc、［先放着］：放下这一段。在小窗里是连窗口一起收起，它还在回话的话让它做完。 */
export function leave(): void { if (hooks.leave !== undefined) hooks.leave(); else park() }

/** 过了零点：在今天的页里商量着的那段跟到新的一天，不从眼前消失。它仍算昨天说的，接着说一句才算今天的（主进程定）。 */
export function carryOver(from: string, to: string): void {
  // 哪些段算过夜的、昨天没确认的有哪几段，都是主进程按新的一天算的
  refreshSoon(true)
  set((s) => {
    const talk = talkOf(s.openId)
    return talk !== null && placeOf(s, talk) === from ? { here: { talkId: talk.id, date: to } } : {}
  })
}
/** 正在商量的那段搬到今天的页里接着说（⌃⌥O 从别的日子的页过来）。 */
export function bringToday(): void { set(s => (s.openId === null ? {} : { here: { talkId: s.openId, date: today() } })) }

/** 接着商量放着的一段：在它那天的页里展开，程序先核对一遍。带 items 是把没写的那几条一起重新提出来。 */
export async function resume(talkId: string, items: readonly number[] = []): Promise<void> {
  let talk = await attempt('talk.reopen', { talkId, ...(items[0] === undefined ? {} : { n: items[0] }) })
  for (const n of items.slice(1)) talk = (talk === null ? null : await attempt('talk.reopen', { talkId, n })) ?? talk
  if (talk === null) return
  onTalk(talk)
  // 就在眼前这一页里放着的，原地接着商量
  const { here, viewDate } = get(), inPlace = here?.talkId === talkId && here.date === (viewDate ?? today())
  open(talkId, inPlace ? here.date : talk.date)
  if (!elsewhere() && !inPlace) openDay(talk.date)
}
/** 点开看记录，再点收起。 */
export function toggleShown(talkId: string): void {
  set((s) => {
    const { [talkId]: was, ...rest } = s.shown
    return { shown: was === undefined ? { ...rest, [talkId]: true } : rest }
  })
}
/** 翻到那天、点开这一段、滚到眼前、闪一下。没确认的直接接着商量。 */
export function showTalk(talkId: string, date?: string): void {
  const talk = talkOf(talkId)
  if (talk !== null && talk.id === get().openId) {
    // 正在商量的画在最底下
    openDay(placeOf(get(), talk))
    openWrap(false)
    restick()
    flash(talkId)
    return
  }
  if (talk !== null && isLive(talk)) {
    quiet(resume(talkId))
    return
  }
  set(s => ({ shown: { ...s.shown, [talkId]: true } }))
  seekTalk(talkId, talk?.date ?? date ?? today())
}
/** 到那天的页，把这一段滚到眼前，闪一下。 */
export function seekTalk(talkId: string, date: LocalDate): void {
  openWrap(false)
  set({ seek: { talkId, date } })
  openDay(date)
  flash(talkId)
}
/** 滚到了。 */
export function sought(): void { if (get().seek !== null) set({ seek: null }) }

// ───────────────────────────── 界面状态 ─────────────────────────────

export function setDraft(key: string, text: string): void {
  if (draftOf(key) === text) return
  // 打过字，⌘Z 就归文字
  if (text !== '') dids = []
  set((s) => {
    const { [key]: _gone, ...rest } = s.drafts
    return { drafts: text === '' ? rest : { ...rest, [key]: text }, nag: false, typed: s.typed || text !== '' }
  })
  keep(DRAFT_KEY, get().drafts)
  if (key !== NEW) tell({ key, text })
}
const lines = (...parts: string[]): string => parts.filter(text => text.trim() !== '').join('\n')
/** 这个框还在不在；段已经定了、收走了，就是「现在」的新框。 */
function boxOf(key: string): string {
  const talk = talkOf(key)
  return key === NEW || talk === null || settled(talk) ? NEW : key
}
/** 退回来的话放回框里。等的时候又打了字就接在它后面，哪一句都不丢（红线 1）。 */
function giveBack(key: string, text: string): void {
  const box = boxOf(key)
  setDraft(box, lines(text, draftOf(box)))
}
/** 这一段没有输入框了：它的半句接到新的框里，不留在看不见的地方。 */
function moveHalf(talkId: string): void {
  const half = draftOf(talkId)
  if (half === '') return
  setDraft(talkId, '')
  setDraft(NEW, lines(draftOf(NEW), half))
}
export function setHot(talkId: string | null, n = 0): void {
  const { hot } = get()
  if (talkId === null ? hot !== null : hot?.talkId !== talkId || hot.n !== n) set({ hot: talkId === null ? null : { talkId, n } })
}
export function startEdit(talkId: string, n: number, field: 'when' | 'title'): void { set({ editing: { talkId, n, field } }) }
export function endEdit(): void { if (get().editing !== null) set({ editing: null }) }

/** 换掉指着的东西；同一种只留一个。 */
export function pointAt(...items: Pointed[]): void {
  set(s => ({ focus: [...s.focus.filter(old => old.kind === 'day' && !items.some(item => item.kind === 'day')), ...items] }))
}
export function unpoint(item: Pointed): void { set(s => ({ focus: s.focus.filter(old => old !== item) })) }

/** 聚光：这些对象保持原色，日历上其余的淡下去。 */
export function setSpotlight(ids: readonly string[], talkId: string | null = null): void {
  set({ spotlight: ids.length === 0 ? null : { ids, talkId } })
}
export function closeSpotlight(): void { if (get().spotlight !== null) set({ spotlight: null }) }

let flashes = 0
/** 让一个对象闪一下，两秒多后自己停。 */
export function flash(id: string): void {
  const n = ++flashes
  set(s => ({ flash: { ...s.flash, [id]: n } }))
  setTimeout(() => {
    if (get().flash[id] !== n) return
    set((s) => {
      const { [id]: _gone, ...rest } = s.flash
      return { flash: rest }
    })
  }, 2600)
}

let visits = 0
/** 翻到那天的页，在哪一页都行。 */
export function openDay(date: string): void { set({ visit: { date, seq: ++visits } }) }
/** 首页翻到了哪天；离开时是 null。不是今天时，这一天成为输入框里的标签。 */
export function viewing(date: string | null): void {
  const now = today()
  const to = date === now ? null : date
  // 指着的是别的日子的一段时间：翻走就去掉，不然框里同时写着「今天 13:55–15:00」和「昨天」
  const here = (item: Pointed): boolean => item.kind !== 'day' && (date === null || item.kind !== 'range' || localDateOf(item.startAt, hooks.env().tz) === date)
  set(s => ({
    viewDate: to, focus: [...s.focus.filter(here), ...(to === null ? [] : [dayPointed(to)])],
    // 又翻去了别的日子：不再等着滚到那一段
    seek: s.seek?.date === (date ?? now) ? s.seek : null,
  }))
}
export function openWrap(on = true): void { set({ wrapOpen: on }) }
export async function wrapAct(date: LocalDate, itemId: string, action: TalkWrapAction | 'undo', force = false): Promise<void> {
  const out = await attempt('talk.wrap', { date, itemId, action, ...(force ? { force } : {}) })
  if (out === null) return
  const { refused = [], ...day } = out
  if (action !== 'undo') did(() => get().days[date]?.wrap.done.some(one => one.itemId === itemId) === true, () => wrapAct(date, itemId, 'undo'))
  set(s => ({ days: { ...s.days, [date]: day } }))
  refuse(wrapKey(date, itemId), { n: null, rows: refused })
}

/** 块、任务、专注、想法是哪一段商量的；没有是 null。 */
export function useOrigin(objectId: string | null): Origin | null {
  const talks = useAgent(s => s.talks)
  const [found, setFound] = useState<{ id: string; origin: Origin | null } | null>(null)
  useEffect(() => {
    if (objectId === null) return undefined
    let live = true
    call('talk.origin', { objectId }).then((origin) => { if (live) setFound({ id: objectId, origin }) }, () => {})
    return () => { live = false }
  }, [objectId, talks])
  return found !== null && found.id === objectId ? found.origin : null
}

// ───────────────────────────── 输入框和「指着」的候选 ─────────────────────────────

const usable = (element: HTMLElement): boolean => element.isConnected && element.getClientRects().length > 0 && element.closest('[inert]') === null
const composerOf = (): HTMLTextAreaElement | null => [...document.querySelectorAll<HTMLTextAreaElement>('.db-tk-composer textarea')].find(usable) ?? null

/** 换位置之后把光标放回输入框；不滚动，输入框的位置是固定的。正在别的格子里改字时不抢。 */
function focusSoon(): void {
  setTimeout(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('[data-tk-edit], .db-popover, [aria-modal="true"]') !== null) return
    const input = composerOf()
    if (input === null || input === active) return
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }, 0)
}
/** ⌘J：聚焦看得见的输入框；没有（别的页面、开着对话框）就在底部呼出一个。 */
export function focusComposer(): void {
  const input = composerOf()
  if (input === null) {
    if (elsewhere()) set({ floatOpen: true })
    focusSoon()
    return
  }
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
  // 浮窗、小窗里它在段尾，可能滚出去了；首页的一直在眼前
  input.closest('.db-tk-foot')?.scrollIntoView({ block: 'nearest' })
}
export function closeFloat(): void { set({ floatOpen: false }) }

/** 「指着」的候选：选中的块、拖出的一段时间。只登记，不出现在界面上；按 ⌘J 才带进输入框。 */
const hints = new Map<string, Pointed>()
function setHint(source: string, item: Pointed | null): void {
  hints.delete(source)
  if (item !== null) hints.set(source, item)
}
export const currentHint = (): Pointed | null => [...hints.values()].at(-1) ?? null
/** 组件挂着时登记一个候选。 */
export function useHint(source: string, item: Pointed | null): void {
  const key = JSON.stringify(item)
  useEffect(() => {
    setHint(source, item)
    return () => { setHint(source, null) }
  }, [source, key])
}

/** 一段日子换成毫秒（聚光时把专注换成日历上的条）。 */
export function spanOf(from: LocalDate, to: LocalDate): { from: number; to: number } {
  const { start, end } = dayRange(from, to, hooks.env().tz)
  return { from: start, to: end }
}
