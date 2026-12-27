// 预览里的条目之间的关系，和写进去之后会变成什么。纯计算：日历和任务从 World 里现读。

import type { DraftItem } from './record.ts'
import type { World } from './world.ts'
import { diffLines } from '../../../../shared/line-diff.ts'
import type { TalkDue, TalkGap, TalkItem, TalkItemKind, TalkTarget } from '../../../../shared/talk.ts'
import type { Id, Task } from '../../../../shared/types.ts'

const TIMED: ReadonlySet<TalkItemKind> = new Set(['task_block', 'routine', 'focus', 'move'])

/** 写进去会占一段时间的。 */
export function isTimed(x: DraftItem): boolean {
  return TIMED.has(x.kind)
}

/** 有起有止的那几条，类型收窄成一定有时段。 */
export type SpannedItem = DraftItem & { startAt: number; endAt: number }

export function timedItems(items: readonly DraftItem[]): SpannedItem[] {
  return items.filter((x): x is SpannedItem => isTimed(x) && x.startAt !== undefined && x.endAt !== undefined)
}

/** 这一条指的已有任务。前一次写入建的那个任务后来被撤回、删掉了，就又当新任务算。 */
export function taskIdOf(world: World, x: DraftItem): Id | undefined {
  return x.joined === true && world.task(x.taskId) === null ? undefined : x.taskId
}

/** 同一个新任务的几段（含自己），按编号。 */
export function sameTask(world: World, x: DraftItem, items: readonly DraftItem[]): DraftItem[] {
  if (x.kind !== 'task_block' || x.group === undefined || taskIdOf(world, x) !== undefined) return [x]
  const all = items.filter(y => y.kind === 'task_block' && y.group === x.group && taskIdOf(world, y) === undefined)
  return all.length === 0 ? [x] : all.sort((a, b) => a.n - b.n)
}

/** 新任务写进去之后要不要标为完成：用户说了算，没说就看它的几段是不是都过去了。 */
export function willBeDone(world: World, x: DraftItem, items: readonly DraftItem[]): boolean {
  if (x.kind !== 'task_block' || taskIdOf(world, x) !== undefined) return false
  const slots = sameTask(world, x, items)
  const said = slots.find(y => y.done !== undefined)?.done
  return said ?? slots.every(y => y.endAt !== undefined && y.endAt <= world.now())
}

/**
 * 给已完成的任务排还没过去的时间：任务要改回未完成。补记过去的一段不用。
 * 同一份预览里明说了这个任务的状态（「做完了，明天再检查一遍」）就以那一条为准，不跟着排的时间改。
 */
export function willReopen(world: World, x: DraftItem, items: readonly DraftItem[]): boolean {
  const taskId = taskIdOf(world, x)
  return x.kind === 'task_block' && (x.endAt === undefined || x.endAt > world.now()) && world.task(taskId)?.status === 'done'
    && !items.some(y => y.kind === 'status' && y.taskId === taskId)
}

/** 专注还没结束：先留着，结束了才能写。 */
export function isWaiting(world: World, x: DraftItem): boolean {
  return x.kind === 'focus' && x.endAt !== undefined && x.endAt > world.now()
}

export function dueOfTask(task: Task | null): TalkDue | null {
  return task === null || task.dueDate === null ? null : { date: task.dueDate, time: task.dueTime }
}

/** 写进去之后任务的截止；undefined 是这一条不动它，null 是去掉。 */
export function dueOf(world: World, x: DraftItem): TalkDue | null | undefined {
  if (x.kind === 'edit_task') {
    if (x.changes?.dueDate === undefined) return undefined
    return x.changes.dueDate === null ? null : { date: x.changes.dueDate, time: x.changes.dueTime ?? null }
  }
  switch (x.due.mode) {
    case 'none':
    case 'keep':
      return undefined
    case 'user':
      if (x.due.shared === true) return undefined
      if (x.due.date !== null) return { date: x.due.date, time: x.due.time }
      return x.taskId === undefined ? undefined : null
    case 'follow': {
      // 出预览之后用户自己改了截止、挪了这一块：不再是同一回事，截止就不动
      if (x.blockId === undefined || dueWhenMoved(world, x.blockId).mode !== 'follow') return undefined
      // 挪走的是排在最后的那一段时，截止跟到任务剩下的最晚一段，不会挪到一个比别的段还早的时间
      const others = x.taskId === undefined ? [] : world.blocksOfTask(x.taskId).filter(b => b.id !== x.blockId).map(b => b.endAt)
      return x.endAt === undefined ? undefined : world.dueAt(Math.max(x.endAt, ...others))
    }
  }
}

/** 同一个编号换成了另一个任务、另一个块：用户给原来那个改的截止、标题、项目不能带过去。 */
export function pointsElsewhere(a: Pick<DraftItem, 'taskId' | 'blockId'>, b: Pick<DraftItem, 'taskId' | 'blockId'>): boolean {
  const differ = (x: Id | undefined, y: Id | undefined): boolean => x !== undefined && y !== undefined && x !== y
  return differ(a.taskId, b.taskId) || differ(a.blockId, b.blockId)
}

/** 晚于截止：已有任务看它原来的，用户说了截止的看用户说的。 */
export function lateDue(world: World, x: DraftItem): TalkDue | null {
  if ((x.kind !== 'move' && x.kind !== 'task_block') || x.endAt === undefined) return null
  const said = x.due.mode === 'user' && x.due.date !== null ? { date: x.due.date, time: x.due.time } : null
  const due = x.due.mode === 'keep' ? dueOfTask(world.task(taskIdOf(world, x))) : said
  return due !== null && x.endAt > world.dueLimit(due) ? due : null
}

/** 缺标题、缺时长的，照编号。 */
export function gapsOf(items: readonly DraftItem[]): TalkGap[] {
  const named = (x: DraftItem): boolean => x.kind === 'task' || x.kind === 'task_block' || x.kind === 'routine' || x.kind === 'focus'
  return items.flatMap((x): TalkGap[] => [
    ...(named(x) && x.taskId === undefined && x.title.trim() === '' ? [{ n: x.n, what: 'title' as const }] : []),
    ...(isTimed(x) && x.endAt === undefined ? [{ n: x.n, what: 'duration' as const }] : []),
  ])
}

export function targetOf(world: World, target: DraftItem['target']): TalkTarget {
  switch (target?.kind) {
    case 'project': return { kind: 'project', id: target.id, title: world.project(target.id)?.name ?? '' }
    case 'task': return { kind: 'task', id: target.id, title: world.task(target.id)?.title ?? '' }
    default: return { kind: 'inbox', id: null, title: '' }
  }
}

/** 挪一块时截止怎么办：原来的截止正好等于这一段的结束就跟着挪，否则不动。 */
export function dueWhenMoved(world: World, blockId: Id): DraftItem['due'] {
  const block = world.block(blockId)
  const due = dueOfTask(world.task(block?.taskId))
  if (block === null || due === null) return { mode: 'keep' }
  const end = world.dueAt(block.endAt)
  return due.date === end.date && due.time === end.time ? { mode: 'follow' } : { mode: 'keep' }
}

/** 规则文件改了哪几行：只留改动，和它前面最近的一行有字的，看得懂加在哪就够了。 */
export function ruleLines(before: string, after: string): NonNullable<TalkItem['lines']> {
  return diffLines(before, after).filter((line, index, lines) => {
    if (line.type !== 'same') return true
    if (line.text.trim() === '') return false
    const next = lines.slice(index + 1).find(other => other.type !== 'same' || other.text.trim() !== '')
    return next !== undefined && next.type !== 'same'
  })
}
