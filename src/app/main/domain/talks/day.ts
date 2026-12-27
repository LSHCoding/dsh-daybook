// 「今天」页和别的日子的页（V0.1.9 talk-spec 5、10）：不是商量出来的那几行（手动排的、勾完成的、专注、手动记的想法）、
// 别的日子说的补记、过夜没确认的，和「收个尾」。
// 收个尾点过什么记在 meta 里（TALK_WRAPS_KEY），只留最近几天：它是当天页面上的选择，带着撤回要用的旧值，不是用户写的内容。

import { DaybookError } from '../../../../shared/errors.ts'
import { addDays, dayRange, localParts } from '../../../../shared/time.ts'
import type { TalkDay, TalkManual, TalkUndone, TalkWrapAction, TalkWrapItem } from '../../../../shared/talk.ts'
import type { Id, LocalDate, TimeBlock } from '../../../../shared/types.ts'
import { TALK_WRAPS_KEY } from '../../store/schema.ts'
import { exec, int, many, one, str, type Row } from '../sql.ts'
import type { Apply } from './apply.ts'
import { targetOf } from './items.ts'
import { OFFER_ROW, talksByObjects, type TalkOp, type TalkRecord, type Undoable } from './record.ts'
import { HOUR, MINUTE, type Span, type World } from './world.ts'

const WRAP_DAYS = 14
/** 一小时以上的空白才值得问；只看 8 点到 22 点，和「收个尾」给人看的时段一致。 */
const GAP_MS = HOUR
const DAY_FROM = 8 * 60
const DAY_TO = 22 * 60

interface WrapRecord {
  date: LocalDate
  itemId: string
  action: TalkWrapAction
  title: string
  ops: TalkOp[]
  /** 动了什么、做完时的样子：撤回之前比一遍，手改过的先问。没动东西的（先不管）没有。 */
  target?: Pick<Undoable, 'objectKind' | 'objectId' | 'taskId' | 'snap'>
}

