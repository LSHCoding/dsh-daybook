// 一段对话在库里的样子（V0.1.9 design-spec 2.2）：talks 一行一段，细节都在 data_json 里，带自己的版本号 v。
// 每次用到都从库里现读，不在内存里留一份：恢复备份会在同一个连接上换掉全部行，留着的那份就成了旧的。
// data_json 坏了（恢复来的文件、手改过的库）就当没有这一段，别的段照常打开，也不会被拿空内容盖掉。

import type { DatabaseSync } from 'node:sqlite'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type {
  Talk, TalkContext, TalkDiffer, TalkDue, TalkField, TalkItem, TalkItemKind, TalkItemValues, TalkMessage, TalkPreview, TalkProblem,
  TalkProject, TalkQuestion, TalkResult, TalkTarget,
} from '../../../../shared/talk.ts'
import type { Id, LocalDate, SessionStatus, TaskStatus, TimeBlock } from '../../../../shared/types.ts'
import { v, validate, type Check } from '../../../../shared/validate.ts'
import type { RemovedBlock } from '../blocks.ts'
import { exec, many, manyOnce, one, oneOf, str, strOrNull, int, flag, type Param, type Row } from '../sql.ts'

// ───────────────────────────── 预览里的一条 ─────────────────────────────

/** 写进去之后任务的截止怎么办。 */
export type ItemDue =
  /** 不设：新任务没说截止。 */
  | { mode: 'none' }
  /**
   * 用户说的、选的；date 为 null 是去掉。forEnd：答应「截止一起改到……」来的，当时那一段的结束，时段再变就重新算。
   * shared：同一份预览里另有一条改了这个任务的截止：由那条去写，这里只用来判断晚没晚；那条没了就不算。
   */
  | { mode: 'user'; date: LocalDate | null; time: string | null; forEnd?: number; shared?: boolean }
  /** 已有的任务，不动。asked：晚于截止已经问过、说了不改。refused：用户自己说了不要改，不再问。 */
  | { mode: 'keep'; asked?: boolean; refused?: boolean }
  /** 只有挪时间块用：原来的截止正好是这一段的结束，跟着挪。 */
  | { mode: 'follow' }

/** edit_task、edit_routine 要改的字段。 */
export interface ItemChanges {
  title?: string
  projectId?: Id | null
  dueDate?: LocalDate | null
  dueTime?: string | null
  estimateMinutes?: number | null
  archived?: boolean
}

export interface DraftItem {
  n: number
  kind: TalkItemKind
  title: string
  projectId: Id | null
  startAt?: number
  /** 没说多久时没有它。 */
  endAt?: number
  /** 已有的任务。joined 时是这一段前一次写入建的那个。 */
  taskId?: Id
  joined?: boolean
  blockId?: Id
  /** 同一个新任务的几段共用一个。 */
  group?: string
  /** 用户说的「做完了」「没做完」；没说时按时段过没过去算。 */
  done?: boolean
  due: ItemDue
  changes?: ItemChanges
  status?: TaskStatus
  estimateMinutes?: number
  note?: string
  body?: string
  target?: { kind: 'inbox' } | { kind: 'project' | 'task'; id: Id }
  /** rule：出预览时文件的全文、改后的全文，和模型给的替换。 */
  file?: string
  before?: string
  after?: string
  edits?: Array<{ find: string; replace: string }>
  lines?: NonNullable<TalkItem['lines']>
  /** 用户手改过的字段 → 什么时候改的：和它回话交错时逐字段合并用。 */
  edited?: Partial<Record<TalkField, number>>
  /** 用户把去掉的这一条恢复回来的时刻，也是合并用。 */
  restoredAt?: number
  failed?: ErrorInfo
}

/** 去掉的一条。shown：上一版已经列过「去掉了」，出下一版时不留。 */
export interface GoneItem extends DraftItem {
  goneAt: number
  shown: boolean
  /** 用户说了只写哪几条，这条没选上、先收起来的：写入之后算「没写」，还能重新提出来。 */
  aside?: boolean
}

// ───────────────────────────── 写进去的一条 ─────────────────────────────

/**
 * 写入时做过的事，倒着做一遍就是撤回；带着改之前的值。seq 是这一段里做的先后：分几次写、并回来的修改都接着往后数。
 * by 是照哪条建议做的：撤回时那条建议也要记上，「已处理」里不能还写着「已创建」。
 */
