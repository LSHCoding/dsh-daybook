// 项目时间线按「现在」分成三段（V0.1.7，requirements 第 10 条）：还没发生的、正在进行的、已经过去的。
// 主进程只给条目，画不画、画在线的哪一边由界面按当前时刻在这里定：页面一直开着时，条目过了线要自己换边。
// 只看计划的时刻，不看记录的时刻：专注、想法、对话、复盘和完成的任务都是已经发生的事，系统时钟往回调过也不会跑到线的上方。

import type { Id, LocalDate, TimelineItem } from '../../../../shared/types.ts'

export type TimelineFilter = 'all' | TimelineItem['kind']

/** 筛选菜单的顺序。 */
export const TIMELINE_FILTERS: readonly TimelineFilter[] = ['all', 'session', 'task', 'routine', 'entry', 'conversation', 'review']

export type LiveTimelineItem = Extract<TimelineItem, { kind: 'session' | 'task' | 'routine' }>

export interface TimelineLive {
  item: LiveTimelineItem
  /** 计划到几点；正在计时、但任务这时没有安排的为 null。 */
  until: number | null
}

export interface TimelineSplit {
  /** 还没发生的，远的在前。 */
  future: TimelineItem[]
  /** 正在进行的：专注在最前，其次任务的计划块，再次日常块；同一类里后开始的在前。 */
  live: TimelineLive[]
  /** 已经过去的，近的在前。 */
  past: TimelineItem[]
}

/** 正在计时或暂停的专注。待核对的要用户决定这段怎么算，按过去的专注放。 */
function isOpenSession(item: TimelineItem): item is Extract<TimelineItem, { kind: 'session' }> {
  return item.kind === 'session' && item.session.status !== 'ended' && !item.session.reconcilePending
}

/** items 按 at 倒序（主进程给的顺序），三段都保持这个顺序。计划块算 [开始, 结束)。 */
export function splitTimeline(items: readonly TimelineItem[], now: number, today: LocalDate): TimelineSplit {
  const future: TimelineItem[] = []
  const past: TimelineItem[] = []
  const tasks: TimelineLive[] = []
  const routines: TimelineLive[] = []
  // 没结束的专注全库最多一个（schema 的 open_marker 唯一）
  const open = items.find(isOpenSession)
  const timed = open?.session.taskId ?? null
  let until: number | null = null
  // 还有没结束的计划块的任务不再按截止放一次
  const planned = new Set<Id>()
  for (const item of items) {
    if (item.kind === 'task' && item.block !== null && item.block.endAt > now) planned.add(item.task.id)
  }
  for (const item of items) {
    if (item === open) continue
    if ((item.kind !== 'task' && item.kind !== 'routine') || (item.kind === 'task' && item.task.status === 'done')) {
      past.push(item)
    } else if (item.block === null) {
      // 截止只看日期：今天截止、时刻已过的仍在上方；过期的不出现
      if (!planned.has(item.task.id) && item.task.dueDate !== null && item.task.dueDate >= today) future.push(item)
    } else if (item.block.startAt > now) {
      future.push(item)
    } else if (item.block.endAt > now) {
      // 正在计时的任务，它的计划块并进专注那一条
      if (item.kind === 'task' && item.task.id === timed) until = Math.max(until ?? 0, item.block.endAt)
      else (item.kind === 'task' ? tasks : routines).push({ item, until: item.block.endAt })
    } else if (item.kind === 'routine') {
      // 过去没做完的任务计划块不出现，日常块照常列
      past.push(item)
    }
  }
  return { future, live: [...(open === undefined ? [] : [{ item: open, until }]), ...tasks, ...routines], past }
}

export interface TimelineView {
  future: TimelineItem[]
  /** 压在线上的那一件。 */
  current: TimelineLive | null
  past: TimelineItem[]
  count: number
}

/** 按类别筛选。先筛再挑压在线上的那一件，其余正在进行的作为普通行紧挨在线的上方。 */
export function viewTimeline(split: TimelineSplit, filter: TimelineFilter): TimelineView {
  const shown = (item: TimelineItem): boolean => filter === 'all' || item.kind === filter
  const future = split.future.filter(shown)
  const past = split.past.filter(shown)
  // 正在计时的任务既是专注也是任务，两类里都有它
  const [current, ...others] = split.live
    .filter(({ item }) => shown(item) || (filter === 'task' && item.kind === 'session' && item.session.taskId !== null))
  return {
    future: [...future, ...others.map(live => live.item).sort((a, b) => b.at - a.at)],
    current: current ?? null,
    past,
    count: future.length + past.length + others.length + (current === undefined ? 0 : 1),
  }
}

/** 「最近」：过去的，加上最前面的正在计时的专注（它开始得早，按时刻排会被后写的想法挤出前几条）。 */
export function recentItems({ live, past }: TimelineSplit): TimelineItem[] {
  return [...live.flatMap(({ item }) => (item.kind === 'session' ? [item] : [])), ...past]
}

/** 两个时刻之间有没有块开始或结束。没有的话划分不变，不用重画整页（N-01）。 */
export function splitChanges(items: readonly TimelineItem[], from: number, to: number): boolean {
  return items.some(item => (item.kind === 'task' || item.kind === 'routine') && item.block !== null
    && [item.block.startAt, item.block.endAt].some(at => (at > from) !== (at > to)))
}
