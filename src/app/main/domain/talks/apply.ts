// 照预览写库，和撤回（V0.1.9 design-spec 2.1、talk-spec 4）。
// 写入走和外部 Agent 同一条路：先成为一条建议，再确认（proposeFromAgent → proposals.confirm），来源能追到建议。
// 直接调领域服务的只有三种：日常块改标题和项目、想法（用户的原话，来源记「用户」，建议那条路一律记成 AI 的）、撤回。
// 每一条写之前先记下改之前的值（ops），撤回就是倒着做一遍。

import { createHash } from 'node:crypto'
import { DaybookError } from '../../../../shared/errors.ts'
import { BUILTIN_AGENT } from '../../../../shared/mcp.ts'
import type { TalkItemValues, TalkResult, TalkUndone } from '../../../../shared/talk.ts'
import type { Id, ProposalFields, ProposalResultItem } from '../../../../shared/types.ts'
import type { DomainServices } from '../index.ts'
import { many, one, str } from '../sql.ts'
import { dueOf, dueOfTask, targetOf, taskIdOf, willBeDone, willReopen } from './items.ts'
import type { TalkDeps } from './ports.ts'
import { applyEdits } from './preview-args.ts'
import type { DraftItem, ItemChanges, ResultSnap, StoredResult, TalkOp, Undoable } from './record.ts'
import { MINUTE, type World } from './world.ts'