export type TalkOp = { seq?: number; by?: Id } & (
  | { t: 'created'; kind: 'task' | 'block' | 'session' | 'entry'; id: Id }
  | { t: 'moved'; id: Id; startAt: number; endAt: number }
  | { t: 'status'; id: Id; status: TaskStatus; completedAt: number | null }
  | { t: 'task'; id: Id; before: ItemChanges }
  | { t: 'routine'; id: Id; before: Pick<ItemChanges, 'title' | 'projectId'> }
  | { t: 'rule'; file: string; before: string; after: string; edits: Array<{ find: string; replace: string }> }
  | { t: 'removed'; removed: RemovedBlock }
)

/** 刚写完时对象的样子：撤回之前比一遍，手改过的先问。 */
export interface ResultSnap {
  block: Array<string | number | null> | null
  /** 这一条还动过的别的块（并回来的修改挪的是同一个任务的另一块），按 ID。 */
  others: Record<Id, Array<string | number | null> | null>
  task: { status: TaskStatus; rest: Array<string | number | null> } | null
  /** 这一条新建的任务下面的时间块、专注、想法，按 ID：只数个数的话，删一个再加一个就看不出来。 */
  more: Id[][] | null
  /** 专注记录：状态、起止和名字，和里面的想法。 */
  session: { status: SessionStatus; startedAt: number; face: string; entries: Id[] } | null
  entry: string | null
}

/** 能拿来撤回的一件：写进去的一条、点过的按钮、收尾做的事。 */
export type Undoable = Pick<StoredResult, 'n' | 'title' | 'objectKind' | 'objectId' | 'taskId' | 'ops' | 'snap'>

export interface StoredResult {
  n: number
  kind: TalkItemKind
  objectKind: TalkResult['objectKind']
  objectId: Id | null
  taskId: Id | null
  title: string
  project: TalkProject | null
  startAt?: number
  endAt?: number
  due?: TalkDue | null
  body?: string
  target?: TalkTarget
  file?: string
  editedFrom?: TalkItemValues
  ops: TalkOp[]
  snap: ResultSnap
  undone: boolean
}

/** snap 是点完那一刻的样子，点过才有。 */
export type StoredOffer = { id: string; title: string; done: boolean; ops: TalkOp[]; snap?: ResultSnap } & (
  | { action: 'remove-block'; blockId: Id; startAt: number; endAt: number }
  | { action: 'start-focus'; taskId: Id | null }
)

/** 每一条在用户看到的那一版里的样子：写之前和现在比（和刚才不一样就先不写）。 */
export interface SeenItem {
  done: boolean
  clashes: string[]
  block: TimeBlock | null
  task: { title: string; status: TaskStatus; archived: boolean } | null
  /** 任务的截止、预计、项目那时的值：这一条会写到的那几样，用户自己改过就先说，不能盖掉。 */
  over: unknown[]
  /** 那时会写到其中哪几样；挪动时截止跟不跟着走要看日历，前后可能不一样。 */
  writes?: boolean[]
}

// ───────────────────────────── 一段 ─────────────────────────────

export interface TalkData {
  v: 1
  messages: TalkMessage[]
  previews: TalkPreview[]
  items: DraftItem[]
  trash: GoneItem[]
  /** 用过的最大编号。 */
  top: number
  /** at 是说这句的时刻：之后又手改过它说到的那条，这句就收起。 */
  remarks: Array<{ text: string; items: number[]; at?: number }>
  question: TalkQuestion | null
  /** 这一句话说出去时还没答的那个问题：没回应、按了停、它答了别的，就放回去。 */
  asked: TalkQuestion | null
  offers: StoredOffer[]
  results: StoredResult[]
  /** 写进去的那几条原来的样子（刚写完撤回时用）和写了几次。 */
  written: DraftItem[]
  writes: number
  /** 最后一次写进去的时刻：「撤回」说的是最后写的那一段，开始得早、放着后来才写的也算。没写过是 null。 */
  writtenAt: number | null
  notWritten: DraftItem[]
  problem: TalkProblem | null
  /** 它还没看的话。problem 为空、又没有在跑的一轮时，是上次退出时断在半路的。 */
  waiting: Array<{ messageId: string; text: string; chosen?: { label: string; detail?: string } }>
  /**
   * 它最后给的是这版预览，还是别的回答：整句「确认」只认前一种。asking：给的是预览，可说明里还问着一句，
   * 「可以」多半是答那句，「写入」「确认」还是说预览。
   */
  last: 'preview' | 'asking' | 'answer' | null
  round: number
  /**
   * 问着「写进去以后手改过，还要不要撤」时，说的是哪一段、哪一条；state 是问的时候它们的样子，之后又变了要重新问。
   * question 是被这一问顶掉的那个问题，答完放回去。
   */
  undoing: { talkId: Id; n?: number; state: string; question: TalkQuestion | null } | null
  context: TalkContext | null
  /** 上一段：「第 2 条」「刚才那个」默认指它，全是改它写进去的东西就并回去。 */
  prevId: Id | null
  /** 上一版、这一版刚到时的样子：标出改了什么。 */
  base: TalkItem[] | null
  given: TalkItem[] | null
  seen: Record<string, SeenItem>
  differs: TalkDiffer[]
}