export function createDay(world: World, apply: Apply, deps: {
  expired: () => TalkRecord[]
  titleOf: (talk: TalkRecord) => string
  /** 别的段里还没确认的时段。 */
  pending: () => readonly Span[]
  /** 撤回之前要先提醒的（service.ts，和撤一段对话同一套）。 */
  objections: (key: string, targets: readonly Undoable[], force: boolean) => TalkUndone['refused']
}) {
  const { db, services } = world

  function readWraps(): WrapRecord[] {
    const value = one(db, 'SELECT value FROM meta WHERE key = ?', TALK_WRAPS_KEY)?.['value']
    if (typeof value !== 'string') return []
    try {
      const wraps = JSON.parse(value) as unknown
      const good = (x: Partial<WrapRecord> | null): x is WrapRecord => typeof x?.itemId === 'string' && Array.isArray(x.ops)
      return Array.isArray(wraps) ? wraps.filter(good) : []
    } catch {
      return []
    }
  }

  function writeWraps(wraps: readonly WrapRecord[]): void {
    const since = addDays(world.today(), -WRAP_DAYS)
    exec(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', TALK_WRAPS_KEY,
      JSON.stringify(wraps.filter(x => x.date >= since)))
  }

  // ───────────────────────────── 手动的那几行 ─────────────────────────────

  function manualRows(date: LocalDate): TalkManual[] {
    const { start, end } = dayRange(date, date, world.tz())
    const rows: TalkManual[] = []
    const wrapped = new Set(readWraps().flatMap(x => x.ops.flatMap(op => (op.t === 'created' ? [op.id] : []))))
    /** 对话里新建的不算手动的。 */
    const byTalk = (id: Id): boolean => wrapped.has(id) || one(db, 'SELECT 1 AS found FROM talk_objects WHERE object_id = ? AND created = 1', id) !== undefined
    const between = (sql: string): Array<{ id: Id; at: number }> => many(db, sql, start, end).map((row: Row) => ({ id: str(row, 'id'), at: int(row, 'at') }))

    /** 手动排的一块写排的时候的时段，后来的变化接在后面。 */
    const blockRow = (block: TimeBlock, firstTimes: Span | null): void => {
      const then = firstTimes ?? { startAt: block.startAt, endAt: block.endAt }
      const now = world.block(block.id)
      const { title, projectId } = world.faceOf(now ?? block)
      rows.push({
        id: `block:${block.id}`, at: block.createdAt, kind: block.kind === 'routine' ? 'routine' : 'block', objectKind: 'block', objectId: block.id, title,
        startAt: then.startAt, endAt: then.endAt, project: world.project(projectId), done: world.task(block.taskId)?.status === 'done',
        later: now === null
          ? [{ what: 'removed' }]
          : now.startAt === then.startAt && now.endAt === then.endAt ? [] : [{ what: 'moved', startAt: now.startAt, endAt: now.endAt }],
      })
    }
    for (const { id } of between('SELECT id, created_at AS at FROM time_blocks WHERE created_at >= ? AND created_at < ?')) {
      const block = world.block(id)
      if (block === null || byTalk(id)) continue
      const change = one(db, 'SELECT old_start, old_end FROM time_block_changes WHERE block_id = ? ORDER BY changed_at, id LIMIT 1', id)
      blockRow(block, change === undefined ? null : { startAt: int(change, 'old_start'), endAt: int(change, 'old_end') })
    }
    // 手动排的、后来在对话里点「删掉」的：那一行留着，写后来删了
    for (const talk of talksByObjects(db, 'o.n = ? AND t.date >= ?', [OFFER_ROW, date])) {
      for (const op of talk.offers.flatMap(offer => offer.ops)) {
        if (op.t !== 'removed') continue
        const { block, changes } = op.removed
        const first = changes[0]
        if (block.createdAt < start || block.createdAt >= end || byTalk(block.id) || world.block(block.id) !== null) continue
        blockRow(block, first === undefined ? null : { startAt: first.oldStart, endAt: first.oldEnd })
      }
    }

    const taskRow = (id: Id, at: number, kind: 'task' | 'done'): void => {
      const task = world.task(id)
      if (task === null) return
      rows.push({
        id: `${kind}:${id}`, at, kind, objectKind: 'task', objectId: id, title: task.title, project: world.project(task.projectId), done: task.status === 'done',
        later: task.archivedAt === null ? [] : [{ what: 'archived' }],
      })
    }
    for (const { id, at } of between('SELECT id, created_at AS at FROM tasks WHERE created_at >= ? AND created_at < ?')) {
      // 建的时候就排了时间的，块那一行已经写着它
      if (!byTalk(id) && !world.blocksOfTask(id).some(block => !byTalk(block.id))) taskRow(id, at, 'task')
    }
    for (const { id, at } of between('SELECT id, completed_at AS at FROM tasks WHERE completed_at >= ? AND completed_at < ?')) {
      const inTalk = talksByObjects(db, 'o.object_id = ?', [id])
        .some(talk => talk.results.some(result => !result.undone && result.ops.some(op => op.t === 'status' && op.id === id)))
      const shown = world.blocksOfTask(id).some(block => block.createdAt >= start && block.createdAt < end && !byTalk(block.id))
      if (!inTalk && !shown) taskRow(id, at, 'done')
    }
    const seen = new Set<Id>()
    for (const session of world.sessionsIn(start, end)) {
      // 暂停过的专注有好几段，一次只占一行
      if (seen.has(session.id) || byTalk(session.id)) continue
      seen.add(session.id)
      const parts = world.sessionsIn(start, end).filter(x => x.id === session.id)
      const { session: detail } = services.sessions.detail({ id: session.id })
      const endAt = Math.max(...parts.map(x => x.endAt))
      rows.push({
        id: `focus:${session.id}`, at: endAt, kind: 'focus', objectKind: 'session', objectId: session.id, title: session.title, startAt: session.startAt, endAt,
        project: world.project(world.task(detail.taskId)?.projectId ?? detail.projectId), done: false, later: [],
      })
    }
    for (const { id, at } of between('SELECT id, created_at AS at FROM entries WHERE created_at >= ? AND created_at < ?')) {
      if (byTalk(id)) continue
      const { entry } = services.entries.get({ id })
      const target = entry.taskId !== null
        ? { kind: 'task' as const, id: entry.taskId }
        : entry.projectId !== null ? { kind: 'project' as const, id: entry.projectId } : { kind: 'inbox' as const }
      rows.push({ id: `note:${id}`, at, kind: 'note', objectKind: 'entry', objectId: id, title: entry.body, project: null, done: false, later: [], target: targetOf(world, target) })
    }
    return rows.sort((a, b) => a.at - b.at)
  }

  // ───────────────────────────── 收个尾 ─────────────────────────────

  function wrapOf(date: LocalDate): TalkDay['wrap'] {
    const { start, end } = dayRange(date, date, world.tz())
    const now = world.now()
    const done = readWraps().filter(x => x.date === date)
    const said = new Set(done.map(x => x.itemId))
    const blocks = world.blocksIn(start, end)
    const items: TalkWrapItem[] = []
    if (date <= world.today()) {
      const ACTIONS: TalkWrapItem['actions'] = ['done', 'tomorrow', 'skip']
      // 过去了、任务还没完成的块。同一个任务只列一次，后面还排着的不问；日常块不问
      const seen = new Set<Id>()
      for (const block of blocks) {
        const { taskId } = block
        if (taskId === null || block.endAt > now || block.taskDone || seen.has(taskId)) continue
        if (blocks.some(x => x.taskId === taskId && x.endAt > now)) continue
        seen.add(taskId)
        items.push({
          id: `block:${taskId}`, kind: 'block', title: block.title, startAt: block.startAt, endAt: block.endAt, taskId,
          project: world.project(block.projectId), actions: ACTIONS,
        })
      }
      const stop = Math.min(now, world.clockAt(date, DAY_TO))
      let at = world.clockAt(date, DAY_FROM)
      const busy = [...blocks, ...world.sessionsIn(start, end)].sort((a, b) => a.startAt - b.startAt)
      for (const next of [...busy, { startAt: stop, endAt: stop }]) {
        const to = Math.min(next.startAt, stop)
        if (to - at >= GAP_MS) items.push({ id: `gap:${at}`, kind: 'gap', title: '', startAt: at, endAt: to, project: null, actions: ['write'] })
        at = Math.max(at, next.endAt)
      }
      for (const { task } of services.tasks.list({ includeDone: false })) {
        if (task.dueDate !== date || seen.has(task.id)) continue
        // 今天后面还排着它、或者截止就是那一段的结束：不用再问
        const placed = blocks.filter(block => block.taskId === task.id)
        if (placed.some(block => block.endAt > now || world.endOf(block.endAt).clock === task.dueTime)) continue
        items.push({ id: `due:${task.id}`, kind: 'due', title: task.title, taskId: task.id, project: world.project(task.projectId), actions: ACTIONS })
      }
    }
    const left = items.filter(x => !said.has(x.id))
    return {
      ready: left.length > 0 && blocks.length > 0 && blocks.every(block => block.endAt <= now),
      items: left,
      done: done.map(({ itemId, action, title }) => ({ itemId, action, title })),
    }
  }

  /** 明天给它再排一段：先试同一个时刻，占着就找第一段空档，都没有就还放在同一个时刻（重叠由日历显示）。 */
  function slotTomorrow(item: TalkWrapItem, estimate: number | null): Span {
    const tomorrow = addDays(world.today(), 1)
    const guess = Math.min(90, estimate ?? 60) * MINUTE
    const length = item.startAt === undefined || item.endAt === undefined ? guess : item.endAt - item.startAt
    const { hour, minute } = item.startAt === undefined ? { hour: 9, minute: 0 } : localParts(item.startAt, world.tz())
    const wanted = world.clockAt(tomorrow, hour * 60 + minute)
    const { start, end } = dayRange(tomorrow, tomorrow, world.tz())
    const busy = [...world.blocksIn(start, end), ...deps.pending()]
    const free = (at: number): boolean => !busy.some(x => x.startAt < at + length && x.endAt > at)
    if (free(wanted)) return { startAt: wanted, endAt: wanted + length }
    for (let at = world.clockAt(tomorrow, DAY_FROM); at + length <= world.clockAt(tomorrow, DAY_TO); at += 30 * MINUTE) {
      if (free(at)) return { startAt: at, endAt: at + length }
    }
    return { startAt: wanted, endAt: wanted + length }
  }

  /** 在调用方的事务里。撤回时发现后来手改过就不撤，返回改了什么；force 是看过了还要撤。 */
  function wrap(date: LocalDate, itemId: string, action: TalkWrapAction | 'undo', force: boolean): TalkUndone['refused'] {
    const wraps = readWraps()
    if (action === 'undo') {
      const done = wraps.findLast(x => x.date === date && x.itemId === itemId)
      if (done === undefined) throw new DaybookError('daybook/talk/nothing-to-undo')
      const { title, ops, target } = done
      const refused = target === undefined ? [] : deps.objections(`wrap:${date}:${itemId}`, [{ n: OFFER_ROW, title, ops, ...target }], force)
      if (refused.length > 0) return refused
      apply.reverse(ops)
      writeWraps(wraps.filter(x => x !== done))
      return []
    }
    const item = wrapOf(date).items.find(x => x.id === itemId)
    if (item?.actions.includes(action) !== true) throw new DaybookError('daybook/not-found', 'wrap')
    const ops: TalkOp[] = []
    const task = world.task(item.taskId)
    let object: Pick<Undoable, 'objectKind' | 'objectId'> = { objectKind: 'task', objectId: task?.id ?? null }
    if (action === 'done' && task !== null) {
      services.tasks.setStatus({ id: task.id, status: 'done' })
      ops.push({ t: 'status', id: task.id, status: task.status, completedAt: task.completedAt })
    }
    if (action === 'tomorrow' && task !== null) {
      const slot = slotTomorrow(item, task.estimateMinutes)
      const block = services.blocks.create({ kind: 'task', taskId: task.id, title: '', ...slot, note: '' }, { acceptOverlap: true })
      ops.push({ t: 'created', kind: 'block', id: block.id })
      object = { objectKind: 'block', objectId: block.id }
      // 截止就是今天、就是那一段的结束：跟着挪到明天
      const old = item.endAt === undefined ? null : world.dueAt(item.endAt)
      if (item.kind === 'due' || (old !== null && task.dueDate === old.date && task.dueTime === old.time)) {
        const due = item.kind === 'due' ? { date: addDays(world.today(), 1), time: task.dueTime } : world.dueAt(slot.endAt)
        services.tasks.update({ id: task.id, dueDate: due.date, dueTime: due.time })
        ops.push({ t: 'task', id: task.id, before: { dueDate: task.dueDate, dueTime: task.dueTime } })
      }
    }
    const target = { ...object, taskId: task?.id ?? null }
    writeWraps([...wraps, {
      date, itemId, action, title: item.title, ops,
      ...(ops.length === 0 ? {} : { target: { ...target, snap: apply.snapOf({ ...target, ops }) } }),
    }])
    return []
  }

  // ───────────────────────────── 一天 ─────────────────────────────

  function day(date: LocalDate): TalkDay {
    const isToday = date === world.today()
    const late = talksByObjects(db, 'o.date = ? AND t.date > ?', [date, date]).map(talk => ({
      talkId: talk.id,
      at: talk.startedAt,
      saidOn: talk.date,
      results: talk.results.filter(result => !result.undone && result.startAt !== undefined && world.dateOf(result.startAt) === date
        && (result.kind === 'task_block' || result.kind === 'routine' || result.kind === 'focus')).map(apply.publicResult),
    })).filter(x => x.results.length > 0)
    return {
      date,
      isToday,
      manual: manualRows(date),
      late,
      stale: !isToday
        ? []
        : deps.expired().map(talk => ({ talkId: talk.id, date: talk.date, title: deps.titleOf(talk), count: talk.items.length })),
      wrap: wrapOf(date),
    }
  }

  return { day, wrap }
}