export function createApply(deps: Pick<TalkDeps, 'ai' | 'rules'>, world: World) {
  const services: DomainServices = world.services
  const { rules } = deps

  /** 最近一次 put 里，哪个对象是照哪条建议建的、改的。 */
  let source = new Map<Id, Id>()
  const by = (id: Id): { by?: Id } => {
    const found = source.get(id)
    return found === undefined ? {} : { by: found }
  }

  /** 提交并立刻确认一组建议；有一条不成就抛它的错误，由调用方的事务整条回滚（建议也不留下）。 */
  function put(drafts: Array<{ data: ProposalFields; after?: number }>): ProposalResultItem[][] {
    const { tools, proposals } = deps.ai()
    const { results } = tools.proposeFromAgent({
      // 用自己的来源：每个来源待确认的有上限，外部 Agent 积满了不能挡住这里
      agent: BUILTIN_AGENT,
      silent: true,
      drafts: drafts.map(({ data, after }, index) => ({ index, data, dependsOnIndex: after ?? null, reason: '' })),
    })
    const ids = results.map((result) => {
      if (result.status !== 'pending') throw new DaybookError('daybook/proposal/invalid')
      return result.id
    })
    source = new Map()
    // 重叠在预览里已经标出来给用户看过
    return proposals.confirm({ items: ids.map(id => ({ id, acceptOverlap: true })) }).map((outcome) => {
      if (!outcome.ok) throw new DaybookError(outcome.error.code as DaybookError['code'], outcome.error.detail)
      // 时间块的结果里可能带着它依赖的新任务：那个任务算前面那条的
      for (const item of outcome.result) if (!source.has(item.id)) source.set(item.id, outcome.id)
      return outcome.result
    })
  }

  function idIn(result: ProposalResultItem[] | undefined, type: ProposalResultItem['type']): Id {
    const found = result?.find(item => item.type === type)
    if (found === undefined) throw new DaybookError('daybook/internal', 'proposal result')
    return found.id
  }

  function setStatus(taskId: Id, status: 'todo' | 'doing' | 'done', ops: TalkOp[]): void {
    const task = world.task(taskId)
    if (task === null) throw new DaybookError('daybook/not-found', 'task')
    put([{ data: { kind: 'set_task_status', fields: { taskId, status } } }])
    ops.push({ t: 'status', id: taskId, status: task.status, completedAt: task.completedAt, ...by(taskId) })
  }

  function updateTask(taskId: Id, changes: ItemChanges, ops: TalkOp[]): void {
    const task = world.task(taskId)
    if (task === null) throw new DaybookError('daybook/not-found', 'task')
    put([{ data: { kind: 'update_task', fields: { taskId, changes } } }])
    ops.push({
      t: 'task',
      id: taskId,
      ...by(taskId),
      before: {
        ...(changes.title === undefined ? {} : { title: task.title }),
        ...(changes.projectId === undefined ? {} : { projectId: task.projectId }),
        ...(changes.dueDate === undefined ? {} : { dueDate: task.dueDate, dueTime: task.dueTime }),
        ...(changes.estimateMinutes === undefined ? {} : { estimateMinutes: task.estimateMinutes }),
        ...(changes.archived === undefined ? {} : { archived: task.archivedAt !== null }),
      },
    })
  }

  /**
   * 写一条（在调用方的事务里，抛错就整条回滚）。items 是这一次要写的全部条目：新任务标不标完成要看它的几段。
   * made：同一个新任务的几段共用的 group → 前面那段刚建好的任务。
   */
  function applyItem(x: DraftItem, items: readonly DraftItem[], made: Map<string, Id>): StoredResult {
    const ops: TalkOp[] = []
    const { startAt, endAt } = x
    const span = (): { startAt: number; endAt: number } => {
      if (startAt === undefined || endAt === undefined) throw new DaybookError('daybook/talk/missing')
      return { startAt, endAt }
    }
    const result: StoredResult = {
      n: x.n, kind: x.kind, objectKind: 'task', objectId: x.taskId ?? null, taskId: x.taskId ?? null, title: x.changes?.title ?? x.title,
      project: world.project(x.changes?.projectId === undefined ? x.projectId : x.changes.projectId),
      ...(startAt === undefined ? {} : { startAt }), ...(endAt === undefined ? {} : { endAt }),
      ops, snap: { block: null, others: {}, task: null, more: null, session: null, entry: null }, undone: false,
    }
    const due = dueOf(world, x)
    if (due !== undefined) result.due = due
    const newTask = (withDue: boolean): ProposalFields => ({
      kind: 'create_task',
      fields: {
        title: x.title, description: x.note ?? '', projectId: x.projectId, estimateMinutes: x.estimateMinutes ?? null,
        dueDate: withDue ? due?.date ?? null : null, dueTime: withDue ? due?.time ?? null : null,
      },
    })
    const newBlock = (taskId: Id | null, note: string): ProposalFields => ({
      kind: 'create_time_block',
      fields: { taskId, ...span(), tz: world.tz(), note, ...(x.kind === 'routine' ? { routine: { title: x.title, projectId: x.projectId } } : {}) },
    })
    const created = (kind: 'task' | 'block' | 'session' | 'entry', id: Id): Id => {
      ops.push({ t: 'created', kind, id, ...by(id) })
      return id
    }

    switch (x.kind) {
      case 'task':
        result.objectId = result.taskId = created('task', idIn(put([{ data: newTask(true) }])[0], 'task'))
        break
      case 'task_block': {
        result.objectKind = 'block'
        const known = taskIdOf(world, x) ?? (x.group === undefined ? undefined : made.get(x.group))
        if (known === undefined) {
          const [task, block] = put([{ data: newTask(true) }, { data: newBlock(null, ''), after: 0 }])
          result.taskId = created('task', idIn(task, 'task'))
          result.objectId = created('block', idIn(block, 'block'))
          if (x.group !== undefined) made.set(x.group, result.taskId)
          if (willBeDone(world, x, items)) setStatus(result.taskId, 'done', ops)
          break
        }
        result.taskId = known
        if (willReopen(world, x, items)) setStatus(known, 'todo', ops)
        // 任务是已有的，它的说明不能动（红线 1）：这一句写在时间块的备注里
        result.objectId = created('block', idIn(put([{ data: newBlock(known, x.note ?? '') }])[0], 'block'))
        if (x.taskId !== undefined) {
          const changes: ItemChanges = {
            ...(due === undefined ? {} : { dueDate: due?.date ?? null, dueTime: due?.time ?? null }),
            ...(x.estimateMinutes === undefined ? {} : { estimateMinutes: x.estimateMinutes }),
          }
          if (Object.keys(changes).length > 0) updateTask(known, changes, ops)
        }
        break
      }
      case 'routine':
        result.objectKind = 'block'
        result.objectId = created('block', idIn(put([{ data: newBlock(null, x.note ?? '') }])[0], 'block'))
        break
      case 'focus': {
        result.objectKind = 'session'
        let taskId = x.taskId ?? null
        // 归在某个项目里的专注补建一个任务并标为完成（规则「专注记录（补建任务并标为完成）」）
        if (taskId === null && x.projectId !== null) taskId = created('task', idIn(put([{ data: newTask(false) }])[0], 'task'))
        const fields = { taskId, title: taskId === null ? x.title : '', ...span(), tz: world.tz() }
        result.objectId = created('session', idIn(put([{ data: { kind: 'add_focus_session', fields } }])[0], 'session'))
        result.taskId = taskId
        if (taskId !== null && x.taskId === undefined) setStatus(taskId, 'done', ops)
        break
      }
      case 'move': {
        const block = world.block(x.blockId)
        if (block === null) throw new DaybookError('daybook/not-found', 'block')
        const to = span()
        result.objectKind = 'block'
        result.objectId = block.id
        result.taskId = block.taskId
        put([{ data: { kind: 'update_time_block', fields: { blockId: block.id, ...to } } }])
        ops.push({ t: 'moved', id: block.id, startAt: block.startAt, endAt: block.endAt, ...by(block.id) })
        result.editedFrom = { startAt: block.startAt, endAt: block.endAt }
        if (due !== undefined && block.taskId !== null) {
          updateTask(block.taskId, { dueDate: due?.date ?? null, dueTime: due?.time ?? null }, ops)
        }
        break
      }
      case 'edit_task':
        result.editedFrom = editedFrom(x)
        updateTask(x.taskId ?? '', x.changes ?? {}, ops)
        break
      case 'edit_routine': {
        const block = world.block(x.blockId)
        if (block === null) throw new DaybookError('daybook/not-found', 'block')
        const { title, projectId } = x.changes ?? {}
        result.editedFrom = editedFrom(x)
        // 只改标题和项目，时间没动，不会多出新的重叠
        const changes = { ...(title === undefined ? {} : { title }), ...(projectId === undefined ? {} : { projectId }) }
        services.blocks.update(block.id, changes, { acceptOverlap: true })
        // 只记改了的那一样：没改的也记下来的话，撤回会把用户后来自己改的盖掉
        ops.push({
          t: 'routine', id: block.id,
          before: {
            ...(title === undefined ? {} : { title: block.title }),
            ...(projectId === undefined ? {} : { projectId: block.projectId }),
          },
        })
        Object.assign(result, { objectKind: 'block', objectId: block.id, startAt: block.startAt, endAt: block.endAt })
        break
      }
      case 'status':
        setStatus(x.taskId ?? '', x.status ?? 'done', ops)
        if (world.block(x.blockId) !== null) Object.assign(result, { objectKind: 'block', objectId: x.blockId })
        break
      case 'note':
        result.objectKind = 'entry'
        result.objectId = created('entry', services.entries.create({ body: x.body ?? '', target: x.target ?? { kind: 'inbox' } }).id)
        result.body = x.body ?? ''
        result.target = targetOf(world, x.target)
        break
      case 'rule': {
        const { file, before, after } = x
        if (file === undefined || before === undefined || after === undefined) throw new DaybookError('daybook/proposal/invalid')
        rules.replace(file, before, after)
        ops.push({ t: 'rule', file, before, after, edits: x.edits ?? [] })
        Object.assign(result, { objectKind: 'rule', objectId: null, file })
        break
      }
    }
    return result
  }

  /** 改之前的标题、项目、截止：写进去之后标到用户下一次开口为止。 */
  function editedFrom(x: DraftItem): TalkItemValues {
    const task = world.task(x.taskId)
    const block = world.block(x.blockId)
    const changes = x.changes ?? {}
    return {
      ...(changes.title === undefined ? {} : { title: task?.title ?? block?.title ?? x.title }),
      ...(changes.projectId === undefined ? {} : { project: world.project(task === null ? block?.projectId : task.projectId) }),
      ...(changes.dueDate === undefined ? {} : { due: dueOfTask(task) }),
    }
  }

  // ───────────────────────────── 撤回 ─────────────────────────────

  /** 照做的先后倒着做一遍。已经不在的对象跳过：用户自己删掉的，不用再撤。规则文件不在这里（reverseRule）。 */
  function reverse(ops: readonly TalkOp[]): void {
    const back = [...ops].reverse().sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
    for (const op of back) {
      reverseOne(op)
      if (op.by !== undefined) deps.ai().proposals.markUndone(op.by)
    }
  }

  /**
   * 规则文件只改回写进去的那几处，用户后来在别处加的留着（红线 1）；对不上就抛错，文件不动。
   * 文件不在事务里：返回改了什么，后面有一步不成时由调用方放回去。
   */
  function reverseRule({ file, before, after, edits }: Extract<TalkOp, { t: 'rule' }>): { file: string; from: string; to: string } {
    const from = rules.read(file).text
    const back = edits.map(({ find, replace }) => ({ find: replace, replace: find })).reverse()
    const to = from === after ? before : applyEdits(after, back) === before ? applyEdits(from, back) : null
    if (typeof to !== 'string') throw new DaybookError('daybook/rules/changed')
    rules.replace(file, from, to)
    return { file, from, to }
  }

  function reverseOne(op: TalkOp): void {
    switch (op.t) {
      case 'created':
        if (!exists(op.kind, op.id)) return
        if (op.kind === 'task') services.tasks.remove({ id: op.id })
        if (op.kind === 'block') services.blocks.remove({ id: op.id })
        if (op.kind === 'session') services.sessions.remove({ id: op.id })
        if (op.kind === 'entry') services.entries.remove({ id: op.id })
        return
      case 'moved':
        if (exists('block', op.id)) services.blocks.update(op.id, { startAt: op.startAt, endAt: op.endAt }, { acceptOverlap: true })
        return
      case 'status':
        if (exists('task', op.id)) services.tasks.restoreStatus(op.id, op)
        return
      case 'task': {
        const task = world.task(op.id)
        if (task === null) return
        const { projectId, archived, ...fields } = op.before
        // 先取消归档：归档着的任务不该再改别的；要还原成归档的最后才归档
        if (archived === false && task.archivedAt !== null) services.tasks.unarchive({ id: op.id })
        if (Object.keys(fields).length > 0) services.tasks.update({ id: op.id, ...fields })
        if (projectId !== undefined && projectId !== task.projectId) services.tasks.move({ id: op.id, projectId })
        if (archived === true) services.tasks.archive({ id: op.id })
        return
      }
      case 'routine':
        if (exists('block', op.id)) services.blocks.update(op.id, op.before, { acceptOverlap: true })
        return
      case 'rule':
        return
      case 'removed':
        services.blocks.restore(op.removed)
    }
  }

  function exists(kind: 'task' | 'block' | 'session' | 'entry', id: Id | null): boolean {
    if (id === null) return false
    const table = { task: 'tasks', block: 'time_blocks', session: 'work_sessions', entry: 'entries' }[kind]
    return one(world.db, `SELECT 1 AS found FROM ${table} WHERE id = ?`, id) !== undefined
  }

  /** 写进去的对象还在不在。规则文件一直算在。 */
  function resultExists(result: Pick<StoredResult, 'objectKind' | 'objectId'>): boolean {
    return result.objectKind === 'rule' || exists(result.objectKind, result.objectId)
  }

  /** 这个任务是这一条建的：撤回会把它整个删掉。 */
  const madeTask = (ops: readonly TalkOp[]): boolean => ops.some(op => op.t === 'created' && op.kind === 'task')

  function idsOf(table: 'time_blocks' | 'work_sessions' | 'entries', column: 'task_id' | 'session_id', id: Id): Id[] {
    return many(world.db, `SELECT id FROM ${table} WHERE ${column} = ? ORDER BY id`, id).map(row => str(row, 'id'))
  }

  /** 这一条动过的对象现在的样子。 */
  function snapOf({ objectKind, objectId, taskId, ops }: Omit<Undoable, 'n' | 'title' | 'snap'>): ResultSnap {
    const task = world.task(taskId)
    // 并回来的修改可能挪的是同一个任务的另一块：撤回一样会动它，也要比
    const others = new Set(ops.flatMap(op => ((op.t === 'moved' || op.t === 'routine') && op.id !== objectId ? [op.id] : [])))
    return {
      block: objectKind === 'block' ? blockFace(objectId) : null,
      others: Object.fromEntries([...others].map(id => [id, blockFace(id)])),
      task: task === null
        ? null
        : {
          status: task.status,
          rest: [task.title, task.dueDate, task.dueTime, task.projectId, task.archivedAt, task.description, task.estimateMinutes],
        },
      more: madeTask(ops) && task !== null
        ? [idsOf('time_blocks', 'task_id', task.id), idsOf('work_sessions', 'task_id', task.id), idsOf('entries', 'task_id', task.id)]
        : null,
      session: objectKind === 'session' && objectId !== null && exists('session', objectId) ? sessionFace(objectId) : null,
      entry: objectKind === 'entry' && objectId !== null && exists('entry', objectId) ? JSON.stringify(entryFace(objectId)) : null,
    }
  }

  function blockFace(id: Id | null): ResultSnap['block'] {
    const block = world.block(id)
    return block === null ? null : [block.startAt, block.endAt, block.title, block.note, block.projectId, block.taskId]
  }

  /** 正在计时的专注，最后活动时间一直在变，不算进去。 */
  function sessionFace(id: Id): NonNullable<ResultSnap['session']> {
    const { session } = services.sessions.detail({ id })
    const { status, startedAt, endedAt, intervals, focusTitle, taskId, projectId } = session
    return {
      status, startedAt, entries: idsOf('entries', 'session_id', id),
      face: JSON.stringify([startedAt, endedAt, intervals, focusTitle ?? null, taskId, projectId ?? null]),
    }
  }

  function entryFace(id: Id): unknown {
    const { body, projectId, taskId, sessionId } = services.entries.get({ id }).entry
    return [body, projectId, taskId, sessionId]
  }

  /**
   * 做完之后手改过什么，给撤回前的提醒用；没改过是空的。几样都改了就都列出来，撤回会删掉用户东西的排在前面。
   * 已经没了的部分不拦：用户自己删掉的，撤回也碰不到。
   */
  function changesSince(target: Undoable): TalkUndone['refused'] {
    const { ops, snap: old } = target
    const head = { n: target.n, title: target.title }
    const rule = ops.findLast(op => op.t === 'rule')
    if (rule?.t === 'rule') return ruleText(rule.file) === rule.after ? [] : [{ ...head, reason: 'rule-changed' }]
    // 块删掉了，它的任务还在：撤回还会动任务，照样要比
    const ofTask = ops.some(op => op.t === 'status' || op.t === 'task') || madeTask(ops)
    const now = snapOf(target)
    if (!resultExists(target) && !ofTask && Object.values(now.others).every(block => block === null)) return []
    const out: TalkUndone['refused'] = []
    const added = (before: readonly Id[], after: readonly Id[]): boolean => after.some(id => !before.includes(id))
    const differs = (a: unknown, b: unknown): boolean => a !== null && b !== null && JSON.stringify(a) !== JSON.stringify(b)

    // 点「开始专注」开的：停过、记过东西、已经计了一分钟，删掉就没了
    const focused = old.session?.status === 'running' && now.session !== null
      && (now.session.status !== 'running' || world.now() - now.session.startedAt >= MINUTE)
    if (focused) out.push({ ...head, reason: 'focused' })
    const more = old.more !== null && now.more?.some((ids, index) => added(old.more?.[index] ?? [], ids)) === true
    if (more || (old.session !== null && now.session !== null && added(old.session.entries, now.session.entries))) {
      out.push({ ...head, reason: 'has-more' })
    }

    const others = Object.entries(old.others).map(([id, block]) => [block, now.others[id] ?? null] as const)
    let edited = differs(old.task?.rest ?? null, now.task?.rest ?? null) || differs(old.entry, now.entry)
      || (!focused && differs(old.session?.face ?? null, now.session?.face ?? null))
    for (const [before, after] of [[old.block, now.block] as const, ...others]) {
      if (before === null || after === null) continue
      if (before[0] !== after[0] || before[1] !== after[1]) out.push({ ...head, reason: 'moved', startAt: Number(after[0]), endAt: Number(after[1]) })
      edited ||= differs(before.slice(2), after.slice(2))
    }
    if (old.task !== null && now.task !== null && old.task.status !== now.task.status) {
      out.push({ ...head, reason: now.task.status === 'done' ? 'done' : 'status' })
    }
    if (edited) out.push({ ...head, reason: 'edited' })
    return out
  }

  /** 这几件现在的样子，缩成一串：看过提醒之后又变了没有，比它。 */
  function stateOf(targets: readonly Undoable[]): string {
    const rules = (ops: readonly TalkOp[]): unknown[] => ops.flatMap(op => (op.t === 'rule' ? [ruleText(op.file)] : []))
    return createHash('sha256').update(JSON.stringify(targets.map(target => [target.n, snapOf(target), rules(target.ops)]))).digest('hex')
  }

  /** 规则文件现在的内容；没了、换了文件夹读不到是 null，不能让它挡住别的事。 */
  function ruleText(file: string): string | null {
    try {
      return rules.read(file).text
    } catch {
      return null
    }
  }

  /**
   * 单独撤一条之前，和还留着的那几条（others）交接，返回自己要倒着做的几步，和撤成之后要做的交接：
   * - 它建的任务还有别的条目在用（另一段时间、记在它上面的专注）：任务、任务上的改动都交给那一条管，只撤自己这一段；
   *   那一条的块、专注得还在，用户已经删掉的接不了手，不然任务空挂着没人管；
   * - 它改过的值后来又被别的条目改了：现在的值是人家的，不动，只把更早的原值交给人家；
   * - 给已完成的任务排时间、任务因此重开了，还有别的段排着：重开那一步也交过去。
   * 其余的（改已有任务的截止、状态）直接还原。
   */
  function handOver(result: StoredResult, others: readonly StoredResult[]): { own: TalkOp[]; heir: StoredResult | null; give: () => void } {
    const sameTask = others.filter(x => x.taskId !== null && x.taskId === result.taskId && resultExists(x))
    const using = (kind: StoredResult['objectKind']): StoredResult | undefined => sameTask.find(x => x.objectKind === kind)
    const heir = madeTask(result.ops) ? using('block') ?? using('session') ?? null : null
    const slot = result.kind === 'task_block' ? sameTask.find(x => x.kind === 'task_block') : undefined
    const own: TalkOp[] = []
    const gifts: Array<() => void> = []
    const pass = (op: TalkOp, to: StoredResult): void => {
      gifts.push(() => to.ops.push(op))
    }
    for (const op of result.ops) {
      const ofTask = (op.t === 'created' && op.kind === 'task') || op.t === 'status' || op.t === 'task'
      if (heir !== null && ofTask) {
        pass(op, heir)
        continue
      }
      const later = others.flatMap(x => x.ops).filter(y => (y.seq ?? 0) > (op.seq ?? 0)).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      if (op.t === 'task' || op.t === 'routine') {
        const mine = Object.entries(op.before).filter(([key, value]) => {
          const next = later.find(y => y.t === op.t && y.id === op.id && Object.hasOwn(y.before, key))
          if (next?.t !== 'task' && next?.t !== 'routine') return true
          gifts.push(() => Object.assign(next.before, { [key]: value as unknown }))
          return false
        })
        if (mine.length > 0) own.push({ ...op, before: Object.fromEntries(mine) })
        continue
      }
      const next = op.t === 'moved' || op.t === 'status' ? later.find(y => y.t === op.t && y.id === op.id) : undefined
      if (next !== undefined) gifts.push(() => Object.assign(next, { ...op, seq: next.seq, by: next.by }))
      else if (op.t === 'status' && slot !== undefined) pass(op, slot)
      else own.push(op)
    }
    return {
      own,
      heir,
      give: () => {
        for (const gift of gifts) gift()
        // 任务是照这一条写完时的样子比的，跟着一起交过去
        if (heir !== null) heir.snap = { ...heir.snap, task: result.snap.task, more: result.snap.more }
      },
    }
  }

  /** 给界面的一行：后来挪走、删了、归档、勾完成都现算，写进去时的值不改。 */
  function publicResult(result: StoredResult): TalkResult {
    const { taskId: _taskId, ops: _ops, snap: _snap, ...shown } = result
    if (result.undone || result.objectKind === 'rule') return { ...shown, done: false, later: [] }
    const task = world.task(result.taskId)
    const later: TalkResult['later'] = []
    const block = result.objectKind === 'block' ? world.block(result.objectId) : null
    if (!resultExists(result)) later.push({ what: 'removed' })
    else if (block !== null && result.startAt !== undefined && (block.startAt !== result.startAt || block.endAt !== result.endAt)) {
      later.push({ what: 'moved', startAt: block.startAt, endAt: block.endAt })
    }
    // 就是这一条把它归档的，不用再说一遍
    const archivedHere = result.ops.some(op => op.t === 'task' && op.before.archived === false)
    if (task !== null && task.archivedAt !== null && !archivedHere) later.push({ what: 'archived' })
    return { ...shown, done: task?.status === 'done', later }
  }

  return { applyItem, reverse, reverseRule, handOver, snapOf, changesSince, stateOf, resultExists, publicResult, exists }
}

export type Apply = ReturnType<typeof createApply>
