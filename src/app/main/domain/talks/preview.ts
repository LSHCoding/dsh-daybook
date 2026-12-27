// 预览（V0.1.9 talk-spec 3）：内部条目换成界面要的样子，重叠、晚于截止、缺什么都按现在的日历现算；
// 出新的一版、和上一版比、逐字段合并手改；程序要问的那几句；写之前和用户看到的那一版比。

import type {
  TalkDiffer, TalkField, TalkItem, TalkItemValues, TalkOverlap, TalkPreview, TalkQuestion,
} from '../../../../shared/talk.ts'
import type { Id } from '../../../../shared/types.ts'
import {
  dueOf, dueOfTask, gapsOf, isTimed, isWaiting, lateDue, pointsElsewhere, sameTask, targetOf, taskIdOf, timedItems, willBeDone, willReopen,
} from './items.ts'
import type { TalkRulesPort } from './ports.ts'
import type { DraftItem, GoneItem, SeenItem, TalkRecord } from './record.ts'
import { crossing, MINUTE, type Span, type World } from './world.ts'

/** 别的段里还没确认的一段时间：也算占用。 */
export interface PendingSpan extends Span {
  key: string
  title: string
  taskId: Id | null
}

/** 算一份预览要知道的外部情况。 */
export interface PreviewScope {
  world: World
  pending: readonly PendingSpan[]
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

// ───────────────────────────── 条目 → 界面 ─────────────────────────────

export function publicItem(world: World, x: DraftItem, items: readonly DraftItem[]): TalkItem {
  const taskId = taskIdOf(world, x)
  const task = world.task(taskId)
  const block = world.block(x.blockId)
  const slots = sameTask(world, x, items)
  const first = slots[0] ?? x
  const due = dueOf(world, x)
  const was: TalkItemValues = {}
  if (x.kind === 'move' && block !== null) Object.assign(was, { startAt: block.startAt, endAt: block.endAt })
  // 挪时间顺带挪的截止不写旧值，时段的旧值已经在了
  if (due !== undefined && task !== null && x.due.mode !== 'follow') was.due = dueOfTask(task)
  const { changes } = x
  if (changes !== undefined) {
    if (changes.title !== undefined) was.title = x.title
    if (changes.projectId !== undefined) was.project = world.project(x.kind === 'edit_routine' ? block?.projectId : task?.projectId)
  }
  if (x.kind === 'status' && task !== null) was.status = task.status
  const edited = Object.keys(x.edited ?? {}) as TalkField[]
  const project = x.kind === 'note' || x.kind === 'rule' ? null : world.project(changes?.projectId === undefined ? x.projectId : changes.projectId)
  const estimate = changes?.estimateMinutes === undefined ? x.estimateMinutes : changes.estimateMinutes
  return {
    n: x.n,
    kind: x.kind,
    title: changes?.title ?? x.title,
    project,
    ...(x.startAt === undefined ? {} : { startAt: x.startAt }),
    ...(x.endAt === undefined ? {} : { endAt: x.endAt }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(x.blockId === undefined ? {} : { blockId: x.blockId }),
    ...(first === x ? {} : { sameAs: first.n }),
    ...(willBeDone(world, x, items) ? { done: true } : {}),
    ...(willReopen(world, x, items) ? { reopen: true } : {}),
    // 同一个任务的几段，一样的截止只在第一段上写
    ...(due === undefined || (first !== x && same(dueOf(world, first), due)) ? {} : { due }),
    ...(due !== undefined && x.due.mode === 'follow' ? { dueFollows: true } : {}),
    ...(changes?.archived === undefined ? {} : { archived: changes.archived }),
    ...(estimate === undefined ? {} : { estimateMinutes: estimate }),
    ...(x.status === undefined ? {} : { status: x.status }),
    ...(x.note === undefined ? {} : { note: x.note }),
    ...(x.kind === 'note' ? { body: x.body ?? '', target: targetOf(world, x.target) } : {}),
    ...(x.kind === 'rule' ? { file: x.file ?? '', lines: x.lines ?? [] } : {}),
    ...(Object.keys(was).length === 0 ? {} : { was }),
    ...(edited.length === 0 ? {} : { byUser: edited }),
    ...(isWaiting(world, x) && x.endAt !== undefined ? { waitUntil: x.endAt } : {}),
    ...(x.failed === undefined ? {} : { failed: x.failed }),
  }
}

const COMPARED: readonly TalkField[] = ['kind', 'startAt', 'endAt', 'title', 'project', 'due', 'done', 'body', 'target', 'status']

/** old 到 cur 变了的字段，值是 old 的；原来没有的写成 null。 */
function changedFrom(old: TalkItem, cur: TalkItem): TalkItemValues {
  const pick = (x: TalkItem, key: TalkField): unknown => (key === 'project' ? x.project?.id : x[key])
  return Object.fromEntries(COMPARED.filter(key => !same(pick(old, key), pick(cur, key))).map(key => [key, old[key] ?? null]))
}

// ───────────────────────────── 重叠 ─────────────────────────────

interface Clash {
  key: string
  items: number[]
  overlap: TalkOverlap
}

/** 每一条撞上谁：同一份预览里的、日历上已有的、别的段里还没确认的。写在 overlap.n 那一条下面，按时间排。 */
function clashesOf({ world, pending }: PreviewScope, items: readonly DraftItem[]): Clash[] {
  const out: Clash[] = []
  const timed = timedItems(items)
  const moving = new Set(timed.map(x => x.blockId).filter(id => id !== undefined))
  timed.forEach((a, index) => {
    for (const b of timed.slice(index + 1)) {
      const hit = crossing(a, b)
      const [low, high] = a.n < b.n ? [a, b] : [b, a]
      if (hit !== null) out.push({ key: `${low.n}+${high.n}`, items: [low.n, high.n], overlap: { n: high.n, ...hit, with: { n: low.n } } })
    }
  })
  for (const x of timed) {
    const against: Array<Span & { key: string; title: string; pending: boolean }> = x.kind === 'focus'
      ? world.sessionsIn(x.startAt, x.endAt).map(s => ({ ...s, key: s.id, pending: false }))
      : [
        ...world.blocksIn(x.startAt, x.endAt).filter(b => !moving.has(b.id)).map(b => ({ ...b, key: b.id, pending: false })),
        ...pending.map(p => ({ ...p, pending: true })),
      ]
    for (const other of against) {
      const hit = crossing(x, other)
      if (hit !== null) out.push({ key: `${x.n}:${other.key}`, items: [x.n], overlap: { n: x.n, ...hit, with: { title: other.title, pending: other.pending } } })
    }
  }
  return out.sort((a, b) => a.overlap.startAt - b.overlap.startAt || a.overlap.n - b.overlap.n)
}

export function overlapsOf(scope: PreviewScope, items: readonly DraftItem[]): TalkOverlap[] {
  return clashesOf(scope, items).map(clash => clash.overlap)
}

// ───────────────────────────── 当前这一版 ─────────────────────────────

/** 按现在的日历把当前这一版重算一遍；没有还没确认的预览时返回 null。 */
/** 预览下面的说明。说了以后，它说到的那条又被手改过、去掉了，那句就收起。 */
export function shownRemarks(talk: Pick<TalkRecord, 'items' | 'remarks'>): TalkPreview['remarks'] {
  const editedAt = new Map(talk.items.map(x => [x.n, Math.max(0, ...Object.values(x.edited ?? {}))]))
  return talk.remarks.filter(({ items, at = 0 }) => items.every((n) => {
    const edited = editedAt.get(n)
    return edited !== undefined && (edited === 0 || edited < at)
  })).map(({ text, items }) => ({ text, items }))
}

export function renderPreview(scope: PreviewScope, talk: TalkRecord): TalkPreview | null {
  const { world } = scope
  const shown = talk.previews.at(-1)
  if (shown === undefined || !talk.live) return null
  const items = talk.items.map((x) => {
    const item = publicItem(world, x, talk.items)
    const old = talk.base?.find(y => y.n === x.n)
    const given = talk.given?.find(y => y.n === x.n)
    // 旧值取上一版的；这一版到了之后手改的，旧值是这一版刚到时的
    const changed = {
      ...(given === undefined ? {} : changedFrom(given, item)),
      ...(given === undefined || old === undefined ? {} : changedFrom(old, given)),
    }
    return Object.keys(changed).length === 0 ? item : { ...item, changed }
  })
  return {
    version: shown.version,
    items,
    removed: talk.trash.map(x => ({ n: x.n, title: x.changes?.title ?? x.title })),
    delta: shown.delta,
    overlaps: overlapsOf(scope, talk.items),
    late: talk.items.flatMap((x) => {
      const due = lateDue(world, x)
      return due === null ? [] : [{ n: x.n, due }]
    }),
    missing: gapsOf(talk.items),
    remarks: shownRemarks(talk),
    ...(talk.differs.length === 0 ? {} : { differs: talk.differs }),
  }
}

/** 出一版新预览。quiet：不是它改出来的（写了一半剩下的、重新展开的），不标改了什么。 */
export function newVersion(scope: PreviewScope, talk: TalkRecord, options: { quiet?: boolean } = {}): void {
  const { world } = scope
  const before = talk.live && options.quiet !== true ? talk.previews.at(-1)?.items ?? null : null
  const given = talk.items.map(x => publicItem(world, x, talk.items))
  const delta = before === null ? null : {
    changed: given.filter((x) => {
      const old = before.find(y => y.n === x.n)
      return old !== undefined && Object.keys(changedFrom(old, x)).length > 0
    }).map(x => x.n),
    added: given.filter(x => !before.some(y => y.n === x.n)).map(x => x.n),
    removed: before.filter(x => !given.some(y => y.n === x.n)).map(x => x.n),
  }
  const version = (talk.previews.at(-1)?.version ?? 0) + 1
  talk.previews.push({ version, items: [], removed: [], delta, overlaps: [], late: [], missing: [], remarks: [] })
  talk.base = before
  talk.given = given
  talk.live = true
  talk.state = 'talking'
  talk.top = Math.max(talk.top, ...talk.items.map(x => x.n), ...talk.trash.map(x => x.n))
  refresh(scope, talk)
}

/** 用户看到的就是现在这一版：重算、存下来，记住每一条现在的样子。改了条目之后都要调。 */
export function refresh(scope: PreviewScope, talk: TalkRecord): void {
  talk.differs = []
  talk.seen = look(scope, talk.items)
  keepPreview(scope, talk)
}

/** 把重算出来的样子放进 previews：写入、算了之后就停在最后这个样子上。 */
export function keepPreview(scope: PreviewScope, talk: TalkRecord): void {
  const preview = renderPreview(scope, talk)
  if (preview !== null) talk.previews[talk.previews.length - 1] = preview
}

// ───────────────────────────── 写之前重查 ─────────────────────────────

/** 任务的截止、预计、项目现在的值。都记下来：用户接着说「第 1 条截止改到周五，其他可以」时，才知道是他要改的，不是日历在别处变了。 */
function overwritable(world: World, x: DraftItem): unknown[] {
  const task = world.task(taskIdOf(world, x))
  return task === null ? [] : [dueOfTask(task) ?? 'none', task.estimateMinutes ?? 'none', task.projectId ?? 'none']
}

/** 这一条会写到其中哪几样。 */
function overwrites(world: World, x: DraftItem): boolean[] {
  const estimate = x.changes === undefined ? x.estimateMinutes : x.changes.estimateMinutes
  return [dueOf(world, x) !== undefined, estimate !== undefined, x.changes?.projectId !== undefined]
}

function look(scope: PreviewScope, items: readonly DraftItem[]): Record<string, SeenItem> {
  const { world } = scope
  const clashes = clashesOf(scope, items)
  return Object.fromEntries(items.map((x): [string, SeenItem] => {
    const task = world.task(taskIdOf(world, x))
    return [String(x.n), {
      done: willBeDone(world, x, items),
      clashes: clashes.filter(clash => clash.items.includes(x.n)).map(clash => clash.key),
      // 改状态那一条的时段只是给人认的，块挪没挪都不影响要写的内容
      block: x.kind === 'status' ? null : world.block(x.blockId),
      task: task === null ? null : { title: task.title, status: task.status, archived: task.archivedAt !== null },
      over: overwritable(world, x),
      writes: overwrites(world, x),
    }]
  }))
}

/** 和用户看到的那一版比，不一样的写出来。一条只说一个最要紧的原因。 */
export function differsOf(scope: PreviewScope, rules: TalkRulesPort, talk: TalkRecord, only: readonly number[] | null): TalkDiffer[] {
  const { world } = scope
  const now = look(scope, talk.items)
  const clashes = clashesOf(scope, talk.items)
  return talk.items.flatMap((x): TalkDiffer[] => {
    const seen = talk.seen[String(x.n)]
    const cur = now[String(x.n)]
    if (seen === undefined || cur === undefined || isWaiting(world, x) || (only !== null && !only.includes(x.n))) return []
    if ((seen.block !== null && cur.block === null) || (seen.task !== null && cur.task === null)) return [{ n: x.n, reason: 'removed' }]
    if (cur.task?.archived === true && seen.task?.archived !== true) return [{ n: x.n, reason: 'archived' }]
    if (seen.block !== null && cur.block !== null && (seen.block.startAt !== cur.block.startAt || seen.block.endAt !== cur.block.endAt)) {
      return [{ n: x.n, reason: 'moved', startAt: cur.block.startAt, endAt: cur.block.endAt }]
    }
    if (cur.task?.status === 'done' && seen.task?.status !== 'done') return [{ n: x.n, reason: 'done' }]
    const writes = (index: number): boolean => cur.writes?.[index] === true || seen.writes?.[index] === true
    const over = (item: SeenItem): unknown[] => item.over.filter((_value, index) => writes(index))
    const face = (item: SeenItem): unknown => [item.task, item.block?.title, item.block?.projectId, over(item)]
    if (!same(face(seen), face(cur))) return [{ n: x.n, reason: 'changed' }]
    if (x.kind === 'rule' && ruleChanged(rules, x)) return [{ n: x.n, reason: 'rule-changed' }]
    if (cur.done && !seen.done) return [{ n: x.n, reason: 'now-past' }]
    const fresh = clashes.find(clash => clash.items.includes(x.n) && !seen.clashes.includes(clash.key))
    return fresh === undefined ? [] : [{ n: x.n, reason: 'overlap', startAt: fresh.overlap.startAt, endAt: fresh.overlap.endAt }]
  })
}

/** 界面上画着 version 那一版时点的写入，可现在这一版的内容已经不是那样：哪几条不一样；内容一样是 null。 */
export function differsFromVersion(talk: TalkRecord, version: number, only: readonly number[] | null): TalkDiffer[] | null {
  const current = talk.previews.at(-1)
  if (current === undefined || current.version === version) return null
  const old = talk.previews.find(preview => preview.version === version)?.items ?? []
  const chosen = (items: readonly TalkItem[]): TalkItem[] => items.filter(x => only === null || only.includes(x.n))
  const face = ({ changed: _changed, was: _was, byUser: _byUser, waitUntil: _wait, failed: _failed, ...x }: TalkItem): unknown => x
  const differs = chosen(current.items).flatMap((x): TalkDiffer[] => {
    const before = old.find(y => y.n === x.n)
    return before !== undefined && same(face(before), face(x)) ? [] : [{ n: x.n, reason: 'changed' }]
  })
  const gone = chosen(old).some(x => !current.items.some(y => y.n === x.n))
  return differs.length === 0 && !gone ? null : differs
}

/**
 * 「第 1 条改成 X，其他可以」：新的一版里，有没有用户没点名、也没看过的东西。有就只显示，等他再确认一次（红线 3）——
 * 新加的、换了种类或对象的、没点名却变了的、没点名却去掉的、顺手归档的；改规则文件的一律要他自己点。
 * 反过来也一样：点了名却还是原样的（模型漏改了）、和原话里「只写 1 和 3」对不上的，照旧写进去就是写了他说不对的东西。
 * said 是从用户的原话里认出来的：named 提到的，pointed 说了要改、要去掉的，only 说了只写的；only 参数是模型给的只写哪几条。
 */
export function beyondAsked(
  before: readonly DraftItem[], after: readonly DraftItem[],
  said: { named: ReadonlySet<number>; pointed: ReadonlySet<number>; only: readonly number[] | null }, only: readonly number[] | null,
): boolean {
  const { named, pointed } = said
  if (before.some(x => !named.has(x.n) && !after.some(y => y.n === x.n))) return true
  const writing = after.filter(x => only === null || only.includes(x.n))
  if (said.only !== null && (said.only.length !== writing.length || writing.some(x => said.only?.includes(x.n) !== true))) return true
  return writing.some((x) => {
    const old = before.find(y => y.n === x.n)
    if (x.kind === 'rule' || old === undefined) return true
    if (contentOf([old]) === contentOf([x])) return pointed.has(x.n)
    const object = (y: DraftItem): unknown => [y.kind, y.taskId, y.blockId, y.changes?.archived]
    return !named.has(x.n) || !same(object(old), object(x))
  })
}

function ruleChanged(rules: TalkRulesPort, x: DraftItem): boolean {
  try {
    return rules.read(x.file ?? '').text !== x.before
  } catch {
    return true
  }
}

// ───────────────────────────── 程序要问的 ─────────────────────────────

const LETTERS = ['a', 'b', 'c', 'd'] as const

export function lettered<T extends object>(options: readonly T[]): Array<T & { id: string }> {
  return options.slice(0, LETTERS.length).map((option, index) => ({ ...option, id: LETTERS[index] ?? '' }))
}

/** 这个问题问的是不是第 n 条。模型问的不知道是哪一条。 */
export function asksAbout(question: TalkQuestion | null, n: number): boolean {
  return question !== null && 'items' in question && question.items.some(item => item === n)
}

/** 问着「截止要不要一起改」时话头变了：当没问过，还晚着就重新问。 */
export function unaskLate(items: readonly DraftItem[], question: TalkQuestion | null): void {
  if (question?.kind !== 'late') return
  for (const x of items) if (question.items.includes(x.n) && x.due.mode === 'keep' && x.due.refused !== true) x.due = { mode: 'keep' }
}

/**
 * 条目变了之后程序要补的事。答应过「截止一起改到……」而时段又变了：先回到原来的截止，还晚就按新的重新问。
 * 没有别的问题时，缺标题、缺时长、晚于截止这三样由程序问，一次一个；几条都晚了合成一问。
 */
export function ask(world: World, talk: TalkRecord): void {
  const promised = talk.items.filter(x => x.due.mode === 'user' && x.due.forEnd !== undefined)
  for (const x of promised) {
    const end = Math.max(...promised.filter(y => y.taskId === x.taskId).map(y => y.endAt ?? 0))
    if (x.due.mode === 'user' && x.due.forEnd !== end) x.due = { mode: 'keep' }
  }
  if (talk.question !== null) return
  const gap = gapsOf(talk.items)[0]
  if (gap !== undefined) {
    talk.question = gap.what === 'title'
      ? { kind: 'title', items: [gap.n], options: [] }
      : { kind: 'duration', items: [gap.n], options: lettered([30, 60, 90].map(minutes => ({ minutes }))) }
    return
  }
  const late = talk.items.filter(x => x.due.mode === 'keep' && x.due.asked !== true && lateDue(world, x) !== null)
  if (late.length === 0) return
  for (const x of late) x.due = { mode: 'keep', asked: true }
  talk.question = { kind: 'late', items: late.map(x => x.n), options: lettered([{ move: true }, { move: false }]) }
}

/**
 * 答应了：截止挪到各自结束的时间，同一个任务的几段取最晚的。
 * 坑：分两次答应时，前一次答应过的几段要一起算、一起改，不然 ask 觉得它们对不上，每说一次「可以」又问一遍。
 */
export function moveDues(world: World, items: readonly DraftItem[], numbers: readonly number[]): void {
  const tasks = new Set(items.filter(x => numbers.includes(x.n)).map(x => x.taskId))
  const chosen = items.filter(x => x.endAt !== undefined
    && (numbers.includes(x.n) || (tasks.has(x.taskId) && x.due.mode === 'user' && x.due.forEnd !== undefined)))
  for (const x of chosen) {
    const end = Math.max(...chosen.filter(y => y.taskId === x.taskId).map(y => y.endAt ?? 0))
    x.due = { mode: 'user', ...world.dueAt(end), forEnd: end }
  }
}

export function setLength(x: DraftItem, minutes: number): void {
  if (x.startAt !== undefined) x.endAt = x.startAt + minutes * MINUTE
}

// ───────────────────────────── 和手改合并 ─────────────────────────────

/** 一个字段对应内部条目里的哪几处。 */
const HELD: Readonly<Record<TalkField, ReadonlyArray<keyof DraftItem>>> = {
  kind: ['kind'],
  startAt: ['startAt'],
  endAt: ['endAt'],
  title: ['title'],
  project: ['projectId'],
  due: ['due'],
  done: ['done'],
  body: ['body'],
  target: ['target'],
  status: ['status'],
}

/** 把 from 的一个字段搬到 to 上。改任务、改日常块的那种条目，标题、项目、截止都在 changes 里。 */
function carry(field: TalkField, from: DraftItem, to: DraftItem): void {
  if (from.changes !== undefined && to.changes !== undefined) {
    const { title, projectId, dueDate, dueTime } = from.changes
    if (field === 'title' && title !== undefined) to.changes = { ...to.changes, title }
    if (field === 'project' && projectId !== undefined) to.changes = { ...to.changes, projectId }
    if (field === 'due' && dueDate !== undefined) to.changes = { ...to.changes, dueDate, dueTime: dueTime ?? null }
    return
  }
  // 它给的是没定时间的任务，用户这期间给它定了时间
  if ((field === 'startAt' || field === 'endAt') && to.kind === 'task') {
    to.kind = 'task_block'
    if (to.group === undefined && from.group !== undefined) to.group = from.group
  }
  for (const key of HELD[field]) Object.assign(to, { [key]: from[key] })
}

function heldValue(x: DraftItem, field: TalkField): unknown {
  const { changes } = x
  if (changes !== undefined && field === 'title') return changes.title
  if (changes !== undefined && field === 'project') return changes.projectId
  if (changes !== undefined && field === 'due') return [changes.dueDate, changes.dueTime]
  return HELD[field].map(key => x[key])
}

/**
 * 它给的新条目和用户的手改合起来（talk-spec 3「交错」）。sentAt 是那句话发出去的时刻：
 * - 之后动手改的字段以用户的为准，之后去掉的还是去掉、恢复的还在；
 * - 之前改的它已经看到过，它又改了同一处就按它的，那一处不再算用户改的。
 * 它这一版没有的条目进 trash（还能恢复）。
 */
export function mergeEdits(talk: TalkRecord, fresh: DraftItem[], sentAt: number, now: number): { items: DraftItem[]; trash: GoneItem[] } {
  for (const x of fresh) {
    const cur = talk.items.find(y => y.n === x.n)
    for (const [field, at] of Object.entries(cur?.edited ?? {}) as Array<[TalkField, number]>) {
      if (cur === undefined) continue
      // 换成了另一个任务、另一个块：给原来那个改的不搬
      if ((field === 'due' || cur.changes !== undefined) && pointsElsewhere(cur, x)) continue
      x.edited ??= {}
      if (at >= sentAt) {
        carry(field, cur, x)
        x.edited[field] = at
      } else if (!same(heldValue(cur, field), heldValue(x, field))) {
        const { [field]: _gone, ...rest } = x.edited
        x.edited = rest
      }
    }
    // 用户只改了多长、它挪了开始：长短照用户的，跟着新的开始走
    const { startAt: startedAt = 0, endAt: endedAt = 0 } = cur?.edited ?? {}
    if (cur?.startAt !== undefined && cur.endAt !== undefined && x.startAt !== undefined && endedAt >= sentAt && startedAt < sentAt) {
      x.endAt = x.startAt + cur.endAt - cur.startAt
    }
    if (x.endAt !== undefined && x.startAt !== undefined && x.endAt <= x.startAt) delete x.endAt
  }
  const removed = new Set(talk.trash.filter(x => x.goneAt >= sentAt).map(x => x.n))
  const restored = talk.items.filter(x => x.restoredAt !== undefined && x.restoredAt >= sentAt && !fresh.some(y => y.n === x.n))
  const items = [...fresh.filter(x => !removed.has(x.n)), ...restored].sort((a, b) => a.n - b.n)
  const kept = talk.trash.filter(x => !items.some(y => y.n === x.n))
  const dropped = [...talk.items, ...fresh.filter(x => removed.has(x.n))]
    .filter(x => !items.some(y => y.n === x.n) && !kept.some(y => y.n === x.n))
    .map((x): GoneItem => ({ ...x, goneAt: now, shown: false }))
  return { items, trash: [...kept, ...dropped].sort((a, b) => a.n - b.n) }
}

/** 会写进去的内容变没变：时间戳、问没问过这类记号不算。 */
export function contentOf(items: readonly DraftItem[]): string {
  return JSON.stringify(items.map((item) => {
    const { edited: _edited, failed: _failed, restoredAt: _restored, lines: _lines, before: _before, after: _after, due, ...x } = item
    const shown: Array<[string, unknown]> = Object.entries({ ...x, due: due.mode === 'keep' ? 'keep' : due })
    return shown.filter(([, value]) => value !== undefined).map(([key, value]) => `${key}:${JSON.stringify(value)}`).sort()
  }))
}

export function hasTimes(x: DraftItem): boolean {
  return isTimed(x) || x.kind === 'task'
}
