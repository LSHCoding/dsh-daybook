// 日子、时段、预览的一条、按钮、问题怎么说。主进程只给结构化的数据（shared/talk.ts），中英文的句子都在这里拼，字在 i18n/talk.ts。
// 纯函数，不碰 store，不碰 DOM。第一个参数是语言，和 format.ts 一样；要用到时区、今天、现在的，合成一个 Env。

import type { TalkDiffer, TalkDue, TalkGap, TalkItemValues, TalkOffer, TalkQuestion, TalkResult, TalkTarget, TalkUndone } from '../../../shared/talk.ts'
import { weekdayName } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { pluralTalkKey, tTalk, type TalkKey, type TalkPluralBase } from '../../../shared/i18n/talk.ts'
import { tUi } from '../../../shared/i18n/ui.ts'
import { addDays, diffDays, formatLocalTime, localDateMinutesToEpoch, localDateOf, startOfWeek, weekdayOf } from '../../../shared/time.ts'
import type { AgentPrefs, AppStatus, HostView, LocalDate, ModelNow } from '../../../shared/types.ts'
import { aiAvailability, chosenName, sourceName } from '../ai.ts'
import { endTimeText, timeRange } from '../format.ts'
import { describeError } from '../i18n.ts'
import type { AgentOff, Item, Message, Pointed, Preview, Talk } from './types.ts'

const MIN = 60_000

export interface Env { locale: Locale; tz: string; now: number }
const todayOf = (env: Env): LocalDate => localDateOf(env.now, env.tz)

function many(locale: Locale, key: TalkPluralBase, count: number, vars: Record<string, string | number> = {}): string {
  return tTalk(locale, pluralTalkKey(locale, key, count), { count, ...vars })
}
/** 并列的几样：「a、b」「a, b」。 */
const listOf = (locale: Locale, parts: readonly string[]): string => parts.filter(part => part !== '').join(tTalk(locale, 'talk.sep.list'))
/** 几个短句接起来：「a，b」「a, b」。 */
const clauses = (locale: Locale, parts: readonly string[]): string => parts.filter(part => part !== '').join(tTalk(locale, 'talk.sep.clause'))
const sentences = (locale: Locale, parts: readonly string[]): string => parts.filter(part => part !== '').join(tTalk(locale, 'talk.sep.sentence'))
/** 英文放在一行开头时大写第一个字母；中文原样。 */
export const capital = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1)
/** 中文后面接数字时空一格：「含 12 月 30 日」，接汉字不空：「含周五」。英文的空格写在文案里。 */
const spaced = (locale: Locale, text: string): string => (locale === 'zh' && /^\d/.test(text) ? ` ${text}` : text)
/** 接在汉字中间：两边是数字的一边空一格，「改到 15:00 吗」「改到明天吗」。 */
export const between = (locale: Locale, text: string): string => (locale === 'zh' ? `${spaced(locale, text)}${/\d$/.test(text) ? ' ' : ''}` : text)

/** 标题夹在句子里要加引号，不然和前后的字连成一片：「和「审稿：检索评测」重叠」。 */
const quoted = (locale: Locale, title: string): string => tTalk(locale, 'talk.quoted', { title })

/** 「第 1、2 条」「items 1 and 2」。 */
export function nth(locale: Locale, ns: readonly number[]): string {
  const last = ns.at(-1)
  const list = locale === 'en' && ns.length > 1 ? `${ns.slice(0, -1).join(', ')} and ${last}` : ns.join('、')
  return tTalk(locale, pluralTalkKey(locale, 'talk.nth', ns.length), { list })
}

// ───────────────────────────── 日子 ─────────────────────────────

const NEAR: Record<Locale, Partial<Record<number, TalkKey>>> = {
  zh: { [-2]: 'talk.day.before', [-1]: 'talk.day.yesterday', 0: 'talk.day.today', 1: 'talk.day.tomorrow', 2: 'talk.day.after' },
  // the day before yesterday 太长，英文直接叫星期几
  en: { [-1]: 'talk.day.yesterday', 0: 'talk.day.today', 1: 'talk.day.tomorrow' },
}
/** 是不是「今天」「昨天」这种近的叫法：页头要另写日期。 */
export const isNear = (locale: Locale, date: LocalDate, today: LocalDate): boolean => NEAR[locale][diffDays(today, date)] !== undefined