export interface TalkRecord extends TalkData {
  id: Id
  date: LocalDate
  startedAt: number
  kind: Talk['kind']
  state: Talk['state']
  live: boolean
  sessionId: string | null
  /** 并进了哪一段：这一段不再单独显示。单独一列，数每天说过几段时不用拆开 data_json。 */
  mergedInto: Id | null
}

export function newRecord(head: Pick<TalkRecord, 'id' | 'date' | 'startedAt' | 'kind' | 'context' | 'prevId'>): TalkRecord {
  return {
    ...head, state: 'talking', live: false, sessionId: null, mergedInto: null, v: 1, messages: [], previews: [], items: [], trash: [], top: 0,
    remarks: [], question: null, asked: null, offers: [], results: [], written: [], writes: 0, writtenAt: null, notWritten: [],
    problem: null, waiting: [], last: null, round: 0, undoing: null, base: null, given: null, seen: {}, differs: [],
  }
}

// ───────────────────────────── 读 ─────────────────────────────

/** 数据可能来自更新的版本，多出来的键不算坏。 */
const loose = (shape: Record<string, Check>): Check => v.object(shape, { exact: false })
const LIST = v.array(loose({}))
const ITEMS = v.array(loose({ n: v.number(), kind: v.string(), title: v.string(), due: loose({ mode: v.string() }) }))
/** 只查外形：够保证读出来之后不会在取字段时抛错；字段的值坏了，那一段自己画不出来（service.ts 跳过它）。 */
const DATA_CHECK = loose({
  v: v.literal(1),
  messages: v.array(loose({ id: v.string(), role: v.literal('user', 'agent'), at: v.number(), text: v.string() })),
  previews: v.array(loose({ version: v.number(), items: LIST, removed: LIST, overlaps: LIST, late: LIST, missing: LIST, remarks: LIST })),
  items: ITEMS,
  trash: ITEMS,
  written: ITEMS,
  notWritten: ITEMS,
  top: v.number(),
  round: v.number(),
  writes: v.number(),
  remarks: LIST,
  offers: v.array(loose({ id: v.string(), ops: LIST })),
  results: v.array(loose({ n: v.number(), kind: v.string(), title: v.string(), ops: LIST, snap: loose({}) })),
  waiting: v.array(loose({ messageId: v.string(), text: v.string() })),
  seen: loose({}),
  differs: LIST,
})

const COLUMNS = 'id, date, started_at, kind, state, live, session_id, merged_into, data_json'
const KINDS: ReadonlyArray<Talk['kind']> = ['say', 'note']
const STATES: ReadonlyArray<Talk['state']> = ['talking', 'written', 'dropped', 'undone']

function fromRow(row: Row): TalkRecord | null {
  let data: unknown
  try {
    data = JSON.parse(str(row, 'data_json'))
  } catch {
    return null
  }
  if (validate(DATA_CHECK, data) !== null) return null
  return {
    ...data as TalkData,
    id: str(row, 'id'),
    date: str(row, 'date'),
    startedAt: int(row, 'started_at'),
    kind: oneOf(str(row, 'kind'), KINDS),
    state: oneOf(str(row, 'state'), STATES),
    live: flag(row, 'live'),
    sessionId: strOrNull(row, 'session_id'),
    mergedInto: strOrNull(row, 'merged_into'),
  }
}

export function loadTalk(db: DatabaseSync, id: Id): TalkRecord | null {
  const row = one(db, `SELECT ${COLUMNS} FROM talks WHERE id = ?`, id)
  return row === undefined ? null : fromRow(row)
}