/** 「12 月 30 日」「Dec 30」。 */
export function monthDay(locale: Locale, date: LocalDate): string {
  const month = locale === 'zh' ? String(Number(date.slice(5, 7))) : new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`))
  return tTalk(locale, 'talk.day.monthDay', { month, day: Number(date.slice(8)) })
}

/** 日子的叫法：今天、明天、周五、下周二、12 月 30 日。英文是句中的写法（tomorrow），放在行首用 capital。 */
export function dayWord(locale: Locale, date: LocalDate, today: LocalDate): string {
  const near = NEAR[locale][diffDays(today, date)]
  if (near !== undefined) return tTalk(locale, near)
  const lastWeek = startOfWeek(date, 1) === addDays(startOfWeek(today, 1), -7)
  return lastWeek ? tTalk(locale, 'talk.day.lastWeek', { name: weekday(locale, date) }) : dateWord(locale, date, today)
}

/** 截止、挪到哪天、按钮里含哪天：「周五」「下周二」「12 月 30 日」。不叫今天明天，和预览里写全的日期对得上，过几天再看也对。 */
export function dateWord(locale: Locale, date: LocalDate, today: LocalDate): string {
  const week = diffDays(startOfWeek(today, 1), startOfWeek(date, 1)) / 7
  if (week === 0) return weekday(locale, date)
  return week === 1 ? tTalk(locale, 'talk.day.nextWeek', { name: weekday(locale, date) }) : monthDay(locale, date)
}

/** 「周四」；不叫今天明天。 */
export const weekday = (locale: Locale, date: LocalDate): string => weekdayName(locale, weekdayOf(date))
/** 「12-23 周三」：预览的组头。日期写错最难发现，所以写全。 */
export const dateHead = (locale: Locale, date: LocalDate): string => `${date.slice(5)} ${weekday(locale, date)}`

/** 记录和预览里别的日子的叫法：「周五」，不在同一周写「12-30 周三」。不用今天明天，几天后读也对。 */
export function dayTag(locale: Locale, date: LocalDate, near: LocalDate): string {
  return startOfWeek(date, 1) === startOfWeek(near, 1) ? weekday(locale, date) : dateHead(locale, date)
}
/** 几天写成一句：「周四、周五」。 */
export function daysWord(locale: Locale, dates: readonly LocalDate[], today: LocalDate): string {
  return listOf(locale, dates.map(date => dayTag(locale, date, today)))
}

/** 「今天 09:00–10:30」；在 page 这天的页里，这天的事不写日子。 */
export function whenWord(locale: Locale, startAt: number, endAt: number, tz: string, today: LocalDate, page?: LocalDate): string {
  const range = timeRange(startAt, endAt, tz)
  const date = localDateOf(startAt, tz)
  return range.includes(' ') || date === page ? range : `${dayWord(locale, date, today)} ${range}`
}
export { addDays, endTimeText }

export const rangePointed = (startAt: number, endAt: number): Pointed => ({ kind: 'range', startAt, endAt })
export const dayPointed = (date: LocalDate): Pointed => ({ kind: 'day', date })
/** 标签上的字。 */
export function pointWord(env: Env, item: Pointed): string {
  if (item.kind === 'range') return capital(whenWord(env.locale, item.startAt, item.endAt, env.tz, todayOf(env)))
  return item.kind === 'day' ? capital(dayWord(env.locale, item.date, todayOf(env))) : item.label
}

/** 「周五 18:00」；没有钟点只写日子。 */
export const dueWord = (locale: Locale, due: TalkDue, today: LocalDate): string => `${dateWord(locale, due.date, today)}${due.time === null ? '' : ` ${due.time}`}`
/** 一段的结束当截止怎么写：恰好 24:00 时只写那一天。 */
export function endDue(endAt: number, tz: string): TalkDue {
  const time = formatLocalTime(endAt, tz), date = localDateOf(endAt, tz)
  return time === '00:00' ? { date: addDays(date, -1), time: null } : { date, time }
}
export function sameDue(a: TalkDue | null | undefined, b: TalkDue | null | undefined): boolean {
  return (a?.date ?? null) === (b?.date ?? null) && (a?.time ?? null) === (b?.time ?? null)
}

// ───────────────────────────── 预览 ─────────────────────────────

export const lastPreview = (talk: Talk): Preview | null => talk.previews.at(-1) ?? null
/** 还能写入的预览；没有是 null。 */
export const livePreview = (talk: Talk): Preview | null => (talk.live ? lastPreview(talk) : null)
/** 有东西等确认。 */
export const isLive = (talk: Talk): boolean => talk.live && (lastPreview(talk)?.items.length ?? 0) > 0

/** 这一条排在哪天；没有时段（未安排、想法、规则）是 null，截止日不算。 */
export const dateOf = (item: Item, tz: string): LocalDate | null => (item.startAt === undefined ? null : localDateOf(item.startAt, tz))

const PLACED = new Set<Item['kind']>(['task_block', 'routine', 'focus', 'move'])
/** 在日历上画成一块的。 */
export const isPlaced = (item: Item): boolean => PLACED.has(item.kind) && item.startAt !== undefined

/** 此刻还不能写的：没结束的专注。 */
export const isWaiting = (item: Item, now: number): boolean => item.waitUntil !== undefined && item.waitUntil > now

/** 改任务、改日常块动了哪几样，照固定的先后。没有旧值可比的预计时长看它自己有没有。 */
function editedFields(item: Item): TalkKey[] {
  const { was } = item
  const out: TalkKey[] = []
  if (was?.title !== undefined) out.push('talk.field.title')
  if (was?.due !== undefined || (item.kind === 'edit_task' && item.due !== undefined)) out.push('talk.field.due')
  if (was?.project !== undefined) out.push('talk.field.project')
  if (item.kind === 'edit_task' && item.estimateMinutes !== undefined) out.push('talk.field.estimate')
  return out
}
function editWord(locale: Locale, item: Item): string {
  const fields = editedFields(item)
  if (fields.length === 1 && fields[0] === 'talk.field.due' && item.due === null) return tTalk(locale, 'talk.how.noDue')
  return tTalk(locale, 'talk.how.edit', { fields: listOf(locale, fields.map(key => tTalk(locale, key))) })
}

const STATUS: Record<'todo' | 'doing' | 'done', TalkKey> = { todo: 'talk.how.todo', doing: 'talk.how.doing', done: 'talk.how.done' }

/** 写入方式，照实际会做的事说：「时间块（新建任务并标为完成）」「改时间」。 */
export function howWord(locale: Locale, item: Item): string {
  const t = (key: TalkKey, vars?: Record<string, string | number>): string => tTalk(locale, key, vars)
  switch (item.kind) {
    case 'task': return t('talk.how.task')
    case 'task_block':
      if (item.sameAs !== undefined) return t('talk.how.block.same', { n: item.sameAs })
      if (item.taskId !== undefined) return t(item.reopen === true ? 'talk.how.block.reopen' : 'talk.how.block.existing')
      return t(item.done === true ? 'talk.how.block.newDone' : 'talk.how.block.new')
    case 'routine': return t('talk.how.routine')
    case 'focus': return t(item.taskId !== undefined ? 'talk.how.focus.existing' : item.project !== null ? 'talk.how.focus.new' : 'talk.how.focus.none')
    case 'move': return t('talk.how.move')
    case 'status': return t(STATUS[item.status ?? 'done'])
    case 'edit_task': return item.archived === undefined ? editWord(locale, item) : t(item.archived ? 'talk.how.archive' : 'talk.how.unarchive')
    case 'edit_routine': return editWord(locale, item)
    case 'note': return t('talk.how.note', { target: targetWord(locale, item.target) })
    case 'rule': return t('talk.kind.rule')
  }
}
/** 上一版的写入方式；和现在一样时是 null。 */
export function oldHow(locale: Locale, item: Item): string | null {
  if (item.changed === undefined || item.kind === 'note') return null
  const { kind = item.kind, done, status = item.status } = item.changed
  const { done: _done, status: _status, ...rest } = item
  const was = 'done' in item.changed ? done : item.done
  const before: Item = { ...rest, kind, ...(was === undefined ? {} : { done: was }), ...(status === undefined ? {} : { status }) }
  const old = howWord(locale, before)
  return old === howWord(locale, item) ? null : old
}

/** 记在哪：收件箱、项目名、任务名。 */
export const targetWord = (locale: Locale, target: TalkTarget | undefined): string => (target === undefined || target.kind === 'inbox' || target.title === '' ? tTalk(locale, 'talk.inbox') : target.title)

export const isArchive = (item: Item): boolean => item.kind === 'edit_task' && item.archived === true
/** 日历上打虚线勾的。 */
export const isComplete = (item: Item): boolean => item.kind === 'status' && item.status === 'done'

/** 不给新时段的几种动作怎么叫：「归档」「标为完成」「改截止」；别的是 null。 */
export function actWord(locale: Locale, item: Item): string | null {
  if (item.kind === 'status') return tTalk(locale, item.status === 'done' ? 'talk.act.complete' : 'talk.act.status')
  if (item.kind !== 'edit_task' && item.kind !== 'edit_routine') return null
  if (item.archived !== undefined) return tTalk(locale, item.archived ? 'talk.act.archive' : 'talk.act.unarchive')
  // 时段那一格只放得下六个字
  return editedFields(item).length > (locale === 'zh' ? 2 : 1) ? tTalk(locale, 'talk.act.several') : editWord(locale, item)
}
/** 初始版本里每个规则文件管什么：设置的文件列表、改规则的预览都写它。用户自己加的没有说明，是 null。 */
const RULES: Readonly<Record<string, TalkKey>> = {
  'AGENTS.md': 'talk.rules.about.agents',
  'PRIORITIES.md': 'talk.rules.about.priorities',
  'references/daybook-conventions.md': 'talk.rules.about.conventions',
  'workflows/schedule.md': 'talk.rules.about.schedule',
  'workflows/time-record.md': 'talk.rules.about.timeRecord',
  'workflows/note.md': 'talk.rules.about.note',
  'workflows/next-action.md': 'talk.rules.about.nextAction',
}
export function ruleAbout(locale: Locale, file: string | undefined): string | null {
  const key = file === undefined ? undefined : RULES[file]
  return key === undefined ? null : tTalk(locale, key)
}
/** 没有时段的，时段那一格写什么：「想法」「改规则」「未安排」。 */
export const kindWord = (locale: Locale, item: Item): string => tTalk(locale, item.kind === 'note' ? 'talk.kind.note' : item.kind === 'rule' ? 'talk.kind.rule' : 'talk.kind.unplanned')

/** 截止怎么说：跟着时段一起挪的写「截止一起改到 16:00」，别的写「截止 周五」。同一个任务的几段，一样的截止只在第一段上写（由 dueShown 判断）。 */
export function dueLine(env: Env, item: Item, due: TalkDue): string {
  const { locale } = env
  if (item.dueFollows !== true) return tTalk(locale, 'talk.due.is', { due: dueWord(locale, due, todayOf(env)) })
  const near = due.date === dateOf(item, env.tz) && due.time !== null ? due.time : dueWord(locale, due, todayOf(env))
  return tTalk(locale, 'talk.due.follows', { due: near })
}
/** 要写出来的截止；没有是 null。 */
export function dueShown(item: Item, items: readonly Item[]): TalkDue | null {
  const { due } = item
  if (due === undefined || due === null) return null
  return item.sameAs !== undefined && sameDue(items.find(one => one.n === item.sameAs)?.due, due) ? null : due
}

/** 「2 条」「2 条和 1 条想法」。 */
function countOf(locale: Locale, items: readonly Item[]): string {
  const notes = items.filter(item => item.kind === 'note').length, rest = items.length - notes
  const a = rest > 0 ? many(locale, 'talk.count.items', rest) : '', b = notes > 0 ? many(locale, 'talk.count.notes', notes) : ''
  return a !== '' && b !== '' ? tTalk(locale, 'talk.and', { a, b }) : `${a}${b}`
}
export const countWord = (locale: Locale, preview: Preview): string => countOf(locale, preview.items)

/** 「12-23 周三 · 2 条」；两天写两个日子，再多写「12-28 周一 等 4 天 · 4 条」；都没有时段时只写几条。 */
export function headingWord(locale: Locale, preview: Preview, tz: string): string {
  const dates = [...new Set(preview.items.flatMap(item => dateOf(item, tz) ?? []))].toSorted()
  const first = dates[0]
  const when = first === undefined ? '' : dates.length > 2 ? tTalk(locale, 'talk.head.days', { day: dateHead(locale, first), count: dates.length }) : listOf(locale, dates.map(date => dateHead(locale, date)))
  return [when, many(locale, 'talk.count.items', preview.items.length)].filter(Boolean).join(' · ')
}

/** 「改了第 1 条，加了第 3 条」；第一版是空的，什么都没变写「和刚才一样」。 */
export function summaryWord(locale: Locale, { delta }: Preview): string {
  if (delta === null) return ''
  const part = (key: TalkKey, ns: readonly number[]): string => (ns.length === 0 ? '' : tTalk(locale, key, { items: nth(locale, ns) }))
  const text = clauses(locale, [part('talk.sum.changed', delta.changed), part('talk.sum.added', delta.added), part('talk.sum.removed', delta.removed)])
  return capital(text === '' ? tTalk(locale, 'talk.sum.same') : text)
}

/** 第一个要补的：按钮点了光标落到那一格。 */
export const gapOf = (preview: Preview): TalkGap | null => preview.missing[0] ?? null
const readyOf = (preview: Preview, now: number): Item[] => preview.items.filter(item => !isWaiting(item, now))
/** 此刻能不能写（还没算它是不是在干活）。 */
export const isReady = (preview: Preview, now: number): boolean => gapOf(preview) === null && readyOf(preview, now).length > 0

/**
 * 写入按钮上的字，数全内容：「写入 2 条和 1 条想法，含周五」；缺东西时写还差什么；全是同一种不带新时段的动作时就写那个动作（「归档 2 条」）。
 * 上一次没写成、剩下的写「再写 1 条」。
 */
export function buttonWord(env: Env, talk: Talk, preview: Preview): string {
  const { locale, tz, now } = env
  const t = (key: TalkKey, vars?: Record<string, string | number>): string => tTalk(locale, key, vars)
  if (preview.missing.length > 0) {
    const need = (what: TalkGap['what'], key: TalkKey): string => {
      const ns = preview.missing.filter(gap => gap.what === what).map(gap => gap.n)
      return ns.length === 0 ? '' : t(key, { items: nth(locale, ns) })
    }
    return t('talk.write.missing', { what: listOf(locale, [need('title', 'talk.write.missing.title'), need('duration', 'talk.write.missing.duration')]) })
  }
  const ready = readyOf(preview, now)
  if (ready.length === 0) return t('talk.write.waiting', { time: formatLocalTime(Math.min(...preview.items.map(item => item.waitUntil ?? 0)), tz) })
  // 还问着「截止一起改到……吗」就写：写进去的是现在的样子，截止不动，说在按钮上，免得以为这一下是「同意」
  if (talk.question?.kind === 'late') return many(locale, 'talk.write.dueStays', ready.length)
  const again = ready.some(item => item.failed !== undefined)
  const act = actWord(locale, ready[0] as Item)
  if (act !== null && !again && ready.every(item => actWord(locale, item) === act)) return ready.length === 1 ? act : many(locale, 'talk.write.acts', ready.length, { act })
  const files = ready.filter(item => item.kind === 'rule'), plain = ready.filter(item => item.kind !== 'rule')
  if (plain.length === 0) return t('talk.kind.rule')
  const today = todayOf(env)
  const other = [...new Set(ready.flatMap(item => dateOf(item, tz) ?? []))].filter(date => date !== today).toSorted()
  const days = other.map(date => dateWord(locale, date, today))
  const named = days.slice(0, 3)
  // 按钮放不下时不念日子
  const long = locale === 'zh' ? listOf(locale, named).length > 5 : named.length > 1
  // 英文后面还有话时只写数目：和「Later」「Never mind」要排在一行里
  const what = locale === 'en' && files.length + named.length > 0 ? String(plain.length) : countOf(locale, plain)
  return [
    t(again ? 'talk.write.again' : 'talk.write.do', { what }),
    files.length > 0 ? t('talk.write.rules') : '',
    named.length === 0 ? '' : long ? t('talk.write.otherDays') : t('talk.write.days', { days: spaced(locale, listOf(locale, named)) }),
  ].join('')
}

/** 「已写入 2 条」；只改了规则时照实说。 */
export function wroteWord(locale: Locale, talk: Talk): string {
  if (talk.changedCount !== undefined) return many(locale, 'talk.wrote.changed', talk.changedCount)
  const rest = talk.results.filter(row => !row.undone && row.kind !== 'rule')
  return rest.length > 0 ? many(locale, 'talk.wrote', rest.length) : tTalk(locale, 'talk.wrote.rules')
}

/** 没说完的一段现在怎么样了：「2 条还没确认」「在看今天的日程」「有个问题等你回答」；说完了是 null。 */
export function pendingWord(locale: Locale, talk: Talk): string | null {
  if (talk.busy !== null) return stepWord(locale, talk.busy.step)
  if (talk.expired || talk.state !== 'talking') return null
  if (isLive(talk)) return many(locale, 'talk.pending.items', lastPreview(talk)?.items.length ?? 0)
  return talk.question === null ? null : tTalk(locale, 'talk.pending.question')
}
/** 它在干什么。 */
export const stepWord = (locale: Locale, step: NonNullable<Talk['busy']>['step']): string => tTalk(locale, `talk.step.${step}`)

/** 这一段叫什么，给「上一段：…」「昨天有 1 段没确认」用：第一条的标题，不是那天的带上日子；没有条目就是你的第一句。 */
export function labelWord(locale: Locale, talk: Talk, tz: string, today: LocalDate): string {
  const first = talk.live ? lastPreview(talk)?.items[0] : talk.results[0] ?? lastPreview(talk)?.items[0]
  if (first === undefined) return (talk.messages[0]?.text ?? '').slice(0, 40)
  const date = first.startAt === undefined ? null : localDateOf(first.startAt, tz)
  return `${date === null || date === talk.date ? '' : `${capital(dateWord(locale, date, today))} `}${first.kind === 'note' ? first.body ?? first.title : first.title}`.slice(0, 40)
}

// ───────────────────────────── 重叠、晚于截止、和刚才不一样 ─────────────────────────────

/** 第 n 条下面那一行：「14:00–14:30 和第 1 条重叠；晚于截止（周一）」；没有是 null。 */
export function warnWord(env: Env, preview: Preview, n: number): string | null {
  const { locale, tz } = env
  const hits = preview.overlaps.filter(row => row.n === n), late = preview.late.find(row => row.n === n)
  const parts: string[] = []
  if (hits.length > 0) {
    const list = listOf(locale, hits.slice(0, 3).map(({ startAt, endAt, with: other }) => tTalk(locale, 'talk.overlap.part', {
      range: timeRange(startAt, endAt, tz),
      who: 'n' in other ? nth(locale, [other.n]) : other.pending ? tTalk(locale, 'talk.overlap.pending', { title: quoted(locale, other.title) }) : quoted(locale, other.title),
    })))
    parts.push(hits.length > 3 ? tTalk(locale, 'talk.overlap.more', { list, count: hits.length }) : tTalk(locale, 'talk.overlap', { list }))
  }
  if (late !== undefined) parts.push(tTalk(locale, 'talk.late', { due: dueWord(locale, late.due, todayOf(env)) }))
  return parts.length === 0 ? null : capital(sentences(locale, parts))
}
/** 有重叠、晚于截止的有哪几条。 */
export const warnedItems = (preview: Preview): number[] => [...new Set([...preview.overlaps, ...preview.late].map(row => row.n))]
/** 多过三条时收成一行：「8 条和已有安排重叠」；也有别的毛病时说「8 条有重叠或晚于截止」。 */
export function pileWord(locale: Locale, preview: Preview): string {
  const own = preview.overlaps.some(row => 'n' in row.with)
  return many(locale, preview.late.length > 0 ? 'talk.pile.late' : own ? 'talk.pile.own' : 'talk.pile.plans', warnedItems(preview).length)
}

/** 写之前重查，和你看到的不一样：为什么。 */
export function differWord(locale: Locale, { reason, startAt, endAt }: TalkDiffer, tz: string): string {
  if (reason === 'moved' && startAt !== undefined && endAt !== undefined) return tTalk(locale, 'talk.differ.movedTo', { range: timeRange(startAt, endAt, tz) })
  return tTalk(locale, `talk.differ.${reason}`)
}
/** 撤不了的：手动改过什么。 */
export function refusedWord(env: Env, rows: TalkUndone['refused']): string {
  const { locale, tz } = env
  return sentences(locale, rows.slice(0, 3).map(({ title, reason, startAt, endAt }) => (reason === 'moved' && startAt !== undefined && endAt !== undefined
    ? tTalk(locale, 'talk.refused.movedTo', { title, when: spaced(locale, whenWord(locale, startAt, endAt, tz, todayOf(env))) })
    : tTalk(locale, `talk.refused.${reason}`, { title }))))
}

// ───────────────────────────── 问题、按钮、结果 ─────────────────────────────

export interface AskedOption { id: string; label: string; detail?: string }
export interface Asked { text: string; items: number[]; options: AskedOption[] }

const LENGTHS: Record<number, TalkKey> = { 30: 'talk.length.30', 60: 'talk.length.60', 90: 'talk.length.90' }
/** 要你回答的一句和选项。model 是它自己的话，原样；别的由程序问，在这里拼。 */
export function askedWord(env: Env, talk: Talk, question: TalkQuestion): Asked {
  const { locale, tz } = env
  const t = (key: TalkKey, vars?: Record<string, string | number>): string => tTalk(locale, key, vars)
  const itemOf = (n: number): Item | undefined => lastPreview(talk)?.items.find(item => item.n === n)
  // 还没有标题的说「第 1 条」，不加引号
  const askedTitle = (items: readonly number[]): string => {
    const title = itemOf(items[0] ?? 0)?.title ?? ''
    return title === '' ? nth(locale, items) : quoted(locale, title)
  }
  switch (question.kind) {
    case 'model': return { text: question.text, items: [], options: question.options }
    case 'title': return { text: t('talk.ask.title', { items: nth(locale, question.items) }), items: question.items, options: [] }
    case 'duration': return {
      text: t('talk.ask.duration', { title: askedTitle(question.items) }),
      items: question.items,
      options: question.options.map(({ id, minutes }) => ({ id, label: LENGTHS[minutes] === undefined ? t('talk.length.minutes', { minutes }) : t(LENGTHS[minutes]) })),
    }
    case 'late': {
      const end = question.items.length === 1 ? itemOf(question.items[0] ?? 0)?.endAt : undefined
      const due = end === undefined ? null : dueWord(locale, endDue(end, tz), todayOf(env))
      return {
        text: due === null ? t('talk.ask.lateEach', { items: nth(locale, question.items) }) : t('talk.ask.late', { items: nth(locale, question.items), due: between(locale, due) }),
        items: question.items,
        options: question.options.map(({ id, move }) => ({ id, label: !move ? t('talk.ask.late.keep') : due === null ? t('talk.ask.late.moveEach') : t('talk.ask.late.move', { due: spaced(locale, due) }) })),
      }
    }
    case 'undo': return {
      text: t('talk.ask.undo', { why: refusedWord(env, question.refused) }),
      items: [],
      options: question.options.map(({ id, force }) => ({ id, label: t(force ? 'talk.rec.forceUndo' : 'talk.rec.keep') })),
    }
    case 'which-talk': return { text: t('talk.ask.whichTalk'), items: [], options: question.options.map(({ id, label }) => ({ id, label })) }
  }
}

/** 删掉、开始专注：「14:00–15:00　睡觉」。 */
export function offerWord({ locale, tz, now }: Env, { startAt, endAt, title }: TalkOffer): string {
  return startAt === undefined || endAt === undefined ? title : `${capital(whenWord(locale, startAt, endAt, tz, localDateOf(now, tz), localDateOf(now, tz)))}　${title}`
}

/** 写入以后变成什么样了：「后来挪到周四 10:00」「后来删了」；没变是 null。 */
export function laterWord(env: Env, row: Pick<TalkResult, 'later' | 'startAt'>): string | null {
  const { locale, tz } = env
  if (row.later.length === 0) return null
  return clauses(locale, row.later.map((one) => {
    if (one.what !== 'moved') return tTalk(locale, `talk.later.${one.what}`)
    const date = localDateOf(one.startAt, tz)
    // 换了天只写哪天几点开始；同一天写新的时段，只改了结束说「改到」
    if (row.startAt === undefined || date !== localDateOf(row.startAt, tz)) return tTalk(locale, 'talk.later.moved', { when: spaced(locale, `${dateWord(locale, date, todayOf(env))} ${formatLocalTime(one.startAt, tz)}`) })
    return tTalk(locale, one.startAt === row.startAt ? 'talk.later.resized' : 'talk.later.moved', { when: spaced(locale, timeRange(one.startAt, one.endAt, tz)) })
  }))
}

/** 为什么说不了话。profile 是选定的那个的名字，只有它不在线时用得上。 */
export const offWord = (locale: Locale, off: AgentOff, profile: string): string => tTalk(locale, `talk.off.${off}`, { profile })

/** 一句话写在界面上的字：程序自己的回话（notice）正文是空的，由这里拼。 */
export function messageWord(locale: Locale, message: Message): string {
  const { notice } = message
  if (notice === undefined) return message.text
  return tTalk(locale, `talk.notice.${notice.kind}`, notice.kind === 'undone' ? { title: notice.title } : {})
}

/** 话会发给哪个 dsh；现在发不出去（只会存成想法）是 null，也就不用先问。 */
export function consentHost(status: AppStatus | null): HostView | null {
  const availability = aiAvailability(status)
  return availability.kind === 'ready' && availability.host.agentAvailable ? availability.host : null
}
/** 第一次说给 Agent 之前要看过的：发到哪个 profile 的哪个模型，除了这句话还会带上什么。 */
export const firstSayWord = (locale: Locale, host: HostView, model: ModelNow | null, visibility: AgentPrefs['visibility']): string =>
  tTalk(locale, visibility === 'basic' ? 'talk.first.basic' : 'talk.first.full', { profile: host.profile, model: chosenName((key, vars) => tUi(locale, key, vars), model, host) })

/** 没回应、出错。没人回话的（超时、内部错误）只说没有回应，别的带上原因。 */
export function problemWord(locale: Locale, problem: NonNullable<Talk['problem']>, off: AgentOff | null, profile = ''): string {
  if (problem.kind === 'offline') return tTalk(locale, 'talk.problem.offline', { why: offWord(locale, off ?? 'offline', profile) })
  if (problem.kind === 'stopped') return tTalk(locale, 'talk.problem.stopped')
  // 清单还没读到时只有 dsh 里的 ID，不写给人看
  if (problem.error.code === 'daybook/llm/auth' && problem.source !== undefined && problem.source.providerName !== problem.source.provider) {
    return tTalk(locale, 'talk.problem.auth', { source: sourceName((key, vars) => tUi(locale, key, vars), problem.source) })
  }
  const silent = problem.error.code === 'daybook/llm/timeout' || problem.error.code === 'daybook/internal' || problem.error.code === 'daybook/channel/timeout'
  return silent ? tTalk(locale, 'talk.problem.silent') : describeError(locale, problem.error)
}

/** 预览按天分组：有时段的按日子，没有的放最后。编号不动，组里照编号排。 */
export function groupItems(items: readonly Item[], tz: string): { date: LocalDate | null; items: Item[] }[] {
  const groups = new Map<LocalDate | null, Item[]>()
  for (const item of items.toSorted((a, b) => a.n - b.n)) {
    const date = dateOf(item, tz)
    groups.set(date, [...groups.get(date) ?? [], item])
  }
  const order = (a: LocalDate | null, b: LocalDate | null): number => (a === null ? 1 : b === null ? -1 : a.localeCompare(b))
  return [...groups].map(([date, list]) => ({ date, items: list })).sort((a, b) => order(a.date, b.date))
}

/** 这一条念出来：「第 1 条，睡觉，14:00 到 15:00」。 */
export function itemAloud(locale: Locale, item: Item, tz: string): string {
  const start = item.startAt === undefined ? '' : formatLocalTime(item.startAt, tz)
  const when = item.startAt === undefined ? '' : item.endAt === undefined ? tTalk(locale, 'talk.aloud.open', { start }) : tTalk(locale, 'talk.aloud.range', { start, end: formatLocalTime(item.endAt, tz) })
  return clauses(locale, [capital(nth(locale, [item.n])), item.kind === 'note' ? item.body ?? item.title : item.title, when])
}

/** 「收个尾」是页面上已有的入口：说出来就直接打开，不当成一件要记的事。 */
export const isWrapPhrase = (text: string): boolean => /^(?:收个?尾|收工)(?:一下|吧)?[。!！]?$|^wrap(?: things)? up[.!]?$/i.test(text.trim())

/** 上一版的旧值里有没有时段。 */
export function spanChanged(values: TalkItemValues | undefined): boolean {
  return values !== undefined && (values.startAt !== undefined || values.endAt !== undefined)
}

// ───────────────────────────── 键入的时段 ─────────────────────────────

const clean = (raw: string): string => raw.trim().toLowerCase()
  .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[：．。.]/g, ':').replace(/\s+/g, '')
function clock(text: string): number | null {
  const found = /^(\d{1,2})(?::?(\d{2}))?点?$/.exec(text) ?? /^(\d{1,2})点(半)$/.exec(text)
  if (found === null) return null
  const hour = Number(found[1]), minute = found[2] === '半' ? 30 : Number(found[2] ?? 0)
  return hour > 24 || minute > 59 || (hour === 24 && minute > 0) ? null : hour * 60 + minute
}
const HAN: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }
/** 「半小时」「1.5 小时」「一个半小时」「45 分钟」「1.5h」「1h 30m」「45 min」→ 分钟数。 */
function length(text: string): number | null {
  const plain = text.replace(/:/g, '.')
  if (/^半个?小时$/.test(plain)) return 30
  const hours = /^([\d.]+|[一两二三四五六])个?(半)?小时(半)?$/.exec(plain)
  if (hours !== null) return Math.round(((HAN[hours[1] ?? ''] ?? Number(hours[1])) + (hours[2] ?? hours[3] ? 0.5 : 0)) * 60)
  const minutes = /^(\d{1,3})(?:分钟?|m|mins?|minutes?)$/.exec(plain)
  if (minutes !== null) return Number(minutes[1])
  const both = /^([\d.]+)(?:h|hrs?|hours?)(?:(\d{1,2})(?:m|mins?|minutes?)?)?$/.exec(plain)
  return both === null ? null : Math.round(Number(both[1]) * 60) + Number(both[2] ?? 0)
}

/**
 * 改时段的格子里键入的字 → 新的起止。认「13:30」（只改开始，长度不变）、「13:30–15:00」「1330-15」、「–15:00」「45 分钟」「一小时」（只改多久）。
 * 看不懂返回 null。
 */
export function parseSpan(
  raw: string, item: { startAt: number; endAt?: number | undefined }, tz: string,
): { startAt?: number; endAt?: number } | null {
  const text = clean(raw)
  const date = localDateOf(item.startAt, tz)
  const at = (minutes: number): number => localDateMinutesToEpoch(date, minutes, tz)
  const long = length(text)
  if (long !== null && long > 0) return { endAt: item.startAt + long * MIN }
  const [from = '', to] = text.split(/[-–—~至到]/)
  if (to === undefined) {
    const start = clock(from)
    if (start === null) return null
    // 还没有结束时，单写一个时刻是在答「多久？」
    if (item.endAt === undefined) return at(start) > item.startAt ? { endAt: at(start) } : null
    return { startAt: at(start), endAt: at(start) + item.endAt - item.startAt }
  }
  const start = from === '' ? null : clock(from), more = length(to), end = more === null ? clock(to) : null
  if ((from !== '' && start === null) || (more === null && end === null)) return null
  const startAt = start === null ? item.startAt : at(start), endAt = more === null ? at(end ?? 0) : startAt + more * MIN
  return endAt <= startAt ? null : { startAt, endAt }
}