/** 按开始的先后；坏了的跳过，数出来几段（记日志用）。 */
function collect(rows: Row[]): { talks: TalkRecord[]; broken: number } {
  const talks = rows.map(fromRow).filter(talk => talk !== null)
  return { talks, broken: rows.length - talks.length }
}

/** 没定的，和 since 那天起的。 */
export function recentTalks(db: DatabaseSync, since: LocalDate): { talks: TalkRecord[]; broken: number } {
  return collect(many(db, `SELECT ${COLUMNS} FROM talks WHERE live = 1 OR date >= ? ORDER BY started_at, rowid`, since))
}

export function talksOn(db: DatabaseSync, date: LocalDate): { talks: TalkRecord[]; broken: number } {
  return collect(many(db, `SELECT ${COLUMNS} FROM talks WHERE date = ? ORDER BY started_at, rowid`, date))
}

export function liveTalks(db: DatabaseSync): TalkRecord[] {
  return collect(many(db, `SELECT ${COLUMNS} FROM talks WHERE live = 1 ORDER BY started_at, rowid`)).talks
}

/** 按 talk_objects、talks 的条件找段（o 是 talk_objects，t 是 talks）。 */
export function talksByObjects(db: DatabaseSync, where: string, params: readonly Param[]): TalkRecord[] {
  return collect(manyOnce(db, `SELECT ${COLUMNS.split(', ').map(column => `t.${column}`).join(', ')} FROM talks t
    WHERE t.id IN (SELECT o.talk_id FROM talk_objects o JOIN talks t ON t.id = o.talk_id WHERE ${where}) ORDER BY t.started_at, t.rowid`, params)).talks
}

// ───────────────────────────── 写 ─────────────────────────────

/** 整行写回（在调用方的事务里）。 */
export function saveTalk(db: DatabaseSync, talk: TalkRecord, now: number): void {
  const { id, date, startedAt, kind, state, live, sessionId, mergedInto, ...data } = talk
  exec(db, `INSERT INTO talks (id, date, started_at, kind, state, live, session_id, merged_into, data_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET date = excluded.date, started_at = excluded.started_at, state = excluded.state, live = excluded.live,
      session_id = excluded.session_id, merged_into = excluded.merged_into, data_json = excluded.data_json, updated_at = excluded.updated_at`,
  id, date, startedAt, kind, state, live ? 1 : 0, sessionId, mergedInto, JSON.stringify(data satisfies TalkData), now)
}

export function removeTalk(db: DatabaseSync, id: Id): void {
  exec(db, 'DELETE FROM talks WHERE id = ?', id)
}

/** 按钮（删掉一个块）动过的对象记在第 0 条上：它不是写进去的结果，但那天手动排的那一行要靠它找回来。 */
export const OFFER_ROW = 0

/** 写入、撤回、并回之后，把「哪个对象是第几条动过的」重写一遍（在调用方的事务里）。dateOf 给出写进去的那一天。 */
export function saveObjects(db: DatabaseSync, talk: TalkRecord, dateOf: (ms: number) => LocalDate): void {
  exec(db, 'DELETE FROM talk_objects WHERE talk_id = ?', talk.id)
  if (talk.mergedInto !== null) return
  const add = (objectId: Id, n: number, created: boolean, date: LocalDate | null): void => {
    exec(db, 'INSERT OR IGNORE INTO talk_objects (object_id, talk_id, n, created, date) VALUES (?, ?, ?, ?, ?)',
      objectId, talk.id, n, created ? 1 : 0, date)
  }
  for (const result of talk.results) {
    if (result.undone) continue
    const created = new Set(result.ops.flatMap(op => (op.t === 'created' ? [op.id] : [])))
    for (const id of new Set([result.objectId, result.taskId])) {
      if (id === null) continue
      const timed = id === result.objectId && (result.objectKind === 'block' || result.objectKind === 'session')
      add(id, result.n, created.has(id), timed && created.has(id) && result.startAt !== undefined ? dateOf(result.startAt) : null)
    }
  }
  for (const offer of talk.offers) {
    for (const op of offer.ops) {
      if (op.t === 'removed') add(op.removed.block.id, OFFER_ROW, false, null)
      if (op.t === 'created') add(op.id, OFFER_ROW, true, null)
    }
  }
}
